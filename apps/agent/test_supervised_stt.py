import time
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from livekit.agents import AgentSession
from livekit.agents.stt import STTError
from livekit.plugins import aws
from aws_sdk_transcribe_streaming.models import BadRequestException
from supervised_stt import keep_session_through_provider_errors


class SupervisedSttTests(unittest.IsolatedAsyncioTestCase):
    async def test_sdk_provider_error_does_not_close_supervised_session(self):
        provider = aws.STT(region="us-east-1")
        session = AgentSession(stt=provider)
        provider.on("error", session._on_error)
        agent = SimpleNamespace(_get_activity_or_raise=lambda: SimpleNamespace(stt=provider))
        error = STTError(timestamp=time.time(), label=provider.label,
                         error=BadRequestException(message="The request signature we calculated does not match"),
                         recoverable=False)
        # Exercise the actual SDK session error policy, without starting media.
        with patch.object(session, "_aclose_impl", new_callable=AsyncMock) as close:
            keep_session_through_provider_errors(agent)
            keep_session_through_provider_errors(agent)  # idempotent across questions
            received = []
            provider.on("error", received.append)
            provider.emit("error", error)
            self.assertIsNone(session._closing_task)
            close.assert_not_called()
            self.assertTrue(received[0].recoverable)
            self.assertIs(received[0].error, error.error)
            self.assertFalse(error.recoverable)  # do not mutate the provider's event
        await provider.aclose()

    async def test_unsupervised_provider_keeps_existing_fatal_error_policy(self):
        provider = aws.STT(region="us-east-1")
        session = AgentSession(stt=provider)
        provider.on("error", session._on_error)
        with patch.object(session, "_aclose_impl", new_callable=AsyncMock) as close:
            provider.emit("error", STTError(timestamp=time.time(), label=provider.label,
                          error=RuntimeError("provider failed"), recoverable=False))
            task = session._closing_task
            self.assertIsNotNone(task)
            await task
            close.assert_awaited_once()
        await provider.aclose()


if __name__ == "__main__":
    unittest.main()
