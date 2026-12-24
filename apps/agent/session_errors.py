"""Publish safe terminal voice failures without sending provider details to learners."""
import asyncio
import json
import logging
import time

logger = logging.getLogger(__name__)


def public_error_code(event):
    detail = getattr(event, "error", event)
    kind = getattr(detail, "type", "")
    current = getattr(detail, "error", detail)
    denied = False
    seen = set()
    for _ in range(10):
        if current is None or id(current) in seen:
            break
        seen.add(id(current))
        response = getattr(current, "response", {})
        code = response.get("Error", {}).get("Code", "") if isinstance(response, dict) else ""
        # Inspect SDK chains locally; never send exception text, ARNs, prompts or credentials.
        denied |= code in {"AccessDeniedException", "UnauthorizedException", "UnrecognizedClientException", "ExpiredTokenException"}
        denied |= "AccessDeniedException" in str(current)
        current = getattr(current, "__cause__", None) or getattr(current, "__context__", None)
    if kind == "llm_error" and denied:
        return "AI_ACCESS_UNAVAILABLE"
    if getattr(detail, "recoverable", False):
        return None
    return {"llm_error": "AI_RESPONSE_UNAVAILABLE", "stt_error": "SPEECH_INPUT_UNAVAILABLE",
            "tts_error": "SPEECH_OUTPUT_UNAVAILABLE"}.get(kind, "VOICE_SERVICE_UNAVAILABLE")


async def publish_session_error(room, code):
    """Deliver one public failure code (never provider detail) to the learner's client."""
    try:
        await room.local_participant.publish_data(json.dumps({
            "type": "session_error", "code": code, "timestamp": int(time.time() * 1000),
        }).encode(), topic="lk.control", reliable=True)
    except Exception:
        logger.warning("Could not deliver session error notification (%s)", code)


def attach_session_error_reporting(session, room):
    """Observe SDK failures; do not modify microphone or conversation state."""
    tasks = set()

    async def publish(code):
        await publish_session_error(room, code)

    @session.on("error")
    def on_error(event):
        code = public_error_code(event)
        if code:
            logger.warning("Voice service failure reported to learner: %s", code)
            task = asyncio.create_task(publish(code))
            tasks.add(task)
            task.add_done_callback(tasks.discard)

    return on_error
