"""Run the Core Agent against the Desktop-owned Actuator only."""

from __future__ import annotations

import argparse
import asyncio
from hmac import compare_digest, digest
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from time import perf_counter
from typing import Any
from urllib.parse import urlsplit

from fastapi import Header, HTTPException
import httpx
from openai import APIConnectionError, APIStatusError, APITimeoutError, AsyncOpenAI
from pydantic import BaseModel, Field
import uvicorn
from backend.sidecar_ports import bind_sidecar_socket, write_sidecar_status
from backend.windows_sidecars import contain_sidecar
from geefox_agent import agent as core_agent, config as core_config, server as core_server
from geefox_agent.config import LLMSettings, get_llm_settings, update_llm_settings
from geefox_agent.toolkit import ActuatorToolkit
from geefox_agent.vision_probe import probe_vision_support


class DesktopLLMSettings(LLMSettings):
    def masked_dict(self) -> dict[str, object]:
        key = self.apiKey.strip()
        masked = f"{key[:6]}{'*' * (len(key) - 12)}{key[-6:]}" if len(key) > 12 else "*" * len(key)
        return {**super().masked_dict(), "apiKeyMasked": masked}


class ModelConnection(BaseModel):
    baseUrl: str
    apiKey: str | None = None


class ModelTest(ModelConnection):
    model: str
    temperature: float = Field(ge=0.0, le=2.0)


def _endpoint_origin(value: str) -> tuple[str, str, int] | None:
    try:
        url = urlsplit(value)
        if url.scheme not in {"http", "https"} or not url.hostname or url.username is not None or url.fragment:
            return None
        return url.scheme, url.hostname, url.port or (443 if url.scheme == "https" else 80)
    except ValueError:
        return None


def _provider_client(request: ModelConnection, settings: LLMSettings) -> AsyncOpenAI:
    base_url = request.baseUrl.strip()
    origin = _endpoint_origin(base_url)
    if origin is None:
        raise HTTPException(status_code=422, detail="请填写有效的 API Base URL。")
    api_key = (request.apiKey or "").strip()
    if not api_key and origin == _endpoint_origin(settings.baseUrl):
        api_key = settings.apiKey.strip()
    if not api_key:
        raise HTTPException(status_code=422, detail="请先填写 API Key。")
    return AsyncOpenAI(base_url=base_url, api_key=api_key, max_retries=0, timeout=25.0,
                       http_client=httpx.AsyncClient(follow_redirects=False))


def _provider_error(error: Exception) -> HTTPException:
    if isinstance(error, (TimeoutError, APITimeoutError)):
        return HTTPException(status_code=504, detail="等待模型服务响应超时。")
    if isinstance(error, APIStatusError):
        if error.status_code in {401, 403}:
            return HTTPException(status_code=502, detail="模型服务拒绝了请求，请检查 API Key 和权限。")
        return HTTPException(status_code=502, detail=f"模型服务返回 HTTP {error.status_code}，请检查服务地址和模型能力。")
    return HTTPException(status_code=502, detail="无法连接模型服务或读取响应。")


class DesktopActuatorToolkit(ActuatorToolkit):
    async def _use_remote_actuator(self) -> bool:
        if not await super()._use_remote_actuator():
            raise RuntimeError("无法连接 Desktop 的 Actuator，请检查后台服务后重试。")
        return True


def create_desktop_agent(actuator_url: str):
    def settings() -> DesktopLLMSettings:
        return DesktopLLMSettings.model_validate({**get_llm_settings().model_dump(), "actuatorUrl": actuator_url})

    def save_settings(patch: dict[str, object]) -> LLMSettings:
        current = settings()
        values = current.model_dump()
        prev_origin = _endpoint_origin(current.baseUrl.strip())
        prev_model = current.model.strip()
        for key, value in patch.items():
            if key not in values:
                continue
            if key == "supportsVision":
                values["supportsVision"] = value
            elif value is not None and (key != "apiKey" or value != ""):
                values[key] = value
        next_origin = _endpoint_origin(str(values.get("baseUrl") or "").strip())
        next_model = str(values.get("model") or "").strip()
        if "supportsVision" not in patch and (next_origin != prev_origin or next_model != prev_model):
            values["supportsVision"] = None
        values["actuatorUrl"] = actuator_url
        updated = DesktopLLMSettings.model_validate(values)
        if _endpoint_origin(updated.baseUrl) is None or not updated.model.strip():
            raise HTTPException(status_code=422, detail="请填写有效的 API Base URL 和模型名称。")
        if current.apiKey.strip() and _endpoint_origin(updated.baseUrl) != _endpoint_origin(current.baseUrl) and not patch.get("apiKey"):
            raise HTTPException(status_code=422, detail="切换模型服务时，请填写该服务的 API Key。")

        target = core_config._SETTINGS_FILE
        temporary = None
        try:
            with NamedTemporaryFile(mode="w", encoding="utf-8", dir=target.parent, prefix=".dscrawler-agent-",
                                    suffix=".tmp", delete=False) as file:
                temporary = Path(file.name)
                file.write(updated.model_dump_json(indent=2))
                file.flush()
                os.fsync(file.fileno())
            temporary.replace(target)
        except OSError as exc:
            raise HTTPException(status_code=500, detail="无法写入 Agent 模型配置。") from exc
        finally:
            if temporary is not None and temporary.exists():
                try:
                    temporary.unlink()
                except OSError:
                    pass
        update_llm_settings(updated.model_dump(), persist=False)
        return updated

    class DesktopRuleAgent(core_agent.GeeFoxRuleAgent):
        def __init__(self) -> None:
            super().__init__(settings())

        def stream_session(self, *args: Any, llm_override: dict[str, Any] | None = None, **kwargs: Any):
            return super().stream_session(
                *args, llm_override={**(llm_override or {}), "actuatorUrl": actuator_url}, **kwargs,
            )

    core_agent.ActuatorToolkit = DesktopActuatorToolkit
    core_server.GeeFoxRuleAgent = DesktopRuleAgent
    core_server.get_llm_settings = settings
    core_server.update_llm_settings = save_settings
    app = core_server.create_agent_app(include_model_test=False)

    @app.post("/config/models")
    async def list_models(request: ModelConnection) -> dict[str, list[str]]:
        try:
            async with _provider_client(request, settings()) as client, asyncio.timeout(20):
                models = await client.models.list()
                return {"models": sorted({model.id for model in models.data if model.id})}
        except (APIConnectionError, APIStatusError, TimeoutError, TypeError, ValueError, AttributeError) as exc:
            raise _provider_error(exc) from exc

    @app.post("/config/test")
    async def test_model(request: ModelTest) -> dict[str, Any]:
        model = request.model.strip()
        if not model:
            raise HTTPException(status_code=422, detail="请先选择或输入模型名称。")
        current = settings()
        try:
            async with _provider_client(request, current) as client:
                first_token_ms: int | None = None
                async with asyncio.timeout(25):
                    started = perf_counter()
                    stream = await client.chat.completions.create(
                        model=model,
                        messages=[{"role": "user", "content": "hi"}],
                        temperature=request.temperature,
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
                    temperature=request.temperature,
                    timeout_sec=25.0,
                )
        except HTTPException:
            raise
        except (APIConnectionError, APIStatusError, TimeoutError, TypeError, ValueError, AttributeError) as exc:
            raise _provider_error(exc) from exc

        persisted = False
        req_key = (request.apiKey or "").strip()
        if (
            _endpoint_origin(request.baseUrl.strip()) == _endpoint_origin(current.baseUrl.strip())
            and model == current.model.strip()
            and bool(current.apiKey.strip())
            and probe.supports_vision is not None
            and (not req_key or req_key == current.apiKey.strip())
        ):
            save_settings({"supportsVision": probe.supports_vision})
            persisted = True

        return {
            "firstTokenMs": first_token_ms,
            "supportsVision": probe.supports_vision,
            "visionProbeStatus": probe.status,
            "visionProbeDetail": probe.detail,
            "persisted": persisted,
        }

    return app


def main() -> None:
    contain_sidecar(os.environ.get("DSCRAWLER_DESKTOP_AGENT_SHUTDOWN_TOKEN"), "agent")
    parser = argparse.ArgumentParser(prog="dscrawler-desktop-agent")
    parser.add_argument("--actuator-url", required=True)
    parser.add_argument("--port", type=int, default=8786)
    args = parser.parse_args()
    app = create_desktop_agent(args.actuator_url)
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=args.port, timeout_graceful_shutdown=2))
    shutdown_token = os.environ.get("DSCRAWLER_DESKTOP_AGENT_SHUTDOWN_TOKEN")

    def authorize(token: str) -> None:
        if not shutdown_token or not compare_digest(token.encode(), shutdown_token.encode()):
            raise HTTPException(status_code=403)

    @app.get("/__desktop__/health")
    async def desktop_health(x_dscrawler_agent_challenge: str = Header(default="", max_length=32)) -> dict[str, str]:
        if not shutdown_token or len(x_dscrawler_agent_challenge) != 32:
            raise HTTPException(status_code=403)
        proof = digest(shutdown_token.encode(), f"dscrawler-desktop-agent:{x_dscrawler_agent_challenge}".encode(), "sha256")
        return {"service": "dscrawler-desktop-agent", "proof": proof.hex()}

    @app.post("/__desktop__/shutdown", status_code=204)
    async def shutdown(x_dscrawler_agent_shutdown: str = Header(default="")) -> None:
        authorize(x_dscrawler_agent_shutdown)
        server.should_exit = True

    with bind_sidecar_socket("127.0.0.1", args.port) as listener:
        write_sidecar_status(os.environ.get("DSCRAWLER_AGENT_BOOT_STATUS"), "listening", listener.getsockname()[1])
        server.run(sockets=[listener])


if __name__ == "__main__":
    main()
