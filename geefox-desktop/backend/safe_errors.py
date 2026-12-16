"""Sanitize local-service error text before it leaves the backend."""

from __future__ import annotations

import re
from typing import Any

_CREDENTIAL_URL_RE = re.compile(r"(?i)\b([a-z][a-z0-9+.-]*://)([^/@\s]+)@")
_AUTH_SCHEME_RE = re.compile(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+")
_KV_SECRET_RE = re.compile(
    r"(?i)\b(token|api[_-]?key|secret|pass(?:word|wd)?|auth[_-]?token|credential|signature|sig)=([^&\s\"']+)"
)


def mask_url_credentials(value: str | None) -> str:
    """Keep the username (if any) but replace the password with ``***``."""
    text = str(value or "")
    if not text:
        return ""

    def _replace(match: re.Match[str]) -> str:
        scheme, userinfo = match.group(1), match.group(2)
        return f"{scheme}{userinfo.split(':', 1)[0]}:***@" if ":" in userinfo else f"{scheme}***@"

    return _CREDENTIAL_URL_RE.sub(_replace, text)


def redact_sensitive_text(value: object, max_length: int = 400) -> str:
    text = str(value or "").strip()
    if not text:
        return ""
    text = _CREDENTIAL_URL_RE.sub(lambda m: f"{m.group(1)}***@", text)
    text = _AUTH_SCHEME_RE.sub(lambda m: f"{m.group(1)} ***", text)
    text = _KV_SECRET_RE.sub(lambda m: f"{m.group(1)}=***", text)
    text = re.sub(r"\s+", " ", text)
    if len(text) > max_length:
        return text[:max_length] + "..."
    return text


def redact_data(value: Any) -> Any:
    if isinstance(value, str):
        return redact_sensitive_text(value, max_length=2000)
    if isinstance(value, list):
        return [redact_data(item) for item in value]
    if isinstance(value, tuple):
        return tuple(redact_data(item) for item in value)
    if isinstance(value, dict):
        return {key: redact_data(item) for key, item in value.items()}
    return value
