"""OpenAI-Compatible LLM & Actuator endpoint configuration.

Supports initialization from environment variables AND live runtime updates
from the `geefox-orchestrator` frontend Settings modal.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from pydantic import BaseModel, Field


class LLMSettings(BaseModel):
    baseUrl: str = Field(
        default_factory=lambda: os.getenv("DSCRAWLER_LLM_BASE_URL", "https://api.openai.com/v1")
    )
    apiKey: str = Field(
        default_factory=lambda: os.getenv("DSCRAWLER_LLM_API_KEY", os.getenv("OPENAI_API_KEY", ""))
    )
    model: str = Field(
        default_factory=lambda: os.getenv("DSCRAWLER_LLM_MODEL", "gpt-4o")
    )
    temperature: float = Field(
        default_factory=lambda: float(os.getenv("DSCRAWLER_LLM_TEMPERATURE", "0.2"))
    )
    actuatorUrl: str = Field(
        default_factory=lambda: os.getenv("DSCRAWLER_ACTUATOR_URL", "http://127.0.0.1:8765")
    )
    autoQualityTest: bool = Field(
        default_factory=lambda: os.getenv("DSCRAWLER_AGENT_AUTO_QUALITY_TEST", "true").strip().lower() not in ("0", "false", "no")
    )
    autoSchedulePrompt: bool = Field(
        default_factory=lambda: os.getenv("DSCRAWLER_AGENT_AUTO_SCHEDULE_PROMPT", "true").strip().lower() not in ("0", "false", "no")
    )
    supportsVision: bool | None = None

    def masked_dict(self) -> dict[str, object]:
        key = self.apiKey or ""
        masked = f"{key[:6]}...{key[-4:]}" if len(key) > 12 else ("***" if key else "")
        return {
            "baseUrl": self.baseUrl,
            "apiKeyMasked": masked,
            "hasApiKey": bool(key.strip()),
            "model": self.model,
            "temperature": self.temperature,
            "actuatorUrl": self.actuatorUrl,
            "autoQualityTest": bool(self.autoQualityTest),
            "autoSchedulePrompt": bool(self.autoSchedulePrompt),
            "supportsVision": self.supportsVision,
        }


_SETTINGS_FILE = Path(os.getenv("DSCRAWLER_AGENT_CONFIG_PATH", ".dscrawler-agent-settings.json"))
_CURRENT_SETTINGS: LLMSettings | None = None


def get_llm_settings() -> LLMSettings:
    global _CURRENT_SETTINGS
    if _CURRENT_SETTINGS is not None:
        return _CURRENT_SETTINGS
    if _SETTINGS_FILE.exists():
        try:
            raw = json.loads(_SETTINGS_FILE.read_text(encoding="utf-8"))
            _CURRENT_SETTINGS = LLMSettings.model_validate(raw)
            return _CURRENT_SETTINGS
        except Exception:
            pass
    _CURRENT_SETTINGS = LLMSettings()
    return _CURRENT_SETTINGS


def update_llm_settings(patch: dict[str, object], persist: bool = True) -> LLMSettings:
    current = get_llm_settings()
    merged = current.model_dump()
    prev_base = current.baseUrl.strip().rstrip("/")
    prev_model = current.model.strip()
    for k, v in patch.items():
        if k == "apiKey" and (v is None or v == ""):
            continue
        if k == "supportsVision":
            merged["supportsVision"] = v
            continue
        if k in merged and v is not None:
            merged[k] = v
    next_base = str(merged.get("baseUrl") or "").strip().rstrip("/")
    next_model = str(merged.get("model") or "").strip()
    if "supportsVision" not in patch and (next_base != prev_base or next_model != prev_model):
        merged["supportsVision"] = None
    updated = LLMSettings.model_validate(merged)
    global _CURRENT_SETTINGS
    _CURRENT_SETTINGS = updated
    if persist:
        try:
            _SETTINGS_FILE.write_text(
                json.dumps(updated.model_dump(), ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            try:
                os.chmod(_SETTINGS_FILE, 0o600)
            except OSError:
                pass
        except Exception:
            pass
    return updated
