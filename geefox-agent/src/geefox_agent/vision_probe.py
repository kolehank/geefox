"""Lightweight multimodal vision-capability probing for OpenAI-compatible models."""

from __future__ import annotations

import asyncio
import base64
from dataclasses import dataclass
import re
import struct
from typing import Any, Literal
import zlib

from openai import APIStatusError


def _build_solid_png_b64(
    width: int = 64,
    height: int = 64,
    rgb: tuple[int, int, int] = (220, 30, 30),
) -> str:
    """Build a valid, spec-compliant baseline RGB PNG in pure stdlib Python."""
    def _chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    sig = b"\x89PNG\r\n\x1a\n"
    ihdr = _chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
    raw = (b"\x00" + bytes(rgb) * width) * height
    idat = _chunk(b"IDAT", zlib.compress(raw, 9))
    iend = _chunk(b"IEND", b"")
    return base64.b64encode(sig + ihdr + idat + iend).decode("ascii")


# Valid 64x64 solid-red (#DC1E1E) PNG (~184 base64 chars); satisfies ViT minimum patch sizes across all VLMs.
PROBE_IMAGE_PNG_B64 = _build_solid_png_b64(64, 64, (220, 30, 30))
PROBE_IMAGE_DATA_URL = f"data:image/png;base64,{PROBE_IMAGE_PNG_B64}"

PROBE_PROMPT_TEXT = (
    "What is the dominant color of this image? Reply with one word only (e.g. red, blue, green)."
)

_REFUSAL_PATTERNS = (
    re.compile(
        r"(?:can(?:not|'t)|unable to|do not|don't)\s+"
        r"(?:see|view|read|process|analyze|inspect|access|perceive|recognize|open|parse)\s+"
        r"(?:the\s+|any\s+|this\s+|your\s+)?(?:image|picture|photo|visual|screenshot|attachment)s?",
        re.IGNORECASE,
    ),
    re.compile(
        r"(?:no|not|didn't|did not|haven't|have not)\s+"
        r"(?:see\s+any\s+|received?\s+any\s+|provide[d]?\s+(?:me\s+)?(?:with\s+)?(?:an?|any)\s+|attach(?:ed)?\s+(?:an?|any)\s+)"
        r"(?:image|picture|photo|visual)",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:text[-\s]?only\s+(?:model|ai|assistant|mode)|do(?:es)?\s+not\s+support\s+(?:image|images|vision|multimodal))\b",
        re.IGNORECASE,
    ),
    re.compile(r"(?:cannot|can't|unable to)\s+tell\s+the\s+(?:dominant\s+)?color\b", re.IGNORECASE),
    re.compile(
        r"\bplease\s+(?:upload|provide|attach|describe|share)\s+(?:the\s+|an?\s+)?(?:image|picture|photo)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"request\s+rejected\s+by\s+ai\s+provider|attachment\s+this\s+model\s+cannot\s+read|unsupported\s+request\s+shape",
        re.IGNORECASE,
    ),
    re.compile(
        r"(?:无法|不能|没法|不会|看不到|看不见|看不了|无法查看|无法识别|无法读取|无法理解|无法处理|不支持)"
        r"(?:查看|识别|读取|看到|分析|处理|接收)?"
        r"(?:您[发的]?|你[发的]?|这[张个]?|该)?(?:图片|图像|照片|视觉|截图|多模态|画面的?颜色)"
    ),
    re.compile(r"(?:没有|未|并未)(?:收到|看到|提供|上传|附带|传入)(?:任何)?(?:图片|图像|照片|截图)"),
    re.compile(r"(?:纯文本|文本)模型|(?:不支持|不具备)(?:图像|图片|视觉|多模态)(?:输入|能力|识别|功能)?"),
    re.compile(r"(?:请|需要)(?:您|你)?(?:先)?(?:提供|上传|发送|描述)(?:一张|一下)?(?:图片|图像|照片)"),
)

_VISION_ERROR_KEYWORDS = (
    "image_url",
    "image",
    "vision",
    "multimodal",
    "unknown variant",
    "expected a string",
    "content type",
    "unsupported",
    "not support",
    "图片",
    "图像",
    "多模态",
    "视觉",
)


@dataclass(frozen=True)
class VisionProbeResult:
    supports_vision: bool | None
    status: Literal["supported", "unsupported", "unknown"]
    detail: str | None = None


def detect_vision_refusal(text: str) -> bool:
    """Return True when a text-only wrapper replies with an explicit refusal to view images."""
    clean = (text or "").strip()
    if not clean:
        return False
    return any(pattern.search(clean) for pattern in _REFUSAL_PATTERNS)


def is_vision_unsupported_error(exc: Exception) -> bool:
    """Distinguish schema/capability rejection of image_url from transient transport failures."""
    if isinstance(exc, APIStatusError):
        if exc.status_code in {400, 422}:
            return True
        if exc.status_code in {404, 500, 501}:
            body_text = f"{exc} {getattr(exc, 'body', '') or ''}".lower()
            return any(keyword in body_text for keyword in _VISION_ERROR_KEYWORDS)
        return False
    return False


async def probe_vision_support(
    client: Any,
    *,
    model: str,
    temperature: float,
    timeout_sec: float = 25.0,
) -> VisionProbeResult:
    """Probe whether `model` accepts OpenAI-style `image_url` multimodal messages."""
    messages = [
        {
            "role": "user",
            "content": [
                {"type": "text", "text": PROBE_PROMPT_TEXT},
                {
                    "type": "image_url",
                    "image_url": {"url": PROBE_IMAGE_DATA_URL},
                },
            ],
        }
    ]
    content_parts: list[str] = []
    reasoning_parts: list[str] = []
    content_len = 0

    try:
        async with asyncio.timeout(timeout_sec):
            stream = await client.chat.completions.create(
                model=model,
                messages=messages,
                temperature=temperature,
                stream=True,
            )
            async with stream:
                async for chunk in stream:
                    choices = getattr(chunk, "choices", None) or []
                    for choice in choices:
                        delta = getattr(choice, "delta", None)
                        if delta is None:
                            continue
                        piece = getattr(delta, "content", None)
                        if isinstance(piece, str) and piece:
                            content_parts.append(piece)
                            content_len += len(piece)
                        reasoning = getattr(delta, "reasoning_content", None)
                        if isinstance(reasoning, str) and reasoning:
                            reasoning_parts.append(reasoning)
                    if content_len >= 160:
                        break
    except Exception as exc:
        if is_vision_unsupported_error(exc):
            return VisionProbeResult(
                supports_vision=False,
                status="unsupported",
                detail=str(exc)[:180],
            )
        return VisionProbeResult(
            supports_vision=None,
            status="unknown",
            detail=str(exc)[:180],
        )

    reply_text = "".join(content_parts).strip() or "".join(reasoning_parts).strip()
    if detect_vision_refusal(reply_text):
        return VisionProbeResult(
            supports_vision=False,
            status="unsupported",
            detail="模型回复表明不支持图像输入",
        )
    if reply_text:
        return VisionProbeResult(supports_vision=True, status="supported", detail=None)
    return VisionProbeResult(
        supports_vision=None,
        status="unknown",
        detail="模型未返回可判定的视觉测试结果",
    )
