"""Comprehensive tests for GeeFox Agent P0 & P1 intelligence upgrades."""

from __future__ import annotations

import asyncio
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs, urlparse

import httpx
import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
for p in (REPO_ROOT / "geefox-agent" / "src", REPO_ROOT / "geefox-actuator" / "src"):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

from geefox_actuator.browser.locator import test_and_highlight_locator as run_locator_highlight
from geefox_actuator.browser.session import BrowserSession
from geefox_actuator.engine.compiler import compile_workflow
from geefox_actuator.engine.kernel import ActuatorRunner
from geefox_actuator.protocol import load_node_specs, load_workflow_templates
from geefox_actuator.server.app import create_actuator_app
from geefox_agent.agent import (
    GeeFoxRuleAgent,
    _prepare_outbound_messages,
    build_agent_system_prompt,
)
from geefox_agent.config import LLMSettings
from geefox_agent.graph_builder import BatchUpsertError, CanvasGraphBuilder
from geefox_agent.recipes import RECIPES, get_recipe, suggest_recipes_for_recon
from geefox_agent.toolkit import ActuatorToolkit


class _IntelligenceMockHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        return

    def _send(self, code: int, content_type: str, body: bytes) -> None:
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)

        if parsed.path == "/main":
            html = """<!doctype html><html><head><title>Catalog Page</title></head>
            <body>
              <form id="search-form" onsubmit="event.preventDefault(); document.getElementById('search-out').textContent='query=' + document.getElementById('q').value;">
                <input id="q" name="q" placeholder="搜索商品">
              </form>
              <div id="search-out"></div>

              <div class="cards">
                <article class="card" data-sku="sku-101" data-price="99.5">
                  <img class="thumb" src="/img/a.jpg" alt="Item A">
                  <h2><a href="/detail/101" title="Product Alpha">Product Alpha</a></h2>
                </article>
                <article class="card" data-sku="sku-102" data-price="199">
                  <img class="thumb" data-src="/img/b.jpg" alt="Item B">
                  <h2><a href="/detail/102" title="Product Beta">Product Beta</a></h2>
                </article>
              </div>

              <a href="/popup-detail" target="_blank">打开详情页</a>

              <div id="shadow-host"></div>
              <iframe id="embed-frame" src="/frame"></iframe>

              <script>
                const host = document.getElementById('shadow-host');
                const root = host.attachShadow({ mode: 'open' });
                root.innerHTML = '<div class="shadow-card" data-shadow="yes"><span class="shadow-title">Shadow Item</span></div>';

                console.error('simulated-console-boom');

                fetch('/api/products?category=books&page=1', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ keyword: 'python', password: 'secret-value-123', token: 'tok_abc' })
                });
              </script>
            </body></html>""".encode("utf-8")
            self._send(200, "text/html; charset=utf-8", html)
            return

        if parsed.path == "/frame":
            html = b"""<!doctype html><html><body>
              <div id="inner-box" data-frame="ok"><span class="inner-label">Inside Frame</span></div>
            </body></html>"""
            self._send(200, "text/html; charset=utf-8", html)
            return

        if parsed.path == "/popup-detail":
            html = b"""<!doctype html><html><head><title>Popup Detail</title></head>
            <body><h1 id="popup-h1">Opened In New Tab</h1></body></html>"""
            self._send(200, "text/html; charset=utf-8", html)
            return

        if parsed.path == "/login":
            html = """<!doctype html><html><head><title>请先登录</title></head>
            <body>
              <form>
                <input type="text" name="username" />
                <input type="password" name="password" />
              </form>
            </body></html>""".encode("utf-8")
            self._send(200, "text/html; charset=utf-8", html)
            return

        if parsed.path == "/challenge":
            html = b"""<!doctype html><html><head><title>Just a moment...</title></head>
            <body><div id="cf-challenge-running">Checking your browser before accessing...</div></body></html>"""
            self._send(403, "text/html; charset=utf-8", html)
            return

        if parsed.path == "/skeleton":
            html = b"""<!doctype html><html><head><title>Loading</title></head>
            <body><div id="app">Loading...</div></body></html>"""
            self._send(200, "text/html; charset=utf-8", html)
            return

        if parsed.path.startswith("/img/"):
            # Minimal 1x1 JPEG bytes
            self._send(200, "image/jpeg", b"\xff\xd8\xff\xd9")
            return

        if parsed.path == "/api/products":
            page = qs.get("page", ["1"])[0]
            payload = {
                "code": 0,
                "message": "ok",
                "data": {
                    "page": int(page),
                    "items": [
                        {"id": 101, "title": "Product Alpha", "price": 99.5, "tags": ["py", "ai"]},
                        {"id": 102, "title": "Product Beta", "price": 199.0, "tags": ["web"]},
                    ],
                },
            }
            self._send(200, "application/json; charset=utf-8", json.dumps(payload).encode("utf-8"))
            return

        if parsed.path == "/news":
            html = b"""<!doctype html><html><head><title>News Index</title></head>
            <body>
              <article class="post-card">
                <h2><a href="/detail/a1">Post One</a></h2>
                <time>2026-12-01</time>
                <p class="summary">Summary   One</p>
              </article>
              <article class="post-card">
                <h2><a href="/detail/missing-404">Broken Post</a></h2>
                <time>2026-12-02</time>
                <p class="summary">Will 404</p>
              </article>
              <article class="post-card">
                <h2><a href="/detail/a3">Post Three</a></h2>
                <time>2026-12-03</time>
                <p class="summary">Summary Three</p>
              </article>
            </body></html>"""
            self._send(200, "text/html; charset=utf-8", html)
            return

        if parsed.path in ("/detail/a1", "/detail/a3"):
            slug = parsed.path.rsplit("/", 1)[-1]
            html = f"""<!doctype html><html><head><title>Detail {slug}</title></head>
            <body>
              <h1>Full Title {slug}</h1>
              <span class="author">Author {slug}</span>
              <time>2026-12-04</time>
              <div class="tags"><a>ai</a><a>crawler</a></div>
              <article class="article-content">Long   body content for {slug}.</article>
            </body></html>""".encode("utf-8")
            self._send(200, "text/html; charset=utf-8", html)
            return

        if parsed.path == "/api/items":
            page = int(qs.get("page", ["1"])[0])
            if page == 1:
                items = [{"id": 1, "name": "One"}, {"id": 2, "name": "Two"}]
            elif page == 2:
                items = [{"id": 2, "name": "Two"}, {"id": 3, "name": "Three"}]
            else:
                items = []
            payload = {"code": 0, "data": {"page": page, "items": items}}
            self._send(200, "application/json; charset=utf-8", json.dumps(payload).encode("utf-8"))
            return

        if parsed.path == "/table":
            page = int(qs.get("page", ["1"])[0])
            next_link = '<a class="next" href="/table?page=2">下一页</a>' if page == 1 else ""
            row_val = f"Row {page}"
            score_val = page * 100
            html = f"""<!doctype html><html><head><title>Table Page {page}</title></head>
            <body>
              <table id="gov-table">
                <thead><tr><th>Name</th><th>Score</th></tr></thead>
                <tbody><tr><td>{row_val}</td><td>{score_val}</td></tr></tbody>
              </table>
              {next_link}
            </body></html>""".encode("utf-8")
            self._send(200, "text/html; charset=utf-8", html)
            return

        self._send(404, "text/plain", b"not found")

    def do_POST(self) -> None:  # noqa: N802
        length = int(self.headers.get("Content-Length") or "0")
        _ = self.rfile.read(length)
        self.do_GET()


@pytest.fixture(scope="module")
def mock_site_url():
    srv = ThreadingHTTPServer(("127.0.0.1", 0), _IntelligenceMockHandler)
    port = srv.server_address[1]
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    yield f"http://127.0.0.1:{port}"
    srv.shutdown()
    srv.server_close()


@pytest.mark.asyncio
async def test_playwright_perception_dom_api_diagnostics_interact_and_routes(mock_site_url: str, tmp_path: Path):
    app = create_actuator_app(str(tmp_path))
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://actuator.test",
    ) as client:
        sid = "p0-perception"
        # 1. Recon captures DOM, enriched JSON API list paths, console errors, diagnostics
        recon_resp = await client.post(
            f"/sessions/{sid}/recon",
            json={"url": f"{mock_site_url}/main", "settleMs": 500},
        )
        recon_resp.raise_for_status()
        recon = recon_resp.json()
        assert recon["diagnostics"]["httpStatus"] == 200
        assert recon["diagnostics"]["consoleErrorCount"] >= 1
        assert any("simulated-console-boom" in msg for msg in recon["diagnostics"]["consoleErrors"])

        api_entries = recon["capturedJsonApis"]
        prod_api = next((a for a in api_entries if "/api/products" in a["url"]), None)
        assert prod_api is not None
        assert prod_api["hasPostData"] is True
        assert prod_api["detectedListPaths"][0]["path"] == "data.items"
        assert "title" in prod_api["detectedListPaths"][0]["itemKeys"]

        # 2. inspect-dom route handles card data-*, open Shadow DOM, and iframe via frameChain
        dom_cards = (
            await client.post(f"/sessions/{sid}/inspect-dom", json={"selector": ".cards", "maxDepth": 4})
        ).json()
        assert dom_cards["ok"] is True
        first_card = dom_cards["tree"]["children"][0]
        assert first_card["attrs"]["data-sku"] == "sku-101"
        assert first_card["attrs"]["data-price"] == "99.5"

        dom_shadow = (
            await client.post(f"/sessions/{sid}/inspect-dom", json={"selector": "#shadow-host", "maxDepth": 3})
        ).json()
        assert dom_shadow["ok"] is True
        assert dom_shadow["tree"]["shadowRoot"] is True
        assert dom_shadow["tree"]["children"][0]["attrs"]["data-shadow"] == "yes"

        dom_iframe = (
            await client.post(
                f"/sessions/{sid}/inspect-dom",
                json={"selector": "#inner-box", "frameChain": ["#embed-frame"]},
            )
        ).json()
        assert dom_iframe["ok"] is True
        assert dom_iframe["tree"]["attrs"]["data-frame"] == "ok"

        # 3. inspect-api route returns queryParams, redacted postDataPreview, schema, detectedListPaths & sampleBody
        api_detail = (
            await client.post(
                f"/sessions/{sid}/inspect-api",
                json={"urlPattern": "*products*", "includeSample": True, "limit": 3},
            )
        ).json()
        assert api_detail["ok"] is True and api_detail["matchedCount"] >= 1
        inspected = api_detail["apis"][0]
        assert inspected["queryParams"] == {"category": "books", "page": "1"}
        assert "[redacted]" in inspected["postDataPreview"]
        assert "secret-value-123" not in inspected["postDataPreview"]
        assert "tok_abc" not in inspected["postDataPreview"]
        assert inspected["detectedListPaths"][0]["path"] == "data.items"
        assert inspected["sampleBody"]["data"]["items"][0]["title"] == "Product Alpha"

        # 4. test_and_highlight_locator returns src, dataAttrs, and clean htmlPreview without data-geefox-hl
        session = app.state.hub.sessions[sid]
        loc_res = (
            await run_locator_highlight(
                session.current_page,
                {"strategy": "css", "selector": "article.card", "nth": "all"},
                capture_screenshot=False,
            )
        ).model_dump()
        assert loc_res["matchedCount"] == 2
        assert loc_res["samples"][0]["dataAttrs"]["data-sku"] == "sku-101"
        assert "/img/a.jpg" in loc_res["samples"][0]["src"]
        assert loc_res["samples"][1]["src"] == "/img/b.jpg"
        assert "data-geefox-hl" not in loc_res["samples"][0]["htmlPreview"]

        # 5. interact route: fill + pressEnter, missing selector error, click text popup new tab & goBack
        fill_res = (
            await client.post(
                f"/sessions/{sid}/interact",
                json={"actionType": "fill", "selector": "#q", "text": "laptop", "pressEnter": True, "waitMs": 200},
            )
        ).json()
        assert fill_res["ok"] is True
        assert await session.current_page.locator("#search-out").inner_text() == "query=laptop"

        miss_res = (
            await client.post(
                f"/sessions/{sid}/interact",
                json={"actionType": "click", "selector": "#does-not-exist-xyz"},
            )
        ).json()
        # Note: wait briefly with missing selector? Replace with Playwright locator short wait or waitFor timeout?
        # Wait: interact_probe uses 10s click timeout; for faster negative check use waitFor waitMs=300 or let's verify Toolkit test too!
        assert miss_res["ok"] is False
        assert miss_res["error"]

        popup_res = (
            await client.post(
                f"/sessions/{sid}/interact",
                json={"actionType": "click", "strategy": "text", "selector": "打开详情页"},
            )
        ).json()
        assert popup_res["ok"] is True
        assert popup_res["openedNewTab"] is True
        assert popup_res["currentUrl"].endswith("/popup-detail")

        back_res = (
            await client.post(f"/sessions/{sid}/interact", json={"actionType": "goBack"})
        ).json()
        assert back_res["ok"] is True
        assert back_res["closedTab"] is True
        assert back_res["currentUrl"].endswith("/main")

        # 6. Diagnostics detect login wall, 403 challenge, and empty skeleton
        login_recon = (
            await client.post(f"/sessions/{sid}/recon", json={"url": f"{mock_site_url}/login", "settleMs": 0})
        ).json()
        assert login_recon["diagnostics"]["suspectedLoginWall"] is True
        assert login_recon["diagnostics"]["hasPasswordInput"] is True

        challenge_recon = (
            await client.post(f"/sessions/{sid}/recon", json={"url": f"{mock_site_url}/challenge", "settleMs": 0})
        ).json()
        assert challenge_recon["diagnostics"]["httpStatus"] == 403
        assert challenge_recon["diagnostics"]["suspectedBotChallenge"] is True

        skeleton_recon = (
            await client.post(f"/sessions/{sid}/recon", json={"url": f"{mock_site_url}/skeleton", "settleMs": 0})
        ).json()
        assert skeleton_recon["diagnostics"]["emptyOrSkeleton"] is True


@pytest.mark.asyncio
async def test_toolkit_interact_propagates_failure_and_vision_screenshot(mock_site_url: str, tmp_path: Path):
    builder = CanvasGraphBuilder()
    toolkit = ActuatorToolkit(graph_builder=builder, actuator_url="http://127.0.0.1:1")
    toolkit._local_session = BrowserSession(artifact_dir=tmp_path)
    try:
        # Before recon, view_screenshot reports actionable error
        no_shot, _, _ = await toolkit.execute_tool("actuator_view_screenshot", {})
        assert no_shot["ok"] is False

        recon, _, _ = await toolkit.execute_tool(
            "actuator_recon_page",
            {"url": f"{mock_site_url}/main", "settleMs": 300},
        )
        assert "api_tap_list" in recon.get("recommendedRecipes", [])
        assert recon["diagnostics"]["httpStatus"] == 200

        # Failing waitFor must NOT silently pass!
        fail_interact, _, _ = await toolkit.execute_tool(
            "actuator_interact_and_recon",
            {"actionType": "waitFor", "selector": "#never-appears-999", "waitMs": 300},
        )
        assert fail_interact["ok"] is False
        assert fail_interact["error"]

        # Valid vision screenshot produces internal _vision_attachment event
        shot_res, _, vis_extra = await toolkit.execute_tool(
            "actuator_view_screenshot",
            {"reason": "inspect cards", "quality": 60},
        )
        assert shot_res["ok"] is True and shot_res["hasScreenshot"] is True
        assert vis_extra is not None and vis_extra["type"] == "_vision_attachment"
        assert len(vis_extra["imageBase64"]) > 100
    finally:
        await toolkit.close()


@pytest.mark.parametrize("pattern", list(RECIPES.keys()))
def test_all_recipes_upsert_compile_and_pass_scope_checks(pattern: str):
    recipe = get_recipe(pattern)
    assert recipe is not None
    assert recipe.get("realWorldScenarios")
    assert recipe.get("adaptationChecklist")
    builder = CanvasGraphBuilder({"id": f"wf_{pattern}", "name": pattern, "nodes": [], "edges": []})
    summaries, patches = builder.upsert_nodes(recipe["nodes"])
    assert len(summaries) == len(recipe["nodes"])
    assert patches[-1] == {"op": "auto_layout"}
    assert builder.scope_issues() == []
    compiled = compile_workflow(builder.workflow)
    assert compiled.entry_node_id is not None
    assert compiled.warnings == []

    # Verify policy fields declared in recipe survive upsert onto GFlowNode.policy
    expected_policies = {n["id"]: n["policy"] for n in recipe["nodes"] if n.get("policy")}
    nodes_by_id = {n.id: n for n in builder.workflow.nodes}
    for nid, pol in expected_policies.items():
        for k, v in pol.items():
            assert getattr(nodes_by_id[nid].policy, k) == v


def test_suggest_recipes_for_recon_heuristics():
    assert "login_checkpoint" in suggest_recipes_for_recon({"diagnostics": {"suspectedLoginWall": True}})
    api_recs = suggest_recipes_for_recon({
        "capturedJsonApis": [{"url": "/api/x", "method": "GET", "detectedListPaths": [{"path": "data.items", "length": 10}]}],
    })
    assert "api_tap_list" in api_recs
    assert "http_api_pagination" in api_recs
    pag_recs = suggest_recipes_for_recon({
        "dom": {
            "repeatingCollections": [{"containerSelector": "li", "candidateFields": [{"suggestedName": "url"}]}],
            "paginationControls": [{"selector": "a.next"}],
        }
    })
    assert "list_pagination" in pag_recs
    assert "paginated_list_to_detail" in pag_recs
    assert "table_pagination" in suggest_recipes_for_recon({
        "dom": {
            "repeatingCollections": [{"containerSelector": "table > tbody > tr", "cardTag": "tr", "candidateFields": []}],
            "paginationControls": [{"selector": "a.next"}],
        }
    })


@pytest.mark.asyncio
async def test_realistic_recipes_execute_end_to_end(mock_site_url: str, tmp_path: Path):
    # 1. list_to_detail: item #2 returns 404 / missing detail -> try_catch isolates failure & collects items 1 and 3
    detail_recipe = get_recipe("list_to_detail")
    assert detail_recipe is not None
    detail_nodes = {n["id"]: n for n in detail_recipe["nodes"]}
    detail_nodes["open_list"]["config"]["url"] = f"{mock_site_url}/news"
    detail_nodes["detail_tab"]["policy"] = {"timeoutMs": 3000, "retryCount": 0, "jitterDelayMs": None}
    detail_nodes["wait_detail"]["policy"] = {"timeoutMs": 600, "retryCount": 0}

    gb_detail = CanvasGraphBuilder({"id": "wf_e2e_detail", "name": "E2E Detail", "nodes": [], "edges": []})
    gb_detail.upsert_nodes(detail_recipe["nodes"])
    res_detail = await ActuatorRunner(headless=True, artifact_dir=str(tmp_path)).run(gb_detail.snapshot_dict())
    assert res_detail.status == "completed", res_detail.error
    articles = res_detail.datasets["articles"]
    assert len(articles) == 2
    assert [a["title"] for a in articles] == ["Post One", "Post Three"]
    assert articles[0]["tags"] == ["ai", "crawler"]
    assert articles[0]["body"] == "Long body content for a1."
    assert articles[0]["summary"] == "Summary One"

    # 2. http_api_pagination: GET /api/items?page=1..3 -> stops cleanly on empty page 3 via loop_exit
    http_recipe = get_recipe("http_api_pagination")
    assert http_recipe is not None
    http_nodes = {n["id"]: n for n in http_recipe["nodes"]}
    http_nodes["fetch_page"]["config"]["url"] = f"{mock_site_url}/api/items"
    http_nodes["fetch_page"]["policy"] = {"timeoutMs": 5000, "retryCount": 0, "jitterDelayMs": None}

    gb_http = CanvasGraphBuilder({"id": "wf_e2e_http", "name": "E2E HTTP", "nodes": [], "edges": []})
    gb_http.upsert_nodes(http_recipe["nodes"])
    res_http = await ActuatorRunner(headless=True, artifact_dir=str(tmp_path)).run(gb_http.snapshot_dict())
    assert res_http.status == "completed", res_http.error
    assert res_http.datasets["items"] == [
        {"id": 1, "name": "One"},
        {"id": 2, "name": "Two"},
        {"id": 3, "name": "Three"},
    ]
    assert res_http.nodeOutputs["api_loop"]["iterations"] == 2

    # 3. table_pagination: multi-page HTML table with extract.table
    tbl_recipe = get_recipe("table_pagination")
    assert tbl_recipe is not None
    tbl_nodes = {n["id"]: n for n in tbl_recipe["nodes"]}
    tbl_nodes["open_table"]["config"]["url"] = f"{mock_site_url}/table?page=1"
    tbl_nodes["pager_loop"]["config"]["pageWaitMs"] = 200
    tbl_nodes["read_table"]["config"]["locator"] = {"strategy": "css", "selector": "#gov-table", "nth": "first"}

    gb_tbl = CanvasGraphBuilder({"id": "wf_e2e_table", "name": "E2E Table", "nodes": [], "edges": []})
    gb_tbl.upsert_nodes(tbl_recipe["nodes"])
    res_tbl = await ActuatorRunner(headless=True, artifact_dir=str(tmp_path)).run(gb_tbl.snapshot_dict())
    assert res_tbl.status == "completed", res_tbl.error
    assert res_tbl.datasets["table_rows"] == [
        {"Name": "Row 1", "Score": "100"},
        {"Name": "Row 2", "Score": "200"},
    ]


def test_batch_upsert_atomicity_and_topology_summary():
    specs = load_node_specs()
    nodes = []
    for raw in specs.get("nodes", []):
        item = dict(raw)
        if item.get("type") == "ai.llm":
            item["availability"] = {"usable": False, "status": "needs_config", "reason": "未配置 API Key"}
        nodes.append(item)

    builder = CanvasGraphBuilder({"id": "wf_batch", "name": "Batch", "nodes": [], "edges": []}, installed_specs=nodes)
    toolkit = ActuatorToolkit(graph_builder=builder, actuator_url="http://127.0.0.1:1")

    async def _run():
        try:
            # Batch with unavailable node rolls back cleanly
            res_unavail, patches_unavail, _ = await toolkit.execute_tool(
                "canvas_upsert_nodes",
                {
                    "nodes": [
                        {"id": "start", "type": "flow.start", "label": "入口", "config": {}},
                        {"id": "llm", "type": "ai.llm", "label": "模型", "connectFromId": "start", "config": {}},
                    ]
                },
            )
            assert res_unavail["ok"] is False
            assert res_unavail["errorCode"] == "NODE_UNAVAILABLE"
            assert res_unavail["failedIndex"] == 1
            assert patches_unavail == []
            assert builder.workflow.nodes == []

            # Batch with cross-scope error rolls back cleanly
            res_scope, patches_scope, _ = await toolkit.execute_tool(
                "canvas_upsert_nodes",
                {
                    "nodes": [
                        {"id": "start", "type": "flow.start", "label": "入口", "config": {}},
                        {"id": "loop1", "type": "control.loop", "label": "循环", "connectFromId": "start", "config": {}},
                        {"id": "inner", "type": "extract.scalar", "label": "内部", "parentId": "loop1", "config": {}},
                        # Illegal cross-scope connectFromId="inner" at root level
                        {"id": "emit", "type": "output.emit", "label": "输出", "parentId": "", "connectFromId": "inner", "config": {}},
                    ]
                },
            )
            assert res_scope["ok"] is False
            assert res_scope["failedIndex"] == 3
            assert patches_scope == []
            assert builder.workflow.nodes == []

            # Valid batch + canvas_get_workflow + batch canvas_describe_node
            recipe = get_recipe("http_doc_pipeline")
            assert recipe is not None
            res_ok, patches_ok, _ = await toolkit.execute_tool("canvas_upsert_nodes", {"nodes": recipe["nodes"]})
            assert res_ok["ok"] is True and res_ok["count"] == 4
            assert patches_ok[-1] == {"op": "auto_layout"}

            wf_res, _, _ = await toolkit.execute_tool("canvas_get_workflow", {})
            assert wf_res["ok"] is True
            assert wf_res["workflow"]["nodeCount"] == 4
            assert wf_res["workflow"]["scopeIssues"] == []

            desc_res, _, _ = await toolkit.execute_tool(
                "canvas_describe_node",
                {"types": ["doc.parse", "nonexistent.node"]},
            )
            assert desc_res["ok"] is True
            assert "doc.parse" in desc_res["specs"]
            assert desc_res["missing"] == ["nonexistent.node"]
        finally:
            await toolkit.close()

    asyncio.run(_run())


def test_system_prompt_is_slimmed_and_outbound_compaction():
    prompt = build_agent_system_prompt(
        {"id": "wf1", "name": "test", "nodes": [], "edges": []},
        workspace_enabled=True,
        schedules_enabled=True,
    )
    assert len(prompt) < 14500
    assert "canvas_get_recipe" in prompt
    assert "canvas_upsert_nodes" in prompt
    assert "actuator_inspect_dom" in prompt

    # Check _prepare_outbound_messages tool compaction & stale vision expiry
    big_recon = json.dumps({
        "ok": True,
        "dom": {
            "url": "https://example.com",
            "title": "Demo",
            "repeatingCollections": [
                {"containerSelector": ".item", "itemCount": 20, "candidateFields": [{"suggestedName": "title"}], "sampleRows": ["x" * 2000]}
            ],
        },
        "capturedJsonApis": [{"url": "https://example.com/api", "method": "GET", "detectedListPaths": [{"path": "items", "length": 20}]}],
        "diagnostics": {"warnings": ["页面可能触发登录墙"]},
    }, ensure_ascii=False)
    assert len(big_recon) > 1200

    conv = [{"role": "system", "content": "sys"}]
    for i in range(8):
        conv.append({"role": "tool", "tool_call_id": f"tc_{i}", "content": big_recon})
    conv.append({
        "role": "user",
        "content": [{"type": "text", "text": "pic"}, {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,AAA"}}],
        "_geefox_vision_turn": 1,
    })

    # Turn 2 keeps recent vision (diff=1 <= 2), compacts oldest 2 tool outputs
    out_t2, has_vis_t2 = _prepare_outbound_messages(conv, current_turn=2, keep_recent_tools=6, allow_vision=True)
    assert has_vis_t2 is True
    assert json.loads(out_t2[1]["content"])["_compacted"] is True
    assert len(out_t2[1]["content"]) <= 1200
    assert "_compacted" not in json.loads(out_t2[3]["content"])
    assert "_geefox_vision_turn" not in out_t2[-1]

    # Turn 5 drops stale vision (5 - 1 > 2)
    out_t5, has_vis_t5 = _prepare_outbound_messages(conv, current_turn=5, keep_recent_tools=6, allow_vision=True)
    assert has_vis_t5 is False
    assert all(m["role"] != "user" for m in out_t5)


@pytest.mark.asyncio
async def test_agent_malformed_json_args_thinking_turnid_and_vision_fallback(monkeypatch):
    # Case 1: Malformed JSON tool arguments do NOT call toolkit with {}; instead return INVALID_TOOL_ARGUMENTS
    called_tools: list[str] = []
    prompts_seen: list[list[dict]] = []
    turn = 0

    async def create_invalid_args(**kwargs):
        nonlocal turn
        prompts_seen.append(kwargs["messages"])
        cur = turn
        turn += 1

        async def stream():
            if cur == 0:
                call = SimpleNamespace(index=0, id="c_bad", function=SimpleNamespace(name="canvas_upsert_node", arguments='{"id": "bad"'))
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="", reasoning_content="先思考一下", tool_calls=[call]))])
            else:
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="参数已修正完成。", reasoning_content=None, tool_calls=[]))])

        return stream()

    class TrackingToolkit:
        def __init__(self, **_kwargs):
            pass

        async def execute_tool(self, name, _args):
            called_tools.append(name)
            return {"ok": True}, [], None

        async def close(self):
            pass

    async def aclose():
        pass

    monkeypatch.setattr(
        "geefox_agent.agent.AsyncOpenAI",
        lambda **_kwargs: SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_invalid_args)), close=aclose),
    )
    monkeypatch.setattr("geefox_agent.agent.ActuatorToolkit", TrackingToolkit)

    agent = GeeFoxRuleAgent(LLMSettings(apiKey="test"))
    events = [ev async for ev in agent.stream_session([{"role": "user", "content": "你好"}])]
    assert called_tools == []  # Toolkit was NEVER invoked with broken JSON!
    err_tool_res = next(ev for ev in events if ev["type"] == "tool_result")
    assert err_tool_res["toolResult"]["errorCode"] == "INVALID_TOOL_ARGUMENTS"
    think_ev = next(ev for ev in events if ev["type"] == "thinking")
    assert think_ev["turnId"] == "turn_1" and think_ev["content"] == "先思考一下"

    # Case 2: Vision attachment succeeds on multimodal call AND gracefully downgrades & retries when model rejects images
    vis_attempts: list[bool] = []
    vis_turn = 0

    async def create_vision_reject(**kwargs):
        nonlocal vis_turn
        msgs = kwargs["messages"]
        has_img = any(
            isinstance(m.get("content"), list) and any(b.get("type") == "image_url" for b in m["content"])
            for m in msgs
        )
        vis_attempts.append(has_img)
        if has_img:
            raise RuntimeError("Error code: 400 - image_url is not supported by this model")
        cur = vis_turn
        vis_turn += 1

        async def stream():
            if cur == 0:
                call = SimpleNamespace(index=0, id="c_vis", function=SimpleNamespace(name="actuator_view_screenshot", arguments="{}"))
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="", tool_calls=[call]))])
            else:
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="已降级为纯文本继续分析。", tool_calls=[]))])

        return stream()

    class VisionToolkit:
        def __init__(self, **_kwargs):
            pass

        async def execute_tool(self, name, _args):
            assert name == "actuator_view_screenshot"
            return (
                {"ok": True, "url": "https://example.com", "hasScreenshot": True},
                [],
                {"type": "_vision_attachment", "imageBase64": "AQIDBA==", "url": "https://example.com", "reason": "test"},
            )

        async def close(self):
            pass

    monkeypatch.setattr(
        "geefox_agent.agent.AsyncOpenAI",
        lambda **_kwargs: SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_vision_reject)), close=aclose),
    )
    monkeypatch.setattr("geefox_agent.agent.ActuatorToolkit", VisionToolkit)

    vis_events = [ev async for ev in agent.stream_session([{"role": "user", "content": "看下页面"}])]
    assert vis_attempts == [False, True, False]
    assert not any(ev["type"] == "_vision_attachment" for ev in vis_events)
    assert vis_events[-1]["type"] == "done"
    assert any(ev.get("type") == "text_delta" and "降级" in ev["content"] for ev in vis_events)

    # Case 3: Vision-capable model receives the attached image_url directly
    cap_turn = 0
    saw_image_url = False

    async def create_vision_accept(**kwargs):
        nonlocal cap_turn, saw_image_url
        if any(
            isinstance(m.get("content"), list) and any(b.get("type") == "image_url" for b in m["content"])
            for m in kwargs["messages"]
        ):
            saw_image_url = True
        cur = cap_turn
        cap_turn += 1

        async def stream():
            if cur == 0:
                call = SimpleNamespace(index=0, id="c_vis2", function=SimpleNamespace(name="actuator_view_screenshot", arguments="{}"))
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="", tool_calls=[call]))])
            else:
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="我在截图中看到了卡片列表。", tool_calls=[]))])

        return stream()

    monkeypatch.setattr(
        "geefox_agent.agent.AsyncOpenAI",
        lambda **_kwargs: SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_vision_accept)), close=aclose),
    )
    cap_events = [ev async for ev in agent.stream_session([{"role": "user", "content": "看下截图"}])]
    assert saw_image_url is True
    assert cap_events[-1]["type"] == "done"


def test_workflow_templates_ssot_consistency():
    raw = load_workflow_templates()
    templates = raw.get("templates")
    assert isinstance(templates, list)
    assert len(templates) == 10
    assert list(RECIPES.keys()) == [item["pattern"] for item in templates]

    required_non_empty = (
        "pattern",
        "shortLabel",
        "badge",
        "title",
        "whenToUse",
        "realWorldScenarios",
        "adaptationChecklist",
        "pitfalls",
        "nodes",
    )
    for item in templates:
        for field in required_non_empty:
            assert item.get(field), f"Template {item.get('pattern')} missing non-empty {field}"
        assert isinstance(item.get("inputs"), list)
        assert isinstance(item.get("stateSchema"), list)

        declared_slots = {slot["name"] for slot in item["stateSchema"]}
        for node in item["nodes"]:
            cfg = node.get("config") or {}
            if node.get("type") == "data.transform" and cfg.get("operation") in ("upsertState", "appendState"):
                state_key = cfg.get("stateKey")
                assert state_key in declared_slots, (
                    f"Template {item['pattern']} writes undeclared $state.{state_key}"
                )

        builder = CanvasGraphBuilder({"id": f"tpl_{item['pattern']}", "name": item["shortLabel"], "nodes": [], "edges": []})
        builder.upsert_nodes(item["nodes"])
        assert builder.scope_issues() == [], f"Template {item['pattern']} has scope issues"
        compiled = compile_workflow(builder.workflow)
        assert compiled is not None


@pytest.mark.asyncio
async def test_vision_probe_and_disabled_vision_agent_tools(monkeypatch):
    import base64
    import struct
    import zlib
    from geefox_agent.vision_probe import PROBE_IMAGE_PNG_B64, detect_vision_refusal

    raw = base64.b64decode(PROBE_IMAGE_PNG_B64)
    assert raw[:8] == b"\x89PNG\r\n\x1a\n"
    offset = 8
    chunks: dict[bytes, bytes] = {}
    while offset < len(raw):
        length, tag = struct.unpack(">I4s", raw[offset:offset + 8])
        data = raw[offset + 8:offset + 8 + length]
        expected_crc = struct.unpack(">I", raw[offset + 8 + length:offset + 12 + length])[0]
        assert (zlib.crc32(tag + data) & 0xFFFFFFFF) == expected_crc
        chunks[tag] = data
        offset += 12 + length
    width, height, bit_depth, color_type = struct.unpack(">IIBB", chunks[b"IHDR"][:10])
    assert (width, height, bit_depth, color_type) == (64, 64, 8, 2)
    decompressed = zlib.decompress(chunks[b"IDAT"])
    assert len(decompressed) == 64 * (1 + 64 * 3)
    assert decompressed[:4] == b"\x00\xdc\x1e\x1e"
    assert b"IEND" in chunks

    assert detect_vision_refusal("red") is False
    assert detect_vision_refusal("这张图片的主色调是红色。") is False
    assert detect_vision_refusal("I cannot view images because I am a text-only model.") is True
    assert detect_vision_refusal("抱歉，当前纯文本模型无法识别图片。") is True
    assert detect_vision_refusal("Request rejected by AI provider (HTTP 400): attachment this model cannot read") is True

    # 1) When supportsVision=False, actuator_view_screenshot is omitted from tool schemas,
    # system prompt explicitly disables it, and even forced tool calls are blocked.
    seen_tools_disabled: list[str] = []
    seen_system_disabled: list[str] = []
    toolkit_calls: list[str] = []
    turn_disabled = 0

    async def create_disabled(**kwargs):
        nonlocal turn_disabled
        if turn_disabled == 0:
            seen_system_disabled.append(kwargs["messages"][0]["content"])
            seen_tools_disabled.extend(t["function"]["name"] for t in (kwargs.get("tools") or []))
        cur = turn_disabled
        turn_disabled += 1

        async def stream():
            if cur == 0:
                # Hallucinated call to disabled vision tool must be rejected cleanly
                call = SimpleNamespace(index=0, id="c_block", function=SimpleNamespace(name="actuator_view_screenshot", arguments="{}"))
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="", tool_calls=[call]))])
            else:
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="已改用 DOM 检查完成。", tool_calls=[]))])

        return stream()

    class GuardToolkit:
        def __init__(self, **_kwargs):
            pass

        async def execute_tool(self, name, _args):
            toolkit_calls.append(name)
            return {"ok": True}, [], None

        async def close(self):
            pass

    async def aclose():
        pass

    monkeypatch.setattr(
        "geefox_agent.agent.AsyncOpenAI",
        lambda **_kwargs: SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_disabled)), close=aclose),
    )
    monkeypatch.setattr("geefox_agent.agent.ActuatorToolkit", GuardToolkit)

    agent_no_vision = GeeFoxRuleAgent(LLMSettings(apiKey="test", supportsVision=False))
    events_no_vis = [ev async for ev in agent_no_vision.stream_session([{"role": "user", "content": "看下页面"}])]
    assert "actuator_view_screenshot" not in seen_tools_disabled
    assert "当前模型不支持图像多模态，已禁用视觉截图查看" in seen_system_disabled[0]
    assert toolkit_calls == []
    blocked_res = next(ev for ev in events_no_vis if ev["type"] == "tool_result")
    assert blocked_res["toolResult"]["ok"] is False
    assert "不支持图像多模态" in blocked_res["toolResult"]["error"]

    # 2) When supportsVision=True, actuator_view_screenshot remains available
    seen_tools_enabled: list[str] = []

    async def create_enabled(**kwargs):
        seen_tools_enabled.extend(t["function"]["name"] for t in (kwargs.get("tools") or []))

        async def stream():
            yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="已开启视觉工具。", tool_calls=[]))])

        return stream()

    monkeypatch.setattr(
        "geefox_agent.agent.AsyncOpenAI",
        lambda **_kwargs: SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_enabled)), close=aclose),
    )
    agent_with_vision = GeeFoxRuleAgent(LLMSettings(apiKey="test", supportsVision=True))
    events_vis = [ev async for ev in agent_with_vision.stream_session([{"role": "user", "content": "看下页面"}])]
    assert "actuator_view_screenshot" in seen_tools_enabled
    assert events_vis[-1]["type"] == "done"
