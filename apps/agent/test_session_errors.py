import asyncio
import json
from types import SimpleNamespace as NS
import unittest
from unittest.mock import AsyncMock
from session_errors import public_error_code, attach_session_error_reporting


class SessionErrorsTest(unittest.IsolatedAsyncioTestCase):
    def event(self, kind="llm_error", error=None, recoverable=False):
        return NS(error=NS(type=kind, error=error or RuntimeError("private provider detail"), recoverable=recoverable))

    def test_nested_permission_error_is_classified_without_disclosing_provider_details(self):
        denied = RuntimeError("AccessDeniedException: private ARN and prompt")
        wrapped = RuntimeError("SDK retry exhausted"); wrapped.__cause__ = denied
        self.assertEqual(public_error_code(self.event(error=wrapped, recoverable=True)), "AI_ACCESS_UNAVAILABLE")

    def test_transient_retries_do_not_raise_premature_error(self):
        self.assertIsNone(public_error_code(self.event(recoverable=True)))

    def test_all_terminal_provider_failures_have_safe_codes(self):
        for kind, expected in [("llm_error", "AI_RESPONSE_UNAVAILABLE"), ("stt_error", "SPEECH_INPUT_UNAVAILABLE"),
                               ("tts_error", "SPEECH_OUTPUT_UNAVAILABLE"), ("unknown", "VOICE_SERVICE_UNAVAILABLE")]:
            self.assertEqual(public_error_code(self.event(kind)), expected)

    async def test_sdk_event_delivers_reliable_safe_control_message(self):
        handlers = {}; session = NS(on=lambda event: lambda handler: handlers.setdefault(event, handler))
        room = NS(local_participant=NS(publish_data=AsyncMock()))
        attach_session_error_reporting(session, room); handlers["error"](self.event())
        await asyncio.sleep(0)
        args = room.local_participant.publish_data.call_args; payload = json.loads(args.args[0])
        self.assertEqual(payload["type"], "session_error")
        self.assertEqual(payload["code"], "AI_RESPONSE_UNAVAILABLE")
        self.assertNotIn("private", str(payload))
        self.assertEqual(args.kwargs, {"topic": "lk.control", "reliable": True})

    async def test_closed_room_does_not_cause_an_unhandled_background_exception(self):
        handlers = {}; session = NS(on=lambda e: lambda h: handlers.setdefault(e, h))
        room = NS(local_participant=NS(publish_data=AsyncMock(side_effect=RuntimeError("closed"))))
        attach_session_error_reporting(session, room); handlers["error"](self.event())
        await asyncio.sleep(0)


if __name__ == '__main__': unittest.main()
