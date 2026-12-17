"""Security regressions for the Agent sidecar: token gate + LLM override rules."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from geefox_agent.agent import validate_llm_override
from geefox_agent.config import LLMSettings
from geefox_agent.server import create_agent_app


TOKEN = "agent-security-test-token"


def _settings() -> LLMSettings:
    return LLMSettings(
        baseUrl="https://saved-provider.example/v1",
        apiKey="stored-secret-key-value",
        model="saved-model",
    )


def test_base_url_override_requires_its_own_api_key() -> None:
    settings = _settings()
    # Same provider: safe to keep using the stored key.
    assert validate_llm_override(settings, {"baseUrl": "https://saved-provider.example/v1/"}) == {
        "baseUrl": "https://saved-provider.example/v1/"
    }
    # Different provider without a key would leak the stored key to that host.
    with pytest.raises(ValueError):
        validate_llm_override(settings, {"baseUrl": "https://attacker.example/v1"})
    with pytest.raises(ValueError):
        validate_llm_override(settings, {"baseUrl": "https://attacker.example/v1", "apiKey": "   "})
    # An explicit key is the caller's own credential and is allowed.
    cleaned = validate_llm_override(
        settings, {"baseUrl": "https://other.example/v1", "apiKey": "caller-owned-key"}
    )
    assert cleaned["baseUrl"] == "https://other.example/v1"
    assert cleaned["apiKey"] == "caller-owned-key"


def test_override_only_accepts_known_fields_and_loopback_actuator() -> None:
    settings = _settings()
    cleaned = validate_llm_override(
        settings,
        {
            "model": "other-model",
            "temperature": 0.1,
            "autoQualityTest": True,
            "totallyUnknown": "x",
        },
    )
    assert cleaned == {"model": "other-model", "temperature": 0.1}
    assert validate_llm_override(settings, {"actuatorUrl": "http://127.0.0.1:8785"})["actuatorUrl"] == (
        "http://127.0.0.1:8785"
    )
    assert validate_llm_override(settings, {"actuatorUrl": "http://localhost:8785"})["actuatorUrl"] == (
        "http://localhost:8785"
    )
    with pytest.raises(ValueError):
        validate_llm_override(settings, {"actuatorUrl": "http://203.0.113.9:8785"})
    with pytest.raises(ValueError):
        validate_llm_override(settings, {"baseUrl": "file:///etc/passwd"})


def test_chat_stream_rejects_cross_provider_override(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("DSCRAWLER_AGENT_API_TOKEN", raising=False)
    monkeypatch.delenv("DSCRAWLER_DESKTOP_API_TOKEN", raising=False)
    app = create_agent_app(include_model_test=False)
    with TestClient(app) as client:
        resp = client.post(
            "/chat/stream",
            json={
                "messages": [{"role": "user", "content": "hi"}],
                "llmConfig": {"baseUrl": "https://attacker.example/v1"},
            },
        )
        assert resp.status_code == 422


def test_agent_token_gate(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DSCRAWLER_AGENT_API_TOKEN", TOKEN)
    app = create_agent_app(include_model_test=False)
    with TestClient(app) as client:
        assert client.get("/config").status_code == 401
        assert client.put("/config", json={"model": "x"}).status_code == 401
        assert client.get("/config", headers={"x-dscrawler-desktop-token": TOKEN}).status_code == 200
        assert client.get("/health").status_code == 200
        assert client.get("/config", headers={"Origin": "https://evil.example"}).status_code == 401


def test_agent_toolkit_carries_desktop_token(monkeypatch: pytest.MonkeyPatch) -> None:
    """Agent -> Actuator HTTP calls must authenticate in the packaged Desktop."""
    import asyncio

    from geefox_agent.graph_builder import CanvasGraphBuilder
    from geefox_agent.toolkit import ActuatorToolkit

    monkeypatch.setenv("DSCRAWLER_DESKTOP_API_TOKEN", "agent-sidecar-token")
    toolkit = ActuatorToolkit(CanvasGraphBuilder(), actuator_url="http://127.0.0.1:1")

    async def check() -> None:
        client = toolkit._http_client(timeout=0.1)
        try:
            assert client.headers.get("x-dscrawler-desktop-token") == "agent-sidecar-token"
        finally:
            await client.aclose()

    asyncio.run(check())
