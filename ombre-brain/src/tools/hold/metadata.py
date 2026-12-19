"""Local metadata selection for trusted voice/chat hooks.

Trusted sources such as ``aru-chat-hook`` and ``stackchan`` store exact user
facts without waiting on or calling the remote LLM tagging queue.
"""

from __future__ import annotations

from typing import Any, Optional

LOCAL_METADATA_SOURCES = frozenset({"aru-chat-hook", "stackchan"})


def use_local_metadata(source: Optional[str]) -> bool:
    """Return True when ``source`` should bypass remote LLM tagging."""
    normalized = str(source or "").strip().lower()
    return normalized in LOCAL_METADATA_SOURCES


def build_local_metadata(dehydrator: Any = None) -> dict[str, Any]:
    """Build neutral local metadata matching Dehydrator._default_analysis."""
    default_fn = getattr(dehydrator, "_default_analysis", None)
    if callable(default_fn):
        data = default_fn()
        if isinstance(data, dict):
            return {
                "domain": list(data.get("domain") or ["未分类"]),
                "valence": data.get("valence", 0.5),
                "arousal": data.get("arousal", 0.3),
                "tags": list(data.get("tags") or []),
                "suggested_name": str(data.get("suggested_name") or ""),
            }
    return {
        "domain": ["未分类"],
        "valence": 0.5,
        "arousal": 0.3,
        "tags": [],
        "suggested_name": "",
    }


async def resolve_hold_metadata(
    content: str,
    *,
    source: Optional[str] = "",
    dehydrator: Any = None,
    logger: Any = None,
) -> tuple[dict[str, Any], bool, bool]:
    """Return ``(analysis, used_local_metadata, fallback_on_error)``.

    When ``use_local_metadata(source)`` is True, remote LLM tagging is skipped
    completely and ``fallback_on_error`` stays False.
    """
    if use_local_metadata(source) or dehydrator is None:
        return build_local_metadata(dehydrator), True, False

    try:
        analysis = await dehydrator.analyze(content)
        if isinstance(analysis, dict):
            return analysis, False, False
    except Exception as exc:
        if logger is not None:
            logger.warning(
                "hold metadata analysis failed; preserving raw content with local defaults / "
                f"hold 打标失败，使用本地默认元数据并原样保存正文: {type(exc).__name__}: {exc}"
            )
    return build_local_metadata(dehydrator), True, True
