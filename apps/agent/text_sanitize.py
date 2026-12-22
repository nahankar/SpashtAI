"""Strip model-internal markup from spoken and displayed coach text."""

from __future__ import annotations

import re

_INTERNAL_BLOCK_TAGS = ("thinking", "instructions")
_SPOKEN_THINKING_RE = re.compile(
    r"(?:^|\s)(?:thinking\.{0,3}|i(?:'m| am) thinking\.{0,3})(?:\s|$)",
    re.IGNORECASE,
)
_PARTIAL_OPEN_TAG_SUFFIXES = tuple(
    sorted(
        {
            f"<{tag[:length]}"
            for tag in _INTERNAL_BLOCK_TAGS
            for length in range(len(tag) + 1)
        },
        key=len,
        reverse=True,
    )
)


def strip_internal_blocks(text: str) -> str:
    """Remove internal reasoning/instruction blocks, including an unclosed block."""
    if not text:
        return ""
    cleaned = text
    for tag in _INTERNAL_BLOCK_TAGS:
        cleaned = re.sub(
            rf"<{tag}>.*?</{tag}>", "", cleaned, flags=re.IGNORECASE | re.DOTALL
        )
        cleaned = re.sub(
            rf"<{tag}>.*\Z", "", cleaned, flags=re.IGNORECASE | re.DOTALL
        )
    cleaned = _SPOKEN_THINKING_RE.sub(" ", cleaned)
    cleaned = re.sub(r"[ \t]{2,}", " ", cleaned)
    return cleaned.strip()


def is_internal_only(text: str) -> bool:
    """True when text contains no user-facing content after internal markup is removed."""
    return not strip_internal_blocks(text)


class StreamingInternalBlockStripper:
    """Stateful filter for internal markup that may span LLM token chunks."""

    def __init__(self) -> None:
        self._buf = ""
        self._skipping: str | None = None

    def feed(self, chunk: str) -> str:
        if not chunk:
            return ""
        self._buf += chunk
        out: list[str] = []

        while self._buf:
            lower = self._buf.lower()
            if self._skipping:
                closing_tag = f"</{self._skipping}>"
                close_at = lower.find(closing_tag)
                if close_at == -1:
                    keep = self._partial_suffix_length(lower, closing_tag)
                    self._buf = self._buf[-keep:] if keep else ""
                    break
                self._buf = self._buf[close_at + len(closing_tag) :]
                self._skipping = None
                continue

            openings = [
                (lower.find(f"<{tag}>"), tag)
                for tag in _INTERNAL_BLOCK_TAGS
                if lower.find(f"<{tag}>") != -1
            ]
            if not openings:
                emit, self._buf = self._split_partial_suffix(self._buf)
                if emit:
                    out.append(emit)
                break

            open_at, tag = min(openings)
            if open_at > 0:
                out.append(self._buf[:open_at])
            self._buf = self._buf[open_at + len(tag) + 2 :]
            self._skipping = tag

        return "".join(out)

    @staticmethod
    def _split_partial_suffix(buf: str) -> tuple[str, str]:
        lower = buf.lower()
        for suffix in _PARTIAL_OPEN_TAG_SUFFIXES:
            if lower.endswith(suffix):
                return buf[: -len(suffix)], suffix
        return buf, ""

    @staticmethod
    def _partial_suffix_length(buf: str, tag: str) -> int:
        for length in range(min(len(buf), len(tag) - 1), 0, -1):
            if buf.endswith(tag[:length]):
                return length
        return 0

    def flush(self) -> str:
        if self._skipping:
            self._buf = ""
            self._skipping = None
            return ""
        emit, self._buf = self._split_partial_suffix(self._buf)
        self._buf = ""
        return emit
