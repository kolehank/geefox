"""FastAPI SSE Server for DsCrawler Agent (default port 8766)."""

from __future__ import annotations

import argparse
import asyncio
import json
from contextlib import aclosing
from time import perf_counter
from typing import Any

import httpx
from openai import APIConnectionError, APIStatusError, APITimeoutError, AsyncOpenAI
import uvicorn
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from sse_starlette.sse import EventSourceResponse

from geefox_agent.agent import GeeFoxRuleAgent, validate_llm_override
from geefox_agent.config import get_llm_settings, update_llm_settings
from geefox_agent.vision_probe import probe_vision_support
from geefox_agent.workspace import WorkflowOperations
from geefox_actuator.server.security import (
    AGENT_TOKEN_ENV,
    DESKTOP_TOKEN_ENV,
    LocalServiceGuard,
    allowed_origins,
)


class AgentChatRequest(BaseModel):
    messages: list[dict[str, Any]]
    workflow: dict[str, Any] | None = None
    sessionId: str | None = None
    workspaceSessionId: str | None = None
    llmConfig: dict[str, Any] | None = None
    workflowManagement: bool = False
    schedulesEnabled: bool | None = None
    locale: str | None = None


class WorkflowOperationReply(BaseModel):
    ok: bool
    error: str | None = None
    activeWorkflowId: str | None = None
    target: dict[str, Any] | None = None
    workflows: list[dict[str, Any]] | None = None
    workflow: dict[str, Any] | None = None


class LLMConfigPatch(BaseModel):
    baseUrl: str | None = None
    apiKey: str | None = None
    model: str | None = None
    temperature: float | None = Field(default=None, ge=0.0, le=2.0)
    actuatorUrl: str | None = None
    autoQualityTest: bool | None = None
    autoSchedulePrompt: bool | None = None
    supportsVision: bool | None = None


class ModelTestRequest(BaseModel):
    baseUrl: str
    apiKey: str | None = None
    model: str
    temperature: float = Field(default=0.2, ge=0.0, le=2.0)


def create_agent_app(*, include_model_test: bool = True) -> FastAPI:
    app = FastAPI(title="DsCrawler Agent API", version="0.1.0")
    workspace = WorkflowOperations()
    app.add_middleware(
        CORSMiddleware,
        allow_origins=sorted(allowed_origins()),
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    app.add_middleware(
        LocalServiceGuard,
        token_env=(AGENT_TOKEN_ENV, DESKTOP_TOKEN_ENV),
        exempt_paths=("/health",),
        exempt_prefixes=("/__desktop__/",),
        service_name="agent",
    )

    @app.get("/health")
    async def health() -> dict[str, Any]:
        cfg = get_llm_settings()
        return {
            "status": "ok",
            "service": "dscrawler-agent",
            "config": cfg.masked_dict(),
        }

    @app.get("/config")
    async def get_config() -> dict[str, Any]:
        return get_llm_settings().masked_dict()

    @app.put("/config")
    async def put_config(req: LLMConfigPatch) -> dict[str, Any]:
        raw_patch = req.model_dump(exclude_unset=True)
        patch = {
            k: v
            for k, v in raw_patch.items()
            if v is not None or k == "supportsVision"
        }
        updated = update_llm_settings(patch)
        return updated.masked_dict()

    if include_model_test:
        @app.post("/config/test")
        async def test_model(req: ModelTestRequest) -> dict[str, Any]:
            current = get_llm_settings()
            base_url = req.baseUrl.strip()
            model = req.model.strip()
            if not base_url or not model:
                raise HTTPException(status_code=422, detail="请填写有效的 API Base URL 和模型名称。")
            api_key = (req.apiKey or "").strip()
            if not api_key and base_url.rstrip("/") == current.baseUrl.strip().rstrip("/"):
                api_key = current.apiKey.strip()
            if not api_key:
                raise HTTPException(status_code=422, detail="请先填写 API Key。")
            try:
                async with AsyncOpenAI(
                    base_url=base_url,
                    api_key=api_key,
                    max_retries=0,
                    timeout=25.0,
                    http_client=httpx.AsyncClient(follow_redirects=False),
                ) as client:
                    first_token_ms: int | None = None
                    async with asyncio.timeout(25):
                        started = perf_counter()
                        stream = await client.chat.completions.create(
                            model=model,
                            messages=[{"role": "user", "content": "hi"}],
                            temperature=req.temperature,
                            stream=True,
                        )
                        async with stream:
                            async for chunk in stream:
                                if any(choice.delta.content and choice.delta.content.strip() for choice in chunk.choices):
                                    first_token_ms = round((perf_counter() - started) * 1000)
                                    break
                    if first_token_ms is None:
                        raise HTTPException(status_code=502, detail="模型未返回可显示的文本。")
                    probe = await probe_vision_support(
                        client,
                        model=model,
                        temperature=req.temperature,
                        timeout_sec=25.0,
                    )
            except HTTPException:
                raise
            except (TimeoutError, APITimeoutError) as exc:
                raise HTTPException(status_code=504, detail="等待模型服务响应超时。") from exc
            except APIStatusError as exc:
                if exc.status_code in {401, 403}:
                    raise HTTPException(status_code=502, detail="模型服务拒绝了请求，请检查 API Key 和权限。") from exc
                raise HTTPException(status_code=502, detail=f"模型服务返回 HTTP {exc.status_code}，请检查服务地址和模型能力。") from exc
            except (APIConnectionError, TypeError, ValueError, AttributeError) as exc:
                raise HTTPException(status_code=502, detail="无法连接模型服务或读取响应。") from exc

            persisted = False
            if (
                base_url.rstrip("/") == current.baseUrl.strip().rstrip("/")
                and model == current.model.strip()
                and bool(current.apiKey.strip())
                and probe.supports_vision is not None
                and (not (req.apiKey or "").strip() or (req.apiKey or "").strip() == current.apiKey.strip())
            ):
                update_llm_settings({"supportsVision": probe.supports_vision})
                persisted = True

            return {
                "firstTokenMs": first_token_ms,
                "supportsVision": probe.supports_vision,
                "visionProbeStatus": probe.status,
                "visionProbeDetail": probe.detail,
                "persisted": persisted,
            }

    @app.post("/chat/stream")
    async def chat_stream(req: AgentChatRequest) -> EventSourceResponse:
        if req.llmConfig:
            try:
                validate_llm_override(get_llm_settings(), req.llmConfig)
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        agent = GeeFoxRuleAgent()

        async def _event_gen():
            async with aclosing(agent.stream_session(
                messages=req.messages,
                current_workflow=req.workflow,
                session_id=req.sessionId,
                workspace_session_id=req.workspaceSessionId,
                llm_override=req.llmConfig,
                workflow_operations=workspace if req.workflowManagement else None,
                schedules_enabled=req.schedulesEnabled,
                locale=req.locale,
            )) as stream:
                async for evt in stream:
                    yield {
                        "event": "agent",
                        "data": json.dumps(evt, ensure_ascii=False, default=str),
                    }

        return EventSourceResponse(_event_gen(), ping=5)

    @app.post("/workflow-operations/{request_id}", status_code=204)
    async def complete_workflow_operation(request_id: str, reply: WorkflowOperationReply) -> None:
        if not workspace.complete(request_id, reply.model_dump(exclude_none=True)):
            raise HTTPException(status_code=404, detail="流程操作已结束或不存在。")

    return app


app = create_agent_app()


def main() -> None:
    parser = argparse.ArgumentParser(prog="dscrawler-agent", description="DsCrawler Core Recon & Rule Generation Agent")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8766)
    args = parser.parse_args()
    uvicorn.run(app, host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
