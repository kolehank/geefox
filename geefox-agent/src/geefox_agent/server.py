"""FastAPI SSE Server for DsCrawler Agent (default port 8766)."""

from __future__ import annotations

import argparse
import json
from contextlib import aclosing
from typing import Any

import uvicorn
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from sse_starlette.sse import EventSourceResponse

from geefox_agent.agent import GeeFoxRuleAgent
from geefox_agent.config import get_llm_settings, update_llm_settings
from geefox_agent.workspace import WorkflowOperations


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


def create_agent_app() -> FastAPI:
    app = FastAPI(title="DsCrawler Agent API", version="0.1.0")
    workspace = WorkflowOperations()
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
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
        updated = update_llm_settings(req.model_dump(exclude_none=True))
        return updated.masked_dict()

    @app.post("/chat/stream")
    async def chat_stream(req: AgentChatRequest) -> EventSourceResponse:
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
