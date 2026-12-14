"""End-to-end tests for GeeFox Actuator & GeeFox Agent Toolkit on real Playwright."""

from __future__ import annotations

import asyncio
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs, urlparse

import pytest
import httpx
from fastapi.testclient import TestClient

from geefox_actuator.browser.session import BrowserSession
from geefox_actuator.engine.kernel import ActuatorRunner
from geefox_actuator.engine.resolver import resolve_value
from geefox_actuator.engine.scope import ExecutionScope
from geefox_agent.graph_builder import CanvasGraphBuilder
from geefox_agent.config import LLMSettings
from geefox_agent.agent import GeeFoxRuleAgent
from geefox_agent.quality import OutputReview, review_output
from geefox_actuator.models.ir import GFlowWorkflow
from geefox_actuator.server.app import create_actuator_app
from geefox_actuator.server.sessions import workflow_session_id
from geefox_agent.toolkit import ActuatorToolkit
from geefox_agent.workspace import WorkflowOperations

LONG_ARTICLE_BODY = "完整正文" * 1800 + "末尾"


def test_observers_do_not_launch_an_actuator_browser(tmp_path):
    app = create_actuator_app(str(tmp_path))
    with TestClient(app) as client, client.websocket_connect("/ws/sessions/workbench") as ws:
        assert ws.receive_json()["pageVersion"] is None
        ws.send_text("ping")
        assert ws.receive_json() == {"event": "pong"}
        for query in ("", "?live=true"):
            result = client.get("/sessions/workbench/screenshot" + query)
            assert result.status_code == 200 and result.json()["screenshotBase64"] is None
        assert client.get("/sessions").json() == {"sessions": []}


def test_live_preview_stream_follows_scroll_and_rejects_stale_coordinates(target_base_url, tmp_path):
    app = create_actuator_app(str(tmp_path))
    with TestClient(app) as client, client.websocket_connect("/ws/preview/stream-test") as ws:
        assert ws.receive_json() == {"type": "ready"}
        assert ws.receive_json() == {"type": "empty"}
        assert client.get("/sessions").json() == {"sessions": []}
        prefix = "/sessions/stream-test"
        page = client.post(prefix + "/preview-navigate", json={"url": f"{target_base_url}/controls"})
        page.raise_for_status()

        def next_frame():
            for _ in range(10):
                message = ws.receive()
                if data := message.get("bytes"):
                    size = int.from_bytes(data[:4], "big")
                    assert data[4 + size:].startswith(b"\xff\xd8")
                    ws.send_text("frame.ack")
                    return json.loads(data[4:4 + size])
            pytest.fail("No live preview JPEG")

        first = next_frame()
        assert first["pageVersion"] == page.json()["pageVersion"]
        coords = {"x": 12, "y": 12, "viewport": first["viewport"], "pageVersion": first["pageVersion"]}
        assert client.post(prefix + "/pick-element", json=coords).status_code == 200

        # The fixture's controls are near the top. Give them room to scroll without navigating.
        session = app.state.hub.sessions["stream-test"]
        client.portal.call(session.current_page.evaluate, "() => { document.body.style.height = '2500px'; }")
        result = client.post(prefix + "/preview-action", json={"action": "scroll", "deltaY": 240,
                                                                "captureScreenshot": False, **coords})
        result.raise_for_status()
        assert "screenshotBase64" not in result.json()
        for _ in range(10):
            current = next_frame()
            if current["viewport"]["scrollY"] >= 240:
                break
        assert current["viewport"]["scrollY"] == 240
        assert current["source"] == "screencast"
        assert current["sequence"] > first["sequence"]
        assert current["pageVersion"] == first["pageVersion"]
        assert client.post(prefix + "/pick-element", json=coords).status_code == 409
        coords["viewport"] = current["viewport"]
        assert client.post(prefix + "/pick-element", json=coords).status_code == 200


@pytest.mark.asyncio
async def test_lifecycle_reserves_queued_operations_and_expires_abandoned_leases(tmp_path):
    hub = create_actuator_app(str(tmp_path)).state.hub
    hub.idle_seconds = 0
    acquired = asyncio.Event()

    async def queued():
        async with hub.use("workbench") as session:
            assert session is original
            acquired.set()

    async with hub.use("workbench") as original:
        task = asyncio.create_task(queued())
        await asyncio.sleep(0)
        assert hub.activity["workbench"].pending == 2
        await hub.reclaim_idle()
        assert not acquired.is_set()
    await task
    assert await hub.delete("workbench")

    await hub.set_lease("workbench", "abandoned-agent", active=True)
    async with hub.use("workbench"):
        pass
    await hub.reclaim_idle()
    assert "workbench" in hub.sessions
    hub.activity["workbench"].leases["abandoned-agent"] = time.monotonic() - 1
    await hub.reclaim_idle()
    assert "workbench" not in hub.sessions
    await hub.close_all()


class _MockTargetSiteHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        return

    def _send_html(self, html: str) -> None:
        data = html.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _send_json(self, obj: object) -> None:
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)

        if parsed.path == "/controls":
            self._send_html("""<!doctype html><html><head><title>Playwright controls</title></head>
            <body>
              <h1>Browser controls</h1>
              <input id="query" aria-label="Search">
              <p id="result">Waiting</p>
              <button id="mouse">Click target</button>
              <p id="mouse-state">idle</p>
              <table id="report">
                <thead><tr><th rowspan="2">Area</th><th colspan="2">Amount</th></tr>
                <tr><th>Value</th><th>Value</th></tr></thead>
                <tbody><tr><td rowspan="2">North</td><td>12</td><td>18</td></tr>
                <tr><td>7</td><td>4</td></tr></tbody>
              </table>
              <script>
                document.querySelector('#query').addEventListener('keydown', event => {
                  if (event.key === 'Enter') setTimeout(() => {
                    document.querySelector('#result').textContent = event.target.value;
                  }, 50);
                });
                document.querySelector('#mouse').addEventListener('click', event => {
                  document.querySelector('#mouse-state').textContent = event.shiftKey ? 'shift' : 'plain';
                });
              </script>
            </body></html>""")
            return

        if parsed.path == "/api/feed":
            page_no = int(qs.get("page", ["1"])[0])
            self._send_json({
                "page": page_no,
                "items": [
                    {"id": f"api_{page_no}_1", "title": f"API Item {page_no}-1", "score": 120},
                    {"id": f"api_{page_no}_2", "title": f"API Item {page_no}-2", "score": 85},
                ],
            })
            return

        if parsed.path == "/picker-list":
            rows = "".join(
                f'<li class="story {"odd" if index % 2 else "even"}"><a class="headline {"tagged" if index % 2 else "plain"}" '
                f'href="/detail/hot-{index}"><span class="rank">{index}</span><span class="story-title">Headline {index}</span></a></li>'
                for index in range(1, 5)
            )
            self._send_html(f'<ul id="headlines">{rows}<li class="more"><a href="/list">More stories</a></li></ul>')
            return

        if parsed.path.startswith("/detail/"):
            slug = parsed.path.split("/")[-1]
            body = LONG_ARTICLE_BODY if slug == "long" else f"Full content body for {slug}."
            self._send_html(f"""<!doctype html>
            <html><head><title>Detail {slug}</title></head>
            <body>
              <h1 class="detail-title">Article {slug}</h1>
              <article class="article-body">{body}</article>
            </body></html>""")
            return

        page_no = int(qs.get("page", ["1"])[0])
        next_html = (
            f'<a class="next-page" rel="next" href="/list?page={page_no + 1}">下一页</a>'
            if page_no < 3
            else '<a class="next-page disabled" aria-disabled="true">下一页</a>'
        )
        cards = "\n".join(
            f"""<article class="post-card" data-testid="card-{page_no}-{i}">
                  <h2><a href="/detail/p{page_no}-{i}">Post Title {page_no}-{i}</a></h2>
                  <p class="summary">Detailed summary text for post {page_no}-{i} in the feed.</p>
                  <span class="views">{page_no * 100 + i} views</span>
                  <time datetime="2026-11-18">2026-11-18</time>
                </article>"""
            for i in range(1, 5)
        )
        modal_html = (
            '<div id="cookie-modal" style="position:fixed;inset:0;z-index:999;background:rgba(0,0,0,0.5);">'
            '<button class="close-modal" onclick="document.getElementById(\'cookie-modal\').remove()">Close</button>'
            "</div>"
            if page_no == 1
            else ""
        )
        self._send_html(f"""<!doctype html>
        <html>
        <head><title>News List Page {page_no}</title></head>
        <body>
          {modal_html}
          <button id="alert-btn" onclick="window.__confirmed = confirm('Proceed?'); document.getElementById('dialog-res').textContent = String(window.__confirmed);">Trigger Confirm</button>
          <span id="dialog-res">idle</span>
          <a id="popup-link" href="/detail/popup-99" target="_blank">Open Popup</a>
          <main class="feed-list">
            {cards}
          </main>
          <div class="pager">{next_html}</div>
          <script>
            fetch('/api/feed?page={page_no}').then(r => r.json()).then(d => {{ window.__feed = d; }});
          </script>
        </body>
        </html>""")


@pytest.fixture(scope="module")
def target_base_url():
    server = ThreadingHTTPServer(("127.0.0.1", 0), _MockTargetSiteHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{port}"
    server.shutdown()


def test_safe_resolver_fixes_legacy_bugs():
    scope = ExecutionScope(inputs={"domain": "https://example.com", "section": "news"})
    scope.set_output("extract_list", "n1", {"items": [{"title": "A"}, {"title": "B"}], "count": 2})

    # Multi-token interpolation (legacy FlowRunner failed on `${a}/${b}` due to greedy fullmatch!)
    url = resolve_value("{{ $input.domain }}/{{ $input.section }}/index", scope)
    assert url == "https://example.com/news/index"

    # Pure single token preserves native Python list!
    items = resolve_value("{{ extract_list.items }}", scope)
    assert isinstance(items, list) and len(items) == 2

    # Cross-language JS/Python expression compatibility (.length, &&, true)
    cond = resolve_value({"$kind": "expr", "expr": "extract_list.items.length == 2 && $input.section == 'news'"}, scope)
    assert cond is True


@pytest.mark.asyncio
async def test_live_dom_recon_and_pagination_workflow(target_base_url: str, tmp_path: Path):
    sess = BrowserSession(headless=True, artifact_dir=tmp_path)
    try:
        recon = await sess.recon_page(f"{target_base_url}/list?page=1", settle_ms=600)
        dom = recon["dom"]
        assert dom["title"] == "News List Page 1"
        assert len(dom["repeatingCollections"]) >= 1
        assert dom["repeatingCollections"][0]["itemCount"] == 4
        assert len(dom["paginationControls"]) >= 1
        assert len(dom["overlays"]) >= 1
        assert len(recon["capturedJsonApis"]) >= 1
    finally:
        await sess.close()

    # Build a full pagination + structured extraction + deduplicated state + try_catch + popup + dialog workflow
    workflow = {
        "version": "1.0",
        "id": "wf_e2e",
        "name": "E2E Crawler Test",
        "stateSchema": [{"name": "items", "type": "array", "initialValue": []}],
        "nodes": [
            {"id": "start", "slug": "start", "type": "flow.start", "label": "入口", "position": {"x": 0, "y": 0}, "config": {}},
            {
                "id": "tap",
                "slug": "tap",
                "type": "page.network_tap",
                "label": "监听API",
                "position": {"x": 200, "y": 0},
                "config": {"mode": "bufferResponses", "tapName": "feed_api", "urlPattern": "**/api/feed*"},
            },
            {
                "id": "nav",
                "slug": "nav",
                "type": "page.navigate",
                "label": "打开列表",
                "position": {"x": 400, "y": 0},
                "config": {"action": "goto", "url": f"{target_base_url}/list?page=1", "waitUntil": "load"},
            },
            {
                "id": "clean",
                "slug": "clean",
                "type": "interact.dom_patch",
                "label": "移除遮挡弹窗",
                "position": {"x": 600, "y": 0},
                "config": {"action": "removeElements", "locator": {"strategy": "css", "selector": "#cookie-modal", "nth": "all"}},
            },
            {
                "id": "confirm_click",
                "slug": "confirm_click",
                "type": "interact.click",
                "label": "触发Confirm并自动接受",
                "position": {"x": 800, "y": 0},
                "config": {
                    "locator": {"strategy": "css", "selector": "#alert-btn", "nth": "first"},
                    "dialogAction": "accept",
                },
            },
            {
                "id": "popup_scope",
                "slug": "popup_scope",
                "type": "page.tab_scope",
                "label": "捕获弹窗详情",
                "position": {"x": 1000, "y": 0},
                "config": {
                    "mode": "capturePopup",
                    "triggerLocator": {"strategy": "css", "selector": "#popup-link", "nth": "first"},
                    "autoClose": True,
                },
            },
            {
                "id": "read_popup_h1",
                "slug": "popup_h1",
                "type": "extract.scalar",
                "label": "读取弹窗标题",
                "parentId": "popup_scope",
                "position": {"x": 40, "y": 60},
                "config": {"target": "text", "locator": {"strategy": "css", "selector": "h1.detail-title", "nth": "first"}},
            },
            {
                "id": "safe_try",
                "slug": "safe_try",
                "type": "control.try_catch",
                "label": "异常保护容器",
                "position": {"x": 1200, "y": 0},
                "config": {"captureScreenshotOnError": False},
            },
            {
                "id": "intentional_err",
                "slug": "intentional_err",
                "type": "interact.click",
                "label": "故意点击不存在元素",
                "parentId": "safe_try",
                "position": {"x": 40, "y": 60},
                "policy": {"timeoutMs": 300, "retryCount": 0, "onError": "fail"},
                "config": {"locator": {"strategy": "css", "selector": "#does-not-exist", "nth": "first"}},
            },
            {
                "id": "catch_log",
                "slug": "catch_recovered",
                "type": "data.transform",
                "label": "记录异常恢复",
                "position": {"x": 1400, "y": 160},
                "config": {
                    "operation": "composeObject",
                    "fields": [{"key": "recoveredError", "value": "{{ $error.message }}"}],
                },
            },
            {
                "id": "pager_loop",
                "slug": "pager_loop",
                "type": "control.loop",
                "label": "自动翻页循环",
                "position": {"x": 1400, "y": 0},
                "config": {
                    "loopMode": "pagination",
                    "nextPageLocator": {"strategy": "css", "selector": "a.next-page", "nth": "first"},
                    "pageWaitMs": 200,
                    "maxIterations": 5,
                },
            },
            {
                "id": "extract_cards",
                "slug": "extract_cards",
                "type": "extract.structured",
                "label": "结构化提取卡片",
                "parentId": "pager_loop",
                "position": {"x": 40, "y": 60},
                "config": {
                    "mode": "list",
                    "containerLocator": {"strategy": "css", "selector": "article.post-card", "nth": "all"},
                    "fields": [
                        {"name": "title", "selector": "h2 a", "source": "innerText", "transforms": ["trim"]},
                        {"name": "url", "selector": "h2 a", "source": "resolvedUrl", "attribute": "href"},
                        {"name": "views", "selector": ".views", "source": "innerText", "transforms": ["toInt"]},
                    ],
                },
            },
            {
                "id": "save_cards",
                "slug": "save_cards",
                "type": "data.transform",
                "label": "按URL去重汇总",
                "parentId": "pager_loop",
                "position": {"x": 320, "y": 60},
                "config": {
                    "operation": "upsertState",
                    "stateKey": "items",
                    "dedupeKey": "url",
                    "inputValue": {"$kind": "ref", "path": "extract_cards.items"},
                },
            },
            {
                "id": "read_api_tap",
                "slug": "api_data",
                "type": "extract.api_tap",
                "label": "读取缓冲接口",
                "position": {"x": 1950, "y": 0},
                "config": {"tapName": "feed_api", "consumeMode": "latest", "jmespath": "items[*].title"},
            },
            {
                "id": "emit",
                "slug": "emit",
                "type": "output.emit",
                "label": "导出结果集",
                "position": {"x": 2200, "y": 0},
                "config": {
                    "source": {"$kind": "ref", "path": "$state.items"},
                    "datasetName": "posts",
                    "exportFormat": "jsonl",
                },
            },
        ],
        "edges": [
            {"id": "e1", "source": "start", "target": "tap"},
            {"id": "e2", "source": "tap", "target": "nav"},
            {"id": "e3", "source": "nav", "target": "clean"},
            {"id": "e4", "source": "clean", "target": "confirm_click"},
            {"id": "e5", "source": "confirm_click", "target": "popup_scope"},
            {"id": "e6", "source": "popup_scope", "target": "safe_try"},
            {"id": "e7", "source": "safe_try", "target": "catch_log", "sourceHandle": "catch"},
            {"id": "e8", "source": "safe_try", "target": "pager_loop", "sourceHandle": "out"},
            {"id": "e9", "source": "extract_cards", "target": "save_cards"},
            {"id": "e10", "source": "pager_loop", "target": "read_api_tap"},
            {"id": "e11", "source": "read_api_tap", "target": "emit"},
        ],
    }

    runner = ActuatorRunner(headless=True, artifact_dir=str(tmp_path))
    result = await runner.run(workflow)

    assert result.status == "completed", f"Unexpected error: {result.error}"
    # 3 pages × 4 cards = 12 unique posts collected & auto-stopped when page 3 next-page had disabled class!
    assert len(result.datasets["posts"]) == 12
    assert result.datasets["posts"][0]["url"].startswith(target_base_url + "/detail/p1-1")
    assert result.datasets["posts"][0]["views"] == 101
    # Verify dialog was intercepted and accepted!
    assert result.nodeOutputs["confirm_click"]["dialogMessage"] == "Proceed?"
    # Verify popup tab extracted h1 and restored parent page!
    assert result.nodeOutputs["popup_h1"] == "Article popup-99"
    # Verify nested try_catch caught error without crashing workflow!
    assert result.nodeOutputs["safe_try"]["ok"] is False
    assert "recoveredError" in result.nodeOutputs["catch_recovered"]["value"]
    # Verify network tap extracted JSON via JMESPath!
    assert result.nodeOutputs["api_data"] == ["API Item 3-1", "API Item 3-2"]


@pytest.mark.asyncio
async def test_agent_actuator_toolkit_closed_loop(target_base_url: str):
    builder = CanvasGraphBuilder()
    toolkit = ActuatorToolkit(graph_builder=builder)
    try:
        recon_res, _, _ = await toolkit.execute_tool(
            "actuator_recon_page",
            {"url": f"{target_base_url}/list?page=1", "settleMs": 400},
        )
        top_col = recon_res["dom"]["repeatingCollections"][0]
        assert top_col["itemCount"] == 4

        loc_res, _, _ = await toolkit.execute_tool(
            "actuator_test_locator",
            {"strategy": "css", "selector": top_col["containerSelector"]},
        )
        assert loc_res["matchedCount"] == 4

        await toolkit.execute_tool(
            "canvas_upsert_node",
            {
                "id": "open_feed",
                "type": "page.navigate",
                "label": "打开新闻流",
                "connectFromId": "start",
                "config": {"action": "goto", "url": f"{target_base_url}/list?page=1"},
            },
        )
        await toolkit.execute_tool(
            "canvas_upsert_node",
            {
                "id": "extract_feed",
                "type": "extract.structured",
                "label": "提取列表",
                "connectFromId": "open_feed",
                "config": {
                    "mode": "list",
                    "containerLocator": {"strategy": "css", "selector": "article.post-card", "nth": "all"},
                    "fields": [{"name": "title", "selector": "h2 a", "source": "innerText"}],
                },
            },
        )
        await toolkit.execute_tool(
            "canvas_upsert_node",
            {
                "id": "emit_feed",
                "type": "output.emit",
                "label": "输出结果",
                "connectFromId": "extract_feed",
                "config": {"source": {"$kind": "ref", "path": "extract_feed.items"}, "datasetName": "default"},
            },
        )

        dry_res, patches, event = await toolkit.execute_tool("actuator_dry_run_workflow", {"maxIterationsCap": 2})
        assert dry_res["status"] == "completed"
        assert dry_res["datasets"]["default"]["totalCount"] == 4
        assert any(p["op"] == "pin_sample_output" for p in patches)
        assert event["type"] == "dry_run_report"
        assert event["run"]["runId"] == dry_res["runId"]
        assert len(event["run"]["datasets"]["default"]) == 4
        assert [trace["nodeId"] for trace in event["run"]["traces"]] == ["start", "open_feed", "extract_feed", "emit_feed"]
        assert "traces" not in dry_res
    finally:
        await toolkit.close()


@pytest.mark.asyncio
async def test_single_step_restores_live_state_and_runs_missing_predecessors(target_base_url: str, tmp_path: Path, monkeypatch):
    builder = CanvasGraphBuilder()
    for node_id, kind, options in [
        ("start", "flow.start", {}),
        ("open_article", "page.navigate", {"connect_from_id": "start", "config": {
            "url": f"{target_base_url}/detail/alpha",
        }}),
        ("headline", "extract.scalar", {"connect_from_id": "open_article", "config": {
            "locator": {"strategy": "css", "selector": "h1"},
        }}),
        ("remember", "data.transform", {"connect_from_id": "headline", "config": {
            "operation": "setState", "stateKey": "items",
            "inputValue": {"$kind": "ref", "path": "headline"},
        }}),
        ("read_state", "data.transform", {"connect_from_id": "remember", "config": {
            "operation": "composeObject", "fields": {"title": "{{ $state.items }}"},
        }}),
        ("following", "page.navigate", {"connect_from_id": "read_state", "config": {
            "url": f"{target_base_url}/detail/following",
        }}),
    ]:
        builder.upsert_node(node_id, kind, **options)

    app = create_actuator_app(str(tmp_path))
    events: list[dict] = []

    async def record_event(_session, payload):
        events.append(payload)

    monkeypatch.setattr(app.state.hub, "broadcast", record_event)
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        async def step(node_id: str, session_id: str = "step-prefix") -> dict:
            response = await client.post(f"/sessions/{session_id}/step", json={
                "workflow": builder.snapshot_dict(), "nodeId": node_id,
            })
            assert response.status_code == 200, response.text
            return response.json()

        source = await step("remember")
        assert not source["reusedContext"]
        assert [trace["nodeId"] for trace in source["traces"]] == ["start", "open_article", "headline", "remember"]
        receipt = await step("read_state")
        assert receipt["reusedContext"]
        assert [trace["nodeId"] for trace in receipt["traces"]] == ["read_state"]
        assert receipt["trace"]["output"]["value"] == {"title": "Article alpha"}
        assert receipt["pageUrl"].endswith("/alpha")

        builder.upsert_node("remember", "data.transform", config={"inputValue": "updated"})
        changed = await step("read_state")
        assert changed["reusedContext"]
        assert [trace["nodeId"] for trace in changed["traces"]] == ["remember", "read_state"]
        assert changed["trace"]["output"]["value"] == {"title": "updated"}

        await app.state.hub.sessions["step-prefix"].current_page.reload()
        reloaded = await step("read_state")
        assert not reloaded["reusedContext"]
        assert [trace["nodeId"] for trace in reloaded["traces"]] == ["start", "open_article", "headline", "remember", "read_state"]

        builder.upsert_node("article_loop", "control.loop", connect_from_id="read_state",
                            config={"items": [{"url": f"{target_base_url}/detail/beta"}]})
        builder.upsert_node("detail_tab", "page.tab_scope", parent_id="article_loop", config={"url": "{{ $loop.item.url }}"})
        builder.upsert_node("tab_headline", "extract.scalar", parent_id="detail_tab",
                            config={"locator": {"strategy": "css", "selector": "h1"}})
        inside_tab = await step("tab_headline")
        assert inside_tab["trace"]["output"] == "Article beta"
        assert inside_tab["trace"]["iteration"] == 0
        assert inside_tab["pageUrl"].endswith("/alpha")
        assert "following" not in [trace["nodeId"] for trace in inside_tab["traces"]]
        assert [event["nodeId"] for event in events if event["event"] == "node.paused"] == ["detail_tab", "article_loop"]


@pytest.mark.asyncio
async def test_agent_repairs_tab_scope_collection(target_base_url: str):
    builder = CanvasGraphBuilder()
    for node_id, node_type, options in [
        ("start", "flow.start", {}),
        ("articles", "control.loop", {
            "connect_from_id": "start",
            "config": {"loopMode": "forEachData", "items": [
                {"url": f"{target_base_url}/detail/{slug}"} for slug in ("alpha", "beta")
            ]},
        }),
        ("detail", "page.tab_scope", {
            "parent_id": "articles", "config": {"url": "{{ $loop.item.url }}"},
        }),
        ("title", "extract.scalar", {
            "parent_id": "detail", "config": {
                "source": "innerText", "locator": {"strategy": "css", "selector": "h1"},
            },
        }),
        ("compose_record", "data.transform", {
            "parent_id": "detail", "connect_from_id": "title", "config": {
                "operation": "composeObject",
                "fields": {"title": {"$kind": "ref", "path": "title"}, "url": "{{ $loop.item.url }}"},
            },
        }),
        ("collect_items", "data.transform", {
            "parent_id": "articles", "connect_from_id": "detail",
            "config": {"inputValue": {"$kind": "ref", "path": "compose_record.value"}},
        }),
        ("emit", "output.emit", {"connect_from_id": "articles"}),
    ]:
        builder.upsert_node(node_id, node_type, **options)

    toolkit = ActuatorToolkit(graph_builder=builder)
    try:
        snapshot = builder.snapshot_dict()
        report, patches, _ = await toolkit.execute_tool("actuator_dry_run_workflow", {})
        assert report["stage"] == "preflight"
        assert report["scopeIssues"][0]["producerParentId"] == "detail"
        assert not patches

        result, patches, _ = await toolkit.execute_tool("canvas_upsert_node", {
            "id": "collect_items", "type": "data.transform",
            "config": {"inputValue": {"$kind": "expr", "expr": "coalesce(compose_record.value, null)"}},
        })
        assert not result["ok"] and result["scopeIssues"][0]["field"] == "inputValue"
        assert not patches and builder.snapshot_dict() == snapshot

        result, patches, _ = await toolkit.execute_tool("canvas_upsert_node", {
            "id": "collect_items", "type": "data.transform",
            "parentId": "detail", "connectFromId": "compose_record",
        })
        assert result["ok"]
        assert {"op": "remove_edge", "edgeId": "e_detail_collect_items_out"} in patches
        assert not builder.scope_issues()

        report, _, _ = await toolkit.execute_tool("actuator_dry_run_workflow", {"maxIterationsCap": 2})
        assert report["ok"], report
        assert report["datasets"]["default"]["sampleRows"] == [
            {"title": f"Article {slug}", "url": f"{target_base_url}/detail/{slug}"} for slug in ("alpha", "beta")
        ]
        assert report["stateCounts"]["items"] == 2
    finally:
        await toolkit.close()


@pytest.mark.asyncio
async def test_agent_infers_inner_edges_and_repairs_container_exit(target_base_url: str):
    graph = CanvasGraphBuilder()
    toolkit = ActuatorToolkit(graph_builder=graph)
    urls = [f"{target_base_url}/detail/{slug}" for slug in ("alpha", "beta")]

    async def upsert(node_id, node_type, **args):
        return await toolkit.execute_tool("canvas_upsert_node", {"id": node_id, "type": node_type, **args})

    try:
        await upsert("article_loop", "control.loop", connectFromId="start", config={
            "loopMode": "forEachData", "items": [{"url": url} for url in urls],
        })
        detail, patches, _ = await upsert("detail", "page.tab_scope", parentId="article_loop",
            connectFromId="article_loop", config={"url": "{{ $loop.item.url }}"})
        assert detail["ok"] and detail["containerEntry"] and not detail["incoming"]
        assert not any(patch["op"] == "add_edge" for patch in patches)

        headline, _, _ = await upsert("headline", "extract.scalar", connectFromId="detail", connectFromHandle="body",
            config={"locator": {"strategy": "css", "selector": "h1"}})
        assert headline["ok"] and headline["parentId"] == "detail" and headline["containerEntry"]
        collect, _, _ = await upsert("collect", "data.transform", connectFromId="headline", config={
            "operation": "appendState", "inputValue": {"$kind": "ref", "path": "headline"},
        })
        assert collect["parentId"] == "detail"
        assert collect["incoming"] == [{"sourceId": "headline", "sourceHandle": "out"}]

        snapshot = graph.snapshot_dict()
        result, patches, _ = await upsert("misplaced", "data.transform", parentId="detail", connectFromId="detail")
        assert not result["ok"] and not patches
        assert result["scopeIssues"][0]["sameScopePredecessors"] == ["headline", "collect"]
        assert graph.snapshot_dict() == snapshot

        result, patches, _ = await upsert("emit", "output.emit", connectFromId="collect")
        assert not result["ok"] and not patches
        issue = result["scopeIssues"][0]
        assert issue["code"] == "cross_scope_edge" and issue["sourceParentId"] == "detail" and issue["targetParentId"] is None
        assert issue["repairs"] == [{"parentId": "", "connectFromId": "article_loop", "connectFromHandle": "out"}]
        assert graph.snapshot_dict() == snapshot
        result, _, _ = await upsert("emit", "output.emit", **issue["repairs"][0])
        assert result["incoming"] == [{"sourceId": "article_loop", "sourceHandle": "out"}]

        report, _, event = await toolkit.execute_tool("actuator_dry_run_workflow", {"maxIterationsCap": 2})
        assert report["ok"], report
        assert event["run"]["datasets"]["default"] == ["Article alpha", "Article beta"]
    finally:
        await toolkit.close()


@pytest.mark.asyncio
async def test_agent_graph_patches_keep_nested_workflow_consistent():
    builder = CanvasGraphBuilder()
    toolkit = ActuatorToolkit(graph_builder=builder)

    await toolkit.execute_tool("canvas_upsert_node", {"id": "outer", "type": "control.loop"})
    await toolkit.execute_tool(
        "canvas_upsert_node", {"id": "inner", "type": "control.try_catch", "parentId": "outer"}
    )
    await toolkit.execute_tool(
        "canvas_upsert_node", {"id": "child", "type": "extract.scalar", "parentId": "inner"}
    )
    snapshot = builder.snapshot_dict()
    with pytest.raises(ValueError, match="inside itself or a descendant"):
        await toolkit.execute_tool(
            "canvas_upsert_node", {"id": "outer", "type": "control.loop", "parentId": "inner"}
        )
    with pytest.raises(ValueError, match="no output handle"):
        await toolkit.execute_tool(
            "canvas_upsert_node",
            {"id": "bad_link", "type": "output.emit", "connectFromId": "outer", "connectFromHandle": "missing"},
        )
    assert builder.snapshot_dict() == snapshot
    _, patches, _ = await toolkit.execute_tool("canvas_remove_node", {"nodeId": "outer"})
    assert patches == [{"op": "remove_node", "nodeId": "outer"}]
    assert [node["id"] for node in builder.snapshot_dict()["nodes"]] == ["start"]


@pytest.mark.asyncio
async def test_extended_playwright_nodes_and_actionability(target_base_url: str, tmp_path: Path):
    steps = [
        ("start", "flow.start", {}),
        ("open", "page.navigate", {"url": f"{target_base_url}/controls"}),
        ("view", "page.emulate", {"width": 640, "height": 720}),
        ("media", "page.emulate", {"operation": "media", "media": "print", "colorScheme": "dark",
                                   "reducedMotion": "reduce"}),
        ("stash", "page.storage", {"storage": "sessionStorage", "operation": "set", "key": "filter",
                                   "value": "North & West"}),
        ("read", "page.storage", {"storage": "sessionStorage", "key": "filter"}),
        ("focus", "interact.focus", {"locator": {"selector": "#query"}}),
        ("type_query", "interact.keyboard", {"operation": "insertText", "text": "{{ read.value }}"}),
        ("submit", "interact.keyboard", {"key": "Enter"}),
        ("assert_query", "wait.assert", {"assertion": "text", "expectedText": "North & West",
                                       "locator": {"selector": "#result"}}),
        ("assert_title", "wait.assert", {"assertion": "title", "expectedText": "Playwright controls"}),
        ("assert_url", "wait.assert", {"assertion": "url", "expectedText": "**/controls"}),
        ("blur", "interact.focus", {"operation": "blur", "locator": {"selector": "#query"}}),
        ("trial", "interact.click", {"trial": True, "locator": {"selector": "#mouse"},
                                     "awaitResponsePattern": "**/never"}),
        ("idle", "wait.assert", {"assertion": "text", "expectedText": "idle", "locator": {"selector": "#mouse-state"}}),
        ("shift_click", "interact.click", {"modifiers": ["Shift"], "locator": {"selector": "#mouse"}}),
        ("shift_seen", "wait.assert", {"assertion": "text", "expectedText": "shift",
                                      "locator": {"selector": "#mouse-state"}}),
        ("geometry", "extract.element_info", {"locator": {"selector": "#mouse"}}),
        ("click_coordinates", "interact.pointer", {"x": {"$kind": "expr", "expr": "geometry.value.x + 5"},
                                                   "y": {"$kind": "expr", "expr": "geometry.value.y + 5"}}),
        ("coordinate_seen", "wait.assert", {"assertion": "text", "expectedText": "plain",
                                           "locator": {"selector": "#mouse-state"}}),
        ("a11y", "extract.element_info", {"inspect": "ariaSnapshot", "locator": {"selector": "h1"}}),
        ("columns", "extract.table", {"locator": {"selector": "#report"}}),
        ("assert_rows", "wait.assert", {"assertion": "count", "expectedCount": 2,
                                       "locator": {"selector": "#report tbody tr"}}),
        ("failed_assert", "wait.assert", {"assertion": "count", "expectedCount": 0,
                                         "locator": {"selector": "#report tbody tr"}}),
    ]
    nodes = [
        {"id": key, "slug": key, "type": typ, "label": key, "config": config, "policy": {"timeoutMs": 2000}}
        for key, typ, config in steps
    ]
    nodes[-1]["policy"] = {"timeoutMs": 200, "onError": "fallback_value", "fallbackValue": {"matched": False}}
    edges = [{"id": f"e_{idx}", "source": left[0], "target": right[0]}
             for idx, (left, right) in enumerate(zip(steps, steps[1:]))]
    result = await ActuatorRunner(artifact_dir=tmp_path).run({"nodes": nodes, "edges": edges})
    assert result.status == "completed", result.error
    outputs = result.nodeOutputs
    assert (outputs["view"]["width"], outputs["view"]["height"]) == (640, 720)
    assert {k: outputs["media"][k] for k in ("media", "colorScheme", "reducedMotion")} == {
        "media": "print", "colorScheme": "dark", "reducedMotion": True,
    }
    assert outputs["read"]["value"] == "North & West"
    assert outputs["focus"]["focused"] and not outputs["blur"]["focused"]
    assert outputs["trial"]["actionable"] and not outputs["trial"]["clicked"]
    assert "heading" in outputs["a11y"]["value"]
    assert outputs["columns"] == {
        "columns": ["Area", "Value", "Value_2"], "count": 2,
        "items": [{"Area": "North", "Value": "12", "Value_2": "18"},
                  {"Area": "North", "Value": "7", "Value_2": "4"}],
    }
    assert outputs["failed_assert"] == {"matched": False}
    assert result.traces[-1].status == "skipped"


@pytest.mark.asyncio
async def test_workflow_browser_recovery_rejects_stale_preview_actions(target_base_url, tmp_path):
    app = create_actuator_app(str(tmp_path))
    hub = app.state.hub
    hub.idle_seconds = 0
    a = f"/sessions/{workflow_session_id('workbench', '流程 A')}"
    b = f"/sessions/{workflow_session_id('workbench', '流程 B')}"
    url_a = f"{target_base_url}/detail/a"
    url_b = f"{target_base_url}/detail/b"
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://actuator") as client:
        try:
            await client.put(a + "/leases/agent-test")
            first = (await client.post(a + "/recon", json={"url": url_a, "settleMs": 0})).json()
            assert first["dom"]["url"] == url_a
            second = (await client.post(b + "/recon", json={"url": url_b, "settleMs": 0})).json()
            assert second["dom"]["url"] == url_b
            await hub.reclaim_idle()
            assert (await client.get(a + "/screenshot")).json()["pageVersion"] == first["pageVersion"]
            assert (await client.get(b + "/screenshot")).json()["pageVersion"] is None
            await client.delete(a + "/leases/agent-test")
            await hub.reclaim_idle()
            assert (await client.get(a + "/screenshot")).json()["pageVersion"] is None
            action = {"action": "click", "x": 50, "y": 50, "pageVersion": first["pageVersion"]}
            assert (await client.post(a + "/preview-action", json=action)).status_code == 409
            assert a.split("/")[-1] not in hub.sessions
            reopened = (await client.post(a + "/recon", json={"url": url_a, "settleMs": 0})).json()
            assert reopened["pageVersion"] != first["pageVersion"]
            assert (await client.post(a + "/preview-action", json=action)).status_code == 409
            assert (await client.post(a + "/preview-action", json={**action, "pageVersion": reopened["pageVersion"]})).status_code == 200
        finally:
            await hub.close_all()


@pytest.mark.asyncio
async def test_preview_home_and_browser_history(target_base_url: str, tmp_path: Path):
    app = create_actuator_app(str(tmp_path))
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://actuator.test"
    ) as client:
        prefix = "/sessions/history-preview"
        empty = await client.get(prefix + "/preview-navigation")
        assert empty.json() == {
            "url": "", "pageVersion": None, "canGoBack": False, "canGoForward": False, "supportsPointerDrag": True,
        }
        assert not app.state.hub.sessions

        async def action(name):
            result = await client.post(prefix + "/preview-action", json={"action": name, "captureScreenshot": False})
            result.raise_for_status()
            return result.json()

        previous_url = f"{target_base_url}/detail/previous"
        target = f"{target_base_url}/detail/history"
        for url in (previous_url, target):
            opened = await client.post(prefix + "/preview-navigate", json={"url": url})
            opened.raise_for_status()
        assert (await client.get(prefix + "/preview-navigation")).json()["canGoBack"]

        previous = await action("back")
        assert previous["url"] == previous_url and previous["canGoForward"]
        following = await action("forward")
        assert following["url"] == target and not following["canGoForward"]
        blank = await action("home")
        assert blank["url"] == "about:blank" and blank["canGoBack"]
        assert (await action("back"))["url"] == target
        assert (await action("forward"))["url"] == "about:blank"


@pytest.mark.asyncio
async def test_preview_pointer_relays_hover_and_leave_without_clicking(target_base_url: str, tmp_path: Path):
    app = create_actuator_app(str(tmp_path))
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://actuator.test"
    ) as client:
        prefix = "/sessions/pointer-preview"
        opened = await client.post(prefix + "/preview-navigate", json={"url": f"{target_base_url}/controls"})
        opened.raise_for_status()
        session = app.state.hub.sessions["pointer-preview"]
        target = session.current_page.locator("#mouse")
        bounds = await target.bounding_box()
        assert bounds is not None
        revision = session.browser_revision
        params = {"pageVersion": opened.json()["pageVersion"], "captureScreenshot": False}
        moved = await client.post(prefix + "/preview-action", json={
            **params, "action": "move", "x": bounds["x"] + bounds["width"] / 2,
            "y": bounds["y"] + bounds["height"] / 2,
        })
        moved.raise_for_status()
        assert "screenshotBase64" not in moved.json()
        assert await target.evaluate("node => node.matches(':hover')")
        left = await client.post(prefix + "/preview-action", json={**params, "action": "leave"})
        left.raise_for_status()
        assert not await target.evaluate("node => node.matches(':hover')")
        assert await session.current_page.locator("#mouse-state").inner_text() not in ("plain", "shift")
        assert session.browser_revision == revision


@pytest.mark.asyncio
async def test_preview_pointer_drags_and_releases_its_own_gesture(target_base_url: str, tmp_path: Path):
    app = create_actuator_app(str(tmp_path))
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://actuator.test"
    ) as client:
        prefix = "/sessions/drag-preview"
        opened = await client.post(prefix + "/preview-navigate", json={"url": f"{target_base_url}/controls"})
        opened.raise_for_status()
        page = app.state.hub.sessions["drag-preview"].current_page
        await page.evaluate("""() => {
            window.dragEvents = [];
            const target = document.createElement('div');
            target.style.cssText = 'position:fixed;inset:200px auto auto 100px;width:200px;height:60px;background:red';
            document.body.append(target);
            target.addEventListener('pointerdown', event => target.setPointerCapture(event.pointerId));
            for (const name of ['pointerdown', 'pointermove', 'pointerup']) {
                target.addEventListener(name, event => dragEvents.push([name, event.clientX, event.buttons]));
            }
        }""")
        version = opened.json()["pageVersion"]

        async def action(name, x=110, *, gesture="drag", page_version=version):
            response = await client.post(prefix + "/preview-action", json={
                "action": name, "gestureId": gesture, "pageVersion": page_version, "x": x, "y": 230,
                "captureScreenshot": False,
            })
            response.raise_for_status()

        await action("down")
        await action("up", 130, gesture="old")
        await action("move", 420)
        await action("up", 450)
        events = await page.evaluate("dragEvents")
        assert events[-4:] == [
            ["pointerdown", 110, 1],
            ["pointermove", 420, 1],
            ["pointermove", 450, 1],
            ["pointerup", 450, 0],
        ]
        await action("down", gesture="cancelled")
        await action("cancel", gesture="cancelled", page_version="stale")
        assert (await page.evaluate("dragEvents.at(-1)")) == ["pointerup", -1, 0]


@pytest.mark.asyncio
async def test_preview_keyboard_types_pastes_and_submits_in_order(target_base_url: str, tmp_path: Path):
    app = create_actuator_app(str(tmp_path))
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://actuator.test"
    ) as client:
        prefix = "/sessions/keyboard-preview"
        response = await client.post(f"{prefix}/recon", json={"url": f"{target_base_url}/controls", "settleMs": 0})
        response.raise_for_status()
        page = app.state.hub.sessions["keyboard-preview"].current_page
        bounds = await page.locator("#query").bounding_box()
        assert bounds
        response = await client.post(f"{prefix}/preview-action", json={
            "action": "click", "x": bounds["x"] + bounds["width"] / 2, "y": bounds["y"] + bounds["height"] / 2,
        })
        response.raise_for_status()
        response = await client.post(f"{prefix}/preview-action", json={"action": "keyboard", "inputs": [
            *({"kind": "key", "value": key} for key in ("Shift+H", "e", "l", "l", "o", "Backspace", "o")),
            {"kind": "text", "value": "，世界"},
            {"kind": "key", "value": "Enter"},
            {"kind": "key", "value": "Tab"},
        ]})
        response.raise_for_status()
        assert response.json()["screenshotBase64"]
        assert await page.locator("#query").input_value() == "Hello，世界"
        await page.locator("#result").filter(has_text="Hello，世界").wait_for(timeout=4000)
        assert await page.evaluate("document.activeElement.id") == "mouse"


@pytest.mark.asyncio
@pytest.mark.parametrize("strategy", ["css", "xpath"])
async def test_picker_opens_nearest_navigation_and_selects_repeated_links(target_base_url: str, tmp_path: Path, strategy: str):
    workflow = {"id": "picker", "nodes": [
        {"id": "old", "slug": "old", "type": "page.navigate", "label": "Old page",
         "config": {"url": f"{target_base_url}/detail/old"}},
        {"id": "wanted", "slug": "wanted", "type": "page.navigate", "label": "Headlines",
         "config": {"url": "{{ $input.address }}"}},
        {"id": "other", "slug": "other", "type": "page.navigate", "label": "Unrelated page",
         "config": {"url": f"{target_base_url}/detail/other"}},
        {"id": "extract", "slug": "extract", "type": "extract.structured", "label": "Extract"},
    ], "edges": [
        {"id": "e1", "source": "old", "target": "wanted"},
        {"id": "e2", "source": "wanted", "target": "extract"},
    ], "inputs": [{"name": "address", "type": "url", "default": f"{target_base_url}/picker-list"}]}
    app = create_actuator_app(str(tmp_path))
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://actuator.test"
    ) as client:
        reply = await client.post("/sessions/picker/picker-preview", json={"workflow": workflow, "nodeId": "extract"})
        reply.raise_for_status()
        assert reply.json()["url"] == f"{target_base_url}/picker-list" and reply.json()["screenshotBase64"]
        page = app.state.hub.sessions["picker"].current_page
        bounds = await page.get_by_text("Headline 1", exact=True).bounding_box()
        assert bounds
        picked = await client.post("/sessions/picker/pick-element", json={
            "x": bounds["x"] + bounds["width"] / 2, "y": bounds["y"] + bounds["height"] / 2,
            "collection": True, "includeAttributes": True,
        })
        picked.raise_for_status()
        element = picked.json()["element"]
        assert element["matchCount"] == 1
        assert element["xpathMatchCount"] == 1
        assert await page.locator("xpath=" + element["xpathSelector"]).inner_text() == "Headline 1"
        group = element["collection"]
        assert group["selector"] == "#headlines > li.story"
        assert group["count"] == 4 and len(group["boxes"]) == 4
        assert group["samples"] == ["Headline 1", "Headline 2", "Headline 3"]
        discovery_request = {"x": bounds["x"] + bounds["width"] / 2, "y": bounds["y"] + bounds["height"] / 2,
                             "discover": {"selector": element["cssSelector"], "frameChain": []}}
        discovered = await client.post("/sessions/picker/pick-element", json=discovery_request)
        discovered.raise_for_status()
        matches = discovered.json()["element"]["discovery"]
        assert [match["kind"] for match in matches] == ["element", "list"]
        assert all(match["count"] == 4 and len(match["boxes"]) == 4 for match in matches)
        assert matches[0]["samples"] == group["samples"]
        assert matches[1]["selector"] == group["selector"]
        expected = [f"Headline {index}" for index in range(1, 5)]
        assert await page.locator(matches[0]["selector"]).all_inner_texts() == expected
        assert await page.locator("xpath=" + matches[0]["xpathSelector"]).all_inner_texts() == expected
        discovery_request["discover"]["selector"] = "#old-element"
        assert (await client.post("/sessions/picker/pick-element", json=discovery_request)).status_code == 409
        fields = group["fields"]
        container = group["xpathSelector" if strategy == "xpath" else "selector"]
        title = fields["titleXPath" if strategy == "xpath" else "titleSelector"]
        link = fields["linkXPath" if strategy == "xpath" else "linkSelector"]
        assert container and title and link
        field_pick = await client.post("/sessions/picker/pick-element", json={
            "x": bounds["x"] + bounds["width"] / 2, "y": bounds["y"] + bounds["height"] / 2,
            "includeAttributes": True, "relativeTo": container, "relativeStrategy": strategy,
        })
        field_pick.raise_for_status()
        # Mixed strategies and the self selector must also work with an XPath list root.
        relative = field_pick.json()["element"]
        assert relative["relativeSelector"] and relative["relativeXPath"]
        assert relative["linkRelativeSelector"] and relative["linkRelativeXPath"]
        workflow["nodes"][-1]["config"] = {
            "mode": "list", "containerLocator": {"strategy": strategy, "selector": container}, "fields": [
                {"name": "title", "selector": title, "strategy": strategy, "source": "innerText"},
                {"name": "url", "selector": link, "strategy": strategy, "source": "resolvedUrl"},
                {"name": "custom", "selector": relative["relativeXPath"], "strategy": "xpath", "source": "innerText"},
                {"name": "class", "selector": ".", "strategy": "xpath", "source": "attribute", "attribute": "class"},
            ],
        }
        result = await client.post("/sessions/picker/step", json={"workflow": workflow, "nodeId": "extract", "sampleLimit": 5})
        result.raise_for_status()
        assert result.json()["trace"]["output"]["items"] == [
            {"title": f"Headline {index}", "url": f"{target_base_url}/detail/hot-{index}",
             "custom": f"Headline {index}", "class": "story odd" if index % 2 else "story even"} for index in range(1, 5)
        ]
        # An existing page stays in place; a fresh unconnected canvas uses the latest navigation.
        workflow["edges"] = []
        current = await client.post("/sessions/picker/picker-preview", json={"workflow": workflow, "nodeId": "extract"})
        assert current.json()["url"] == f"{target_base_url}/picker-list"
        fallback = await client.post("/sessions/unconnected/picker-preview", json={"workflow": workflow, "nodeId": "extract"})
        assert fallback.json()["url"] == f"{target_base_url}/detail/other"


@pytest.mark.asyncio
async def test_preview_element_picker_resolves_unique_elements_inside_frames(tmp_path: Path):
    session = BrowserSession(artifact_dir=tmp_path)
    try:
        page = await session.ensure_started()
        await page.set_content("""<style>body { min-height: 100vh; }</style>
            <button>Outside one</button><button>Outside two</button>
            <a id="details" href="https://example.test/detail" class="action" data-empty="" rel="nofollow">Details</a>
            <iframe id="content" title="content"
                srcdoc="<section><button>Inside one</button><button>Inside two</button></section>"></iframe>""")

        async def inspect(locator):
            rect = await locator.bounding_box()
            assert rect
            element = await session.pick_element(rect["x"] + rect["width"] / 2, rect["y"] + rect["height"] / 2)
            assert element
            assert element["matchCount"] == 1
            assert element["boundingBox"] == pytest.approx(rect)
            return element

        outside = await inspect(page.get_by_role("button", name="Outside two"))
        assert outside["frameChain"] == []
        assert await page.locator(outside["cssSelector"]).inner_text() == "Outside two"

        frame = page.frame_locator("#content")
        inside = await inspect(frame.get_by_role("button", name="Inside two"))
        assert inside["frameChain"] == ["#content"]
        assert await frame.locator(inside["cssSelector"]).inner_text() == "Inside two"
        assert await frame.locator("xpath=" + inside["xpathSelector"]).inner_text() == "Inside two"
        bounds = inside["boundingBox"]
        iterated = await session.pick_element(bounds["x"] + bounds["width"] / 2, bounds["y"] + bounds["height"] / 2, discover=True)
        assert iterated["frameChain"] == ["#content"]
        [match] = iterated["discovery"]
        assert match["kind"] == "element" and match["count"] == 2
        assert match["boxes"][1] == pytest.approx(bounds)
        assert await frame.locator(match["selector"]).all_inner_texts() == ["Inside one", "Inside two"]

        rect = await page.locator("#details").bounding_box()
        assert rect
        hovered = await session.pick_element(rect["x"] + 5, rect["y"] + 5)
        assert hovered and "attributes" not in hovered
        clicked = await session.pick_element(rect["x"] + 5, rect["y"] + 5, include_attributes=True)
        assert clicked and clicked["tag"] == "a"
        assert clicked["href"] == "https://example.test/detail"
        assert {attr["name"]: attr["value"] for attr in clicked["attributes"]} == {
            "id": "details", "href": "https://example.test/detail", "class": "action", "data-empty": "", "rel": "nofollow",
        }

        blank = await session.pick_element(500, 400)
        assert blank and blank["cssSelector"] == "body"

        await page.set_content("""<section id="gallery">
            <img class="tile" src="data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'/%3E" alt="Hill" width="40" height="30">
            <img class="tile" src="data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'/%3E" alt="Lake" width="40" height="30">
        </section>""")
        photo = await page.locator(".tile").last.bounding_box()
        assert photo
        picked = await session.pick_element(photo["x"] + 5, photo["y"] + 5, collection=True)
        group = picked["collection"]
        assert group["samples"] == ["Hill", "Lake"] and group["count"] == 2
        assert await page.locator(group["selector"]).count() == await page.locator("xpath=" + group["xpathSelector"]).count() == 2
    finally:
        await session.close()


@pytest.mark.asyncio
async def test_detail_navigation_uses_the_extracted_item(target_base_url: str, tmp_path: Path):
    def node(slug, typ, config, parent=None):
        return {"id": slug, "slug": slug, "type": typ, "label": slug, "parentId": parent, "config": config}

    nodes = [
        node("start", "flow.start", {}),
        node("index", "page.navigate", {"url": f"{target_base_url}/list?page=2"}),
        node("list", "extract.structured", {
            "mode": "list", "limit": 2, "containerLocator": {"selector": "article.post-card"},
            "fields": [{"name": "link", "selector": "h2 a", "source": "attribute", "attribute": "href"}],
        }),
        node("loop_posts", "control.loop", {
            "loopMode": "items", "items": {"$kind": "ref", "path": "list.items"}, "maxIterations": 2,
        }),
        node("open_post", "page.navigate", {"url": "{{ $loop.item.link }}"}, "loop_posts"),
        node("detail", "extract.structured", {
            "mode": "single", "fields": [{"name": "title", "selector": "h1.detail-title", "source": "innerText"}],
        }, "loop_posts"),
        node("emit", "output.emit", {"source": {"$kind": "ref", "path": "detail"}}, "loop_posts"),
    ]
    edges = [{"id": f"e_{i}", "source": src, "target": dst} for i, (src, dst) in enumerate([
        ("start", "index"), ("index", "list"), ("list", "loop_posts"), ("open_post", "detail"), ("detail", "emit"),
    ])]
    builder = CanvasGraphBuilder({"nodes": nodes, "edges": edges})
    with pytest.raises(ValueError, match="invalid loopMode"):
        builder.upsert_node("loop_posts", "control.loop", config={"loopMode": "unknown"})
    node_res, _ = builder.upsert_node("loop_posts", "control.loop", config={"loopMode": "items"})
    assert node_res["config"]["loopMode"] == "forEachData"

    runner = ActuatorRunner(artifact_dir=tmp_path)
    result = await runner.run({"nodes": nodes, "edges": edges})
    assert result.status == "completed", result.error
    assert result.datasets["default"] == [{"title": "Article p2-1"}, {"title": "Article p2-2"}]

    nodes[3]["config"]["loopMode"] = "count"
    failed = await runner.run({"nodes": nodes, "edges": edges})
    assert failed.status == "failed"
    failed_step = next(step for step in failed.traces if step.status == "error")
    assert failed_step.slug == "open_post"
    assert failed_step.iteration == 0
    assert failed_step.diagnostics == {"loopItemType": "int"}
    assert "$loop.item.link" in failed_step.error


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["saved", "rejected", "offline"])
async def test_agent_creates_distinct_workflow_before_building(monkeypatch, outcome):
    old_workflow = {"id": "old_flow", "name": "保留原流程", "nodes": [
        {"id": "original_node", "slug": "original_node", "type": "flow.start", "label": "原有入口"},
    ]}
    new_workflow = {"id": "new_flow", "name": "独立流程", "nodes": [
        {"id": "start", "slug": "start", "type": "flow.start", "label": "新入口"},
    ]}
    requests = []

    async def create_completion(**kwargs):
        requests.append(kwargs)

        async def stream():
            yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(
                content="已打开新流程。", tool_calls=[]
            ))])

        return stream()

    async def close():
        pass

    client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_completion)), close=close)
    monkeypatch.setattr("geefox_agent.agent.AsyncOpenAI", lambda **_kwargs: client)
    operations = WorkflowOperations()
    agent = GeeFoxRuleAgent(LLMSettings(apiKey="test"))
    events = []
    async for event in agent.stream_session(
        [{"role": "user", "content": "帮我新建流程 然后爬取百度的最新热搜的标题和url"}],
        current_workflow=old_workflow,
        workflow_operations=operations if outcome != "offline" else None,
    ):
        events.append(event)
        if event["type"] == "workflow_operation":
            assert event["operation"] == {"action": "create"}
            assert requests == []
            reply = {"ok": True, "activeWorkflowId": "new_flow", "workflow": new_workflow} if outcome == "saved" else {
                "ok": False, "error": "本地存储不可写。",
            }
            assert operations.complete(event["requestId"], reply)
    assert not operations.pending
    assert not any(event["type"] == "graph_patch" for event in events)
    if outcome == "saved":
        assert "new_flow" in requests[0]["messages"][0]["content"]
        assert "original_node" not in requests[0]["messages"][0]["content"]
        assert events[-1]["type"] == "done" and events[-1]["workflow"]["id"] == "new_flow"
    else:
        assert requests == []
        expected_error = "本地存储不可写" if outcome == "rejected" else "当前客户端未连接流程管理器"
        assert events[-1]["type"] == "error" and expected_error in events[-1]["content"]


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["accepted", "accepted_at_limit", "failed", "unreviewed"])
async def test_agent_requires_current_execution_and_quality_review(monkeypatch, outcome):
    calls = []
    prompts = []
    available_tools = []
    turns = [
        ("canvas_upsert_node", '{"id":"loop"}'),
        ("actuator_dry_run_workflow", "{}"),
        "已全部验证通过。",
    ]
    if outcome != "failed":
        turns.extend([("canvas_upsert_node", '{"id":"loop","fixed":true}'), "直接完成。"])
        if outcome.startswith("accepted"):
            turns.append(("actuator_review_output", '{"runId":"fixed","decision":"accept","reason":"两条正文都符合请求"}'))
            if outcome == "accepted":
                turns.append("修复后验证成功。")
        else:
            turns.extend(["数据还没看，但我宣布完成。", "仍未验收。", "还是没有验收。"])
    else:
        turns.append("试跑已经通过，可以结束。")

    async def create_completion(**kwargs):
        prompts.append(list(kwargs["messages"]))
        available_tools.append([tool["function"]["name"] for tool in kwargs["tools"]])
        turn = turns[len(prompts) - 1]

        async def stream():
            if isinstance(turn, str):
                delta = SimpleNamespace(content=turn, tool_calls=[])
            else:
                name, arguments = turn
                call = SimpleNamespace(index=0, id=f"call_{len(prompts)}",
                                       function=SimpleNamespace(name=name, arguments=arguments))
                delta = SimpleNamespace(content="", tool_calls=[call])
            yield SimpleNamespace(choices=[SimpleNamespace(delta=delta)])

        return stream()

    async def aclose():
        pass

    class FakeToolkit:
        def __init__(self, **_kwargs):
            self.fixed = False

        async def execute_tool(self, name, args):
            calls.append((name, args))
            if name == "canvas_upsert_node":
                self.fixed = args.get("fixed", False)
                return {"ok": True}, [{"op": "update_node"}], None
            if name == "actuator_review_output":
                report = {"ok": True, "status": "accepted", "runId": "fixed"}
                return report, [], {"type": "output_review", "report": report}
            assert name == "actuator_dry_run_workflow"
            status = "completed" if self.fixed else "failed"
            report = {"ok": self.fixed, "status": status, "error": None if self.fixed else "详情页 URL 为空",
                      "runId": "fixed" if self.fixed else "failed", "maxIterationsCap": 2}
            return report, [], {"type": "dry_run_report", "report": report}

        close = staticmethod(aclose)

    fake_client = SimpleNamespace(
        chat=SimpleNamespace(completions=SimpleNamespace(create=create_completion)), close=aclose
    )
    monkeypatch.setattr("geefox_agent.agent.AsyncOpenAI", lambda **_kwargs: fake_client)
    monkeypatch.setattr("geefox_agent.agent.ActuatorToolkit", FakeToolkit)
    agent = GeeFoxRuleAgent(LLMSettings(apiKey="test"))
    max_turns = 5 if outcome == "accepted_at_limit" else 32
    events = [event async for event in agent.stream_session(
        [{"role": "user", "content": "读取两条详情"}], max_turns=max_turns
    )]
    assert any("调用工具修复根因" in str(message["content"]) for message in prompts[3])
    discarded_turns = {event["turnId"] for event in events if event["type"] == "text_discard"}
    text = [
        event["content"]
        for event in events
        if event["type"] == "text_delta" and event.get("turnId") not in discarded_turns
    ]
    if outcome.startswith("accepted"):
        assert [name for name, _ in calls].count("actuator_dry_run_workflow") == 2
        assert events[-1]["type"] == "done" and events[-1]["verified"] is True
        if outcome == "accepted_at_limit":
            assert available_tools[-1] == ["actuator_review_output"]
            assert "runId=fixed" in prompts[-1][-1]["content"]
            assert text == []
        else:
            assert text == ["修复后验证成功。"]
    elif outcome == "failed":
        assert events[-1]["type"] == "error" and "详情页 URL 为空" in events[-1]["content"]
        assert text == []
    else:
        assert any(event["type"] == "dry_run_report" and event["report"]["ok"] for event in events)
        assert events[-1]["type"] == "error" and "数据质量验收未通过" in events[-1]["content"]
        assert available_tools[-2:] == [["actuator_review_output"], ["actuator_review_output"]]
        assert text == []


@pytest.mark.asyncio
async def test_agent_streams_text_deltas_incrementally_during_unverified_turns(monkeypatch):
    turn_index = 0

    async def create_completion(**_kwargs):
        nonlocal turn_index
        current = turn_index
        turn_index += 1

        async def stream():
            if current == 0:
                call = SimpleNamespace(index=0, id="call_0",
                                       function=SimpleNamespace(name="canvas_upsert_node", arguments='{"id":"n1"}'))
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="", tool_calls=[call]))])
            elif current == 1:
                # Unverified turn: text chunks must be emitted incrementally BEFORE the tool call.
                for tok in ["正在", "准备", "发起", "试跑"]:
                    yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content=tok, tool_calls=[]))])
                call = SimpleNamespace(index=0, id="call_1",
                                       function=SimpleNamespace(name="actuator_dry_run_workflow", arguments="{}"))
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="", tool_calls=[call]))])
            elif current == 2:
                # Premature no-tool completion claim while needs_review() is still True -> streamed then discarded.
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="假完成。", tool_calls=[]))])
            elif current == 3:
                call = SimpleNamespace(index=0, id="call_3", function=SimpleNamespace(
                    name="actuator_review_output", arguments='{"runId":"r1","decision":"accept","reason":"ok"}'
                ))
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="", tool_calls=[call]))])
            else:
                for tok in ["全部", "完成。"]:
                    yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content=tok, tool_calls=[]))])

        return stream()

    async def aclose():
        pass

    class FakeToolkit:
        def __init__(self, **_kwargs):
            pass

        async def execute_tool(self, name, _args):
            if name == "canvas_upsert_node":
                return {"ok": True}, [{"op": "add_node"}], None
            if name == "actuator_dry_run_workflow":
                report = {"ok": True, "status": "completed", "runId": "r1", "maxIterationsCap": 2}
                return report, [], {"type": "dry_run_report", "report": report}
            report = {"ok": True, "status": "accepted", "runId": "r1"}
            return report, [], {"type": "output_review", "report": report}

        close = staticmethod(aclose)

    fake_client = SimpleNamespace(
        chat=SimpleNamespace(completions=SimpleNamespace(create=create_completion)), close=aclose
    )
    monkeypatch.setattr("geefox_agent.agent.AsyncOpenAI", lambda **_kwargs: fake_client)
    monkeypatch.setattr("geefox_agent.agent.ActuatorToolkit", FakeToolkit)
    agent = GeeFoxRuleAgent(LLMSettings(apiKey="test"))
    events = [event async for event in agent.stream_session([{"role": "user", "content": "测试流式输出"}])]

    dry_run_call_idx = next(
        i for i, ev in enumerate(events) if ev["type"] == "tool_call" and ev["toolName"] == "actuator_dry_run_workflow"
    )
    pre_dry_run_deltas = [ev["content"] for ev in events[:dry_run_call_idx] if ev["type"] == "text_delta"]
    assert pre_dry_run_deltas == ["正在", "准备", "发起", "试跑"]

    discarded_turns = {ev["turnId"] for ev in events if ev["type"] == "text_discard"}
    assert len(discarded_turns) == 1
    committed_text = "".join(
        ev["content"] for ev in events if ev["type"] == "text_delta" and ev.get("turnId") not in discarded_turns
    )
    assert "假完成。" not in committed_text
    assert committed_text == "正在准备发起试跑全部完成。"


@pytest.mark.asyncio
async def test_replay_failed_step_from_tab_and_loop_checkpoint(target_base_url: str, tmp_path: Path):
    workflow = GFlowWorkflow.model_validate({
        "nodes": [
            {"id": "start", "slug": "start", "type": "flow.start", "label": "Start"},
            {"id": "posts", "slug": "posts", "type": "control.loop", "label": "Posts", "config": {
                "items": [{"link": f"{target_base_url}/detail/sample", "expected": "Article sample"}],
            }},
            {"id": "detail_tab", "slug": "detail_tab", "type": "page.tab_scope", "label": "Detail",
             "parentId": "posts", "config": {"url": "{{ $loop.item.link }}"}},
            {"id": "headline", "slug": "headline", "type": "wait.assert", "label": "Headline",
             "parentId": "detail_tab", "policy": {"timeoutMs": 150}, "config": {
                 "assertion": "text", "locator": {"selector": ".wrong"}, "expectedText": "{{ posts.item.expected }}",
             }},
        ],
        "edges": [{"id": "first", "source": "start", "target": "posts"}],
    })
    session = BrowserSession(artifact_dir=tmp_path)
    runner = ActuatorRunner(artifact_dir=tmp_path, capture_step_inputs=True)
    try:
        tab = workflow.nodes[-2]
        tab.config["url"] = "{{ $loop.item.missing }}"
        tab.config["autoClose"] = False
        opening_failure = await runner.run(workflow, session=session)
        opening_trace = next(step for step in opening_failure.traces if step.nodeId == tab.id)
        assert opening_trace.checkpointId and opening_trace.inputPreview["resolvedInputs"]["url"] is None
        tab.config["url"] = "{{ $loop.item.link }}"
        opened, recovery = await runner.replay_single_step(
            workflow, tab.id, session, runner.checkpoints[opening_trace.checkpointId]
        )
        assert opened.status == "success" and recovery == "live"
        assert opened.output == {"tabUrl": f"{target_base_url}/detail/sample", "tabTitle": "Detail sample"}
        assert len(session.context.pages) == 1
        tab.config["autoClose"] = True
        failed = await runner.run(workflow, session=session)
        trace = next(step for step in failed.traces if step.nodeId == "headline")
        assert failed.status == "failed" and trace.checkpointId
        assert not next(step for step in failed.traces if step.nodeId == tab.id).checkpointId
        assert trace.inputPreview["resolvedInputs"]["expectedText"] == "Article sample"
        checkpoint = runner.checkpoints[trace.checkpointId]
        assert checkpoint.page.is_closed()
        assert session.current_page.url == "about:blank"
        workflow.nodes[-1].config["locator"] = {"selector": "h1.detail-title"}
        workflow.nodes[-1].policy.timeoutMs = 3000
        replay, recovery = await runner.replay_single_step(workflow, "headline", session, checkpoint)
        assert recovery == "reopened"
        assert replay.status == "success" and replay.output["matched"]
        assert replay.iteration == 0
        assert replay.inputPreview["resolvedInputs"]["expectedText"] == "Article sample"
        assert session.current_page.url == "about:blank"
    finally:
        await session.close()


@pytest.mark.asyncio
async def test_long_text_preview_reports_full_extraction_length(target_base_url: str, tmp_path: Path):
    text = LONG_ARTICLE_BODY
    builder = CanvasGraphBuilder()
    builder.upsert_node("open", "page.navigate", connect_from_id="start", config={"url": f"{target_base_url}/detail/long"})
    builder.upsert_node("article", "extract.structured", connect_from_id="open", config={
        "mode": "single", "fields": [{"name": "body", "selector": ".article-body", "source": "innerText"}],
    })
    builder.upsert_node("emit", "output.emit", connect_from_id="article", config={
        "source": {"$kind": "ref", "path": "article"}, "datasetName": "articles",
    })
    toolkit = ActuatorToolkit(graph_builder=builder, actuator_url="http://127.0.0.1:1")
    toolkit._local_session = BrowserSession(artifact_dir=tmp_path)
    try:
        report, _, event = await toolkit.execute_tool("actuator_dry_run_workflow", {})
        assert report["ok"], report["error"]
        assert event["run"]["datasets"]["articles"] == [{"body": text}]
        dataset = report["datasets"]["articles"]
        assert dataset["sampleRows"] == [{"body": text[:600] + "…"}]
        assert dataset["textPreviews"] == [{"path": [0, "body"], "originalLength": len(text), "previewLength": 600}]
        assert report["outputSamples"][0]["textPreviews"] == dataset["textPreviews"]

        step, _, _ = await toolkit.execute_tool("actuator_inspect_step", {"nodeId": "article"})
        assert step["textPreviews"] == [{"path": ["body"], "originalLength": len(text), "previewLength": 600}]
        review, _, _ = await toolkit.execute_tool("actuator_review_output", {
            "runId": report["runId"], "decision": "accept", "reason": "Full-length article in the delivered dataset",
            "checks": [{"source": "dataset", "name": "articles", "minRecords": 1, "minTextLengths": {"body": len(text)}}],
        })
        assert review["ok"], review
    finally:
        await toolkit.close()


def test_quality_check_rejects_present_but_invalid_records():
    review = OutputReview.model_validate({
        "runId": "sample", "decision": "accept", "reason": "Review both article records",
        "checks": [{"source": "dataset", "name": "articles", "minRecords": 2,
                    "requiredFields": ["title", "body"], "uniqueBy": "url", "urlFields": ["url"],
                    "minTextLengths": {"body": 12}}],
    })
    run = {"datasets": {"articles": [
        {"title": "Alpha", "url": "/article/a", "body": " "},
        {"title": "Beta", "url": "/article/a", "body": "short"},
    ]}}
    failed = review_output(review, run, expects_data=True)
    assert not failed["ok"] and len(failed["issues"]) == 4
    run["datasets"]["articles"] = [
        {"title": title, "url": f"https://example.test/article/{title}", "body": "This is the body."}
        for title in ("Alpha", "Beta")
    ]
    assert review_output(review, run, expects_data=True)["ok"]


@pytest.mark.asyncio
async def test_offline_agent_trial_keeps_preview_without_exporting(tmp_path: Path):
    export = tmp_path / "offline.json"
    builder = CanvasGraphBuilder({
        "nodes": [{"id": "emit", "slug": "emit", "label": "Output", "type": "output.emit", "config": {
            "source": [{"title": "sample"}], "datasetName": "posts", "outputTargets": ["local_file"],
            "exportFormat": "json", "exportPath": str(export),
        }}],
    })
    toolkit = ActuatorToolkit(builder)
    toolkit._local_session = BrowserSession(session_id=toolkit.session_id, artifact_dir=tmp_path)
    try:
        report, _, event = await toolkit.execute_tool("actuator_dry_run_workflow", {})
        assert report["ok"], report["error"]
        assert event["run"]["datasets"]["posts"] == [{"title": "sample"}]
        assert event["run"]["traces"][-1]["output"]["deliverySkipped"]
        assert not list(tmp_path.rglob("*.json"))
    finally:
        await toolkit.close()


@pytest.mark.asyncio
async def test_manual_sample_caps_dataset_and_suppresses_output_effects(tmp_path: Path):
    export = tmp_path / "sample.json"
    workflow = {"nodes": [
        {"id": "start", "slug": "start", "label": "Start", "type": "flow.start"},
        {"id": "emit", "slug": "emit", "label": "Emit", "type": "output.emit", "config": {
            "source": [{"title": f"Article {index}"} for index in range(4)], "datasetName": "posts",
            "exportFormat": "json", "exportPath": str(export), "webhookUrl": "http://127.0.0.1:1/webhook",
        }},
    ], "edges": [{"id": "e1", "source": "start", "target": "emit"}]}
    app = create_actuator_app(str(tmp_path))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://actuator.test") as client:
        response = await client.post("/runs", json={"workflow": workflow, "sampleLimit": 2, "captureStepFrames": False})
    response.raise_for_status()
    result = response.json()
    assert result["status"] == "completed"
    assert result["datasets"]["posts"] == [{"title": "Article 0"}, {"title": "Article 1"}]
    assert result["traces"][-1]["output"]["datasetStart"] == 0
    assert not list(tmp_path.glob(f"*{export.name}"))


@pytest.mark.asyncio
async def test_stop_returns_partial_receipt_without_waiting_for_current_step(tmp_path: Path):
    workflow = {"nodes": [
        {"id": "start", "slug": "start", "label": "Start", "type": "flow.start"},
        {"id": "wait", "slug": "wait", "label": "Wait", "type": "wait.until", "config": {
            "waitMode": "delay", "delayMs": 60000, "jitterMs": 0,
        }},
    ], "edges": [{"id": "e1", "source": "start", "target": "wait"}]}
    app = create_actuator_app(str(tmp_path))
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://actuator.test") as client:
            request = asyncio.create_task(client.post("/runs", json={
                "workflow": workflow, "sessionId": "stop-test", "requestId": "stop-test", "captureStepFrames": False,
            }))
            try:
                async with asyncio.timeout(15):
                    while "stop-test" not in app.state.hub.runners:
                        await asyncio.sleep(0.02)
                    assert (await client.post("/runs/stop-test/stop")).json() == {"stopping": True}
                    response = await request
                assert response.json()["status"] == "stopped"
                assert (await client.post("/runs/stop-test/stop")).json() == {"stopping": False}
            finally:
                if not request.done():
                    request.cancel()
                    await asyncio.gather(request, return_exceptions=True)


@pytest.mark.asyncio
async def test_agent_catalog_availability_guard_and_interactive_tools(tmp_path: Path):
    from geefox_actuator.node_manager import NodeManagerStore
    from geefox_actuator.protocol import load_node_specs
    from geefox_agent.agent import build_agent_system_prompt

    nm = NodeManagerStore(tmp_path / "nm")
    nm.save_profile(
        "builtin.cache",
        "prof_local",
        name="本地缓存",
        is_default=True,
        enable_after_save=True,
        values={"driver": "sqlite_local", "dbName": "agent_cache.db"},
    )
    catalog = nm.enrich_catalog(load_node_specs())
    prompt = build_agent_system_prompt({"nodes": [], "edges": []}, catalog=catalog)
    cache_line = next(line for line in prompt.splitlines() if line.startswith("- `io.cache`"))
    llm_line = next(line for line in prompt.splitlines() if line.startswith("- `ai.llm`"))
    assert "[AVAILABLE | Profiles: 本地缓存(默认)]" in cache_line
    assert "[UNAVAILABLE | status=needs_config | packageId=builtin.ai_doc" in llm_line

    toolkit = ActuatorToolkit(
        graph_builder=CanvasGraphBuilder(installed_specs=catalog["nodes"]),
        actuator_url="http://127.0.0.1:1",
        catalog=catalog,
    )
    try:
        blocked, patches, _ = await toolkit.execute_tool(
            "canvas_upsert_node",
            {"id": "llm1", "label": "LLM", "type": "ai.llm", "connectFromId": "start", "config": {"prompt": "hi"}},
        )
        assert blocked["ok"] is False
        assert blocked["errorCode"] == "NODE_UNAVAILABLE"
        assert blocked["availability"]["status"] == "needs_config"
        assert patches == []

        setup_res, _, setup_extra = await toolkit.execute_tool(
            "agent_request_node_setup",
            {"summary": "需要先配置大模型节点", "nodes": [{"nodeType": "ai.llm", "reason": "用于结构化提取"}]},
        )
        assert setup_res["ok"] is True
        assert setup_res["awaitingUser"] is True
        assert setup_extra and setup_extra["type"] == "node_setup_required"
        assert setup_extra["payload"]["nodes"][0]["packageId"] == "builtin.ai_doc"

        ask_res, _, ask_extra = await toolkit.execute_tool(
            "agent_ask_user",
            {
                "title": "确认去重缓存方案",
                "questions": [{
                    "id": "cache_choice",
                    "question": "选择去重存储位置？",
                    "options": [
                        {"value": "sqlite", "label": "内置本地 SQLite", "recommended": True},
                        {"value": "redis", "label": "外部 Redis"},
                    ],
                }],
            },
        )
        assert ask_res["ok"] is True
        assert ask_res["awaitingUser"] is True
        assert ask_extra and ask_extra["type"] == "user_question"
        assert ask_extra["payload"]["questions"][0]["options"][0]["recommended"] is True
    finally:
        await toolkit.close()


@pytest.mark.asyncio
async def test_agent_terminates_cleanly_on_awaiting_user_input(monkeypatch):
    turn_index = 0
    tool_calls_seen: list[str] = []

    async def create_completion(**kwargs):
        nonlocal turn_index
        current = turn_index
        turn_index += 1
        if current == 1:
            assert "tools" not in kwargs

        async def stream():
            if current == 0:
                args = json.dumps({
                    "title": "请确认方案",
                    "questions": [{"id": "q1", "question": "使用哪种解析方式？", "options": [{"value": "http", "label": "纯 HTTP"}]}],
                }, ensure_ascii=False)
                call = SimpleNamespace(index=0, id="call_ask", function=SimpleNamespace(name="agent_ask_user", arguments=args))
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="", tool_calls=[call]))])
            else:
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="请在卡片中选择后提交。", tool_calls=[]))])

        return stream()

    async def aclose():
        pass

    class FakeToolkit:
        def __init__(self, **_kwargs):
            pass

        async def execute_tool(self, name, _args):
            tool_calls_seen.append(name)
            return (
                {"ok": True, "awaitingUser": True},
                [],
                {"type": "user_question", "payload": {"title": "请确认方案", "questions": []}},
            )

        close = staticmethod(aclose)

    fake_client = SimpleNamespace(
        chat=SimpleNamespace(completions=SimpleNamespace(create=create_completion)), close=aclose
    )
    monkeypatch.setattr("geefox_agent.agent.AsyncOpenAI", lambda **_kwargs: fake_client)
    monkeypatch.setattr("geefox_agent.agent.ActuatorToolkit", FakeToolkit)
    agent = GeeFoxRuleAgent(LLMSettings(apiKey="test"))
    events = [event async for event in agent.stream_session([{"role": "user", "content": "抓个需要选择的网站"}])]
    assert tool_calls_seen == ["agent_ask_user"]
    assert any(ev.get("type") == "user_question" for ev in events)
    assert any(ev.get("type") == "done" for ev in events)


@pytest.mark.asyncio
async def test_agent_dry_run_does_not_auto_skip_human_checkpoint(monkeypatch):
    from typing import Any
    from unittest.mock import AsyncMock

    builder = CanvasGraphBuilder()
    builder.ensure_start_node()
    builder.upsert_node(
        node_id="human1",
        node_type="control.human_checkpoint",
        label="Human Check",
        config={"title": "人工验证", "timeoutSeconds": 240},
        connect_from_id="start",
    )

    captured: dict[str, Any] = {}

    class FakeHttpClient:
        def __init__(self, *, timeout: float = 0.0, **_kwargs):
            captured["timeout"] = timeout

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        async def post(self, _url: str, *, json: dict[str, Any]):
            captured["payload"] = json
            return SimpleNamespace(
                status_code=200,
                raise_for_status=lambda: None,
                json=lambda: {
                    "runId": "run_h1",
                    "status": "completed",
                    "durationMs": 50.0,
                    "traces": [],
                    "datasets": {},
                    "state": {},
                },
            )

        async def aclose(self):
            pass

    toolkit = ActuatorToolkit(graph_builder=builder, actuator_url="http://127.0.0.1:8765")
    monkeypatch.setattr(toolkit, "_use_remote_actuator", AsyncMock(return_value=True))
    monkeypatch.setattr("geefox_agent.toolkit.httpx.AsyncClient", FakeHttpClient)

    try:
        report, _, _ = await toolkit.execute_tool("actuator_dry_run_workflow", {})
        assert report["ok"] is True
        assert captured["payload"]["autoSkipHumanCheckpoints"] is False
        assert captured["timeout"] >= 300.0
    finally:
        await toolkit.close()


@pytest.mark.asyncio
async def test_agent_scheduling_direct_create_guard_and_post_verified_proposal(monkeypatch):
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from threading import Thread

    created_payloads: list[dict] = []

    class DesktopScheduleMockHandler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return

        def do_GET(self):
            if self.path == "/desktop/health":
                body = json.dumps({"status": "ok", "service": "dscrawler-desktop"}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/protocol/node-specs":
                body = json.dumps({"nodes": [], "packages": []}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or "0")
            req_data = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
            if self.path == "/desktop/schedules/preview":
                resp = {
                    "ok": True,
                    "mode": req_data.get("mode", "cron"),
                    "config": req_data.get("config") or {},
                    "summary": "每天 09:00",
                    "nextRuns": ["2026-12-01T01:00:00Z", "2026-12-02T01:00:00Z"],
                }
                body = json.dumps(resp, ensure_ascii=False).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/desktop/schedules":
                created_payloads.append(req_data)
                resp = {
                    "id": "sch_mock_01",
                    "name": req_data.get("name") or "每日定时抓数",
                    "ruleId": req_data["ruleId"],
                    "ruleName": (req_data.get("workflow") or {}).get("name") or "测试流程",
                    "mode": req_data["mode"],
                    "config": req_data["config"],
                    "summary": "每天 09:00",
                    "overlapPolicy": req_data.get("overlapPolicy", "skip"),
                    "nextRunAt": "2026-12-01T01:00:00Z",
                    "previewRuns": ["2026-12-01T01:00:00Z", "2026-12-02T01:00:00Z"],
                }
                body = json.dumps(resp, ensure_ascii=False).encode("utf-8")
                self.send_response(201)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

    srv = ThreadingHTTPServer(("127.0.0.1", 0), DesktopScheduleMockHandler)
    Thread(target=srv.serve_forever, daemon=True).start()
    desktop_url = f"http://127.0.0.1:{srv.server_port}"

    async def aclose():
        pass

    class ScriptedToolkit(ActuatorToolkit):
        async def execute_tool(self, name, args):
            if name == "canvas_upsert_node":
                return {"ok": True}, [{"op": "add_node"}], None
            if name == "actuator_dry_run_workflow":
                report = {"ok": True, "status": "completed", "runId": "r_sched", "maxIterationsCap": 2}
                return report, [], {"type": "dry_run_report", "report": report}
            if name == "actuator_review_output":
                report = {"ok": True, "status": "accepted", "runId": "r_sched"}
                return report, [], {"type": "output_review", "report": report}
            return await super().execute_tool(name, args)

    monkeypatch.setattr("geefox_agent.agent.ActuatorToolkit", ScriptedToolkit)

    try:
        # Case A & C: Unverified workflow blocks agent_create_schedule; once verified, Agent creates schedule directly
        turns_direct = [
            ("canvas_upsert_node", '{"id":"nav1"}'),
            ("agent_create_schedule", '{"mode":"cron","config":{"expression":"0 9 * * *"}}'),
            ("actuator_dry_run_workflow", "{}"),
            ("actuator_review_output", '{"runId":"r_sched","decision":"accept","reason":"验证通过"}'),
            ("agent_create_schedule", '{"name":"每天9点自动跑","mode":"cron","config":{"expression":"0 9 * * *"}}'),
            "已完成编排验证，并直接创建了每日 09:00 计划任务。",
        ]
        turn_idx = 0
        seen_tools_in_prompt: list[str] = []

        async def create_direct(**kwargs):
            nonlocal turn_idx
            if turn_idx == 0:
                seen_tools_in_prompt.extend(t["function"]["name"] for t in kwargs["tools"])
            item = turns_direct[turn_idx]
            turn_idx += 1

            async def stream():
                if isinstance(item, str):
                    delta = SimpleNamespace(content=item, tool_calls=[])
                else:
                    fn, arg_str = item
                    call = SimpleNamespace(index=0, id=f"c_{turn_idx}", function=SimpleNamespace(name=fn, arguments=arg_str))
                    delta = SimpleNamespace(content="", tool_calls=[call])
                yield SimpleNamespace(choices=[SimpleNamespace(delta=delta)])

            return stream()

        client_direct = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_direct)), close=aclose)
        monkeypatch.setattr("geefox_agent.agent.AsyncOpenAI", lambda **_kwargs: client_direct)
        agent = GeeFoxRuleAgent(LLMSettings(apiKey="test", actuatorUrl=desktop_url))
        events_direct = [
            ev async for ev in agent.stream_session(
                [{"role": "user", "content": "帮我抓数据，每天早上9点运行"}],
                current_workflow={"id": "wf_agent_sched", "name": "Agent 定时流程", "nodes": []},
            )
        ]

        assert "agent_create_schedule" in seen_tools_in_prompt
        assert "agent_propose_schedule" in seen_tools_in_prompt
        premature_res = next(
            ev["toolResult"]
            for ev in events_direct
            if ev.get("type") == "tool_result" and ev.get("toolName") == "agent_create_schedule"
        )
        assert premature_res["ok"] is False and "验收" in premature_res["error"]

        assert len(created_payloads) == 1
        assert created_payloads[0]["ruleId"] == "wf_agent_sched"
        assert created_payloads[0]["overlapPolicy"] == "skip"
        assert created_payloads[0]["createdBy"] == "agent"
        sched_events = [ev for ev in events_direct if ev.get("type") == "schedule_action"]
        assert len(sched_events) == 1
        assert sched_events[0]["payload"]["action"] == "created"
        assert sched_events[0]["payload"]["summary"] == "每天 09:00"
        assert events_direct[-1]["type"] == "done" and events_direct[-1]["verified"] is True

        # Case B: User did NOT specify a schedule -> safety net emits confirmable proposal card after verification
        turns_propose = [
            ("canvas_upsert_node", '{"id":"nav1"}'),
            ("actuator_dry_run_workflow", "{}"),
            ("actuator_review_output", '{"runId":"r_sched","decision":"accept","reason":"验证通过"}'),
            "流程试跑和数据验收均已通过！",
        ]
        turn_b = 0

        async def create_propose(**_kwargs):
            nonlocal turn_b
            item = turns_propose[turn_b]
            turn_b += 1

            async def stream():
                if isinstance(item, str):
                    delta = SimpleNamespace(content=item, tool_calls=[])
                else:
                    fn, arg_str = item
                    call = SimpleNamespace(index=0, id=f"cb_{turn_b}", function=SimpleNamespace(name=fn, arguments=arg_str))
                    delta = SimpleNamespace(content="", tool_calls=[call])
                yield SimpleNamespace(choices=[SimpleNamespace(delta=delta)])

            return stream()

        client_propose = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_propose)), close=aclose)
        monkeypatch.setattr("geefox_agent.agent.AsyncOpenAI", lambda **_kwargs: client_propose)
        events_propose = [
            ev async for ev in agent.stream_session(
                [{"role": "user", "content": "帮我抓取页面标题"}],
                current_workflow={"id": "wf_agent_propose", "name": "Agent 建议定时流程", "nodes": []},
            )
        ]
        prop_events = [ev for ev in events_propose if ev.get("type") == "schedule_action"]
        assert len(prop_events) == 1
        assert prop_events[0]["payload"]["action"] == "proposed"
        assert len(prop_events[0]["payload"]["presets"]) == 3
        assert prop_events[0]["payload"]["presets"][0]["nextRuns"] == ["2026-12-01T01:00:00Z", "2026-12-02T01:00:00Z"]
        assert events_propose[-1]["type"] == "done" and events_propose[-1]["verified"] is True
    finally:
        srv.shutdown()
        srv.server_close()
