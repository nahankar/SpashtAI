"""Elevate recognizer recovery through the actual CoachingAgent node and the real LiveKit AWS plugin."""
import asyncio
import os
import time
import unittest
from unittest.mock import AsyncMock, Mock, patch

with patch.dict(os.environ, {"SIGNAL_API_INPROCESS": "0"}):
    import main

from livekit.agents import AgentSession, stt
from livekit.agents.voice.agent import ModelSettings

import recognition_supervisor as rs
import test_recognition_supervisor as harness
from elevate_recognition import ElevateRecognition, supervision_applies
from recognition_supervisor import RecognizerWatch


class SupervisionScopeTests(unittest.TestCase):
    def test_only_streaming_transcribe_on_the_effective_pipeline_is_supervised(self):
        self.assertTrue(supervision_applies("pipeline-bedrock", "transcribe"))
        self.assertFalse(supervision_applies("pipeline-bedrock", "whisper"))    # batch: no partials to watch
        self.assertFalse(supervision_applies("nova-sonic", "transcribe"))       # requested pipeline fell back
        self.assertFalse(supervision_applies("pipeline-premium", "whisper"))

    def test_issues_build_one_integrity_note_per_user_turn_and_drive_the_session_state(self):
        states, turn = [], {"index": 3}
        recognition = ElevateRecognition(turn_index=lambda: turn["index"], publish_state=states.append)
        recognition.on_issue("restarted", {"reason": "no_result_while_speaking", "replayedSeconds": 2.0, "lostSeconds": 0.0})
        recognition.on_issue("restarted", {"reason": "stream_ended", "replayedSeconds": 1.5, "lostSeconds": 4.2})
        recognition.on_issue("unavailable", {"reason": "stream_ended"})
        turn["index"] = 4
        recognition.on_issue("recovered", {})
        self.assertEqual(recognition.note(3), {"restarts": 2, "replayedSeconds": 3.5, "lostSeconds": 4.2,
                                               "unavailable": True, "recovered": False})
        self.assertEqual(recognition.note(4)["recovered"], True)
        self.assertIsNone(recognition.note(1))
        self.assertEqual(states, ["recovering", "ready"])


class ElevateRealPluginTests(harness.RealPluginHarness):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.coach = main.CoachingAgent(instructions="Offline test", pacing_tracker=Mock(),
                                        voice_backend="pipeline-bedrock", stt_provider="transcribe")
        activity = self.agent._get_activity_or_raise()
        self.coach._get_activity_or_raise = lambda: activity
        self.states, self.turn = [], {"index": 1}

    async def converse(self, script, *, fault=None, leave_after_restart=None, turn_per_final=True, watch=None, settle=1.0):
        recognition = ElevateRecognition(turn_index=lambda: self.turn["index"], publish_state=self.states.append,
                                         watch=watch or RecognizerWatch(stall=harness.STALL, min_voiced=harness.MIN_VOICED), fault=fault)
        original = recognition.on_issue

        def on_issue(kind, detail):
            self.issues.append((kind, detail))
            if kind == "restarted":
                self.restarted.set()
            original(kind, detail)

        recognition.on_issue = on_issue
        self.coach.supervise_recognition(recognition)
        done = asyncio.Event()

        async def consume():
            async for event in self.coach.stt_node(self.speak(script, recognition.watch, done), ModelSettings()):
                if event.type == stt.SpeechEventType.FINAL_TRANSCRIPT:
                    self.finals.append((event.alternatives[0].text, {}))
                    self.turn["index"] += turn_per_final

        consumer = asyncio.create_task(consume())
        if leave_after_restart is not None:
            await asyncio.wait_for(self.restarted.wait(), 10)
            await asyncio.sleep(leave_after_restart)
        else:
            await asyncio.wait_for(done.wait(), 30)
            await asyncio.sleep(settle)
        left = time.monotonic()
        consumer.cancel()
        await asyncio.gather(consumer, return_exceptions=True)
        return recognition, time.monotonic() - left

    async def test_elevate_resumes_after_stream_completed_with_a_new_evidence_epoch_per_stream(self):
        self.fake.plan.append(.9)
        recognition, _ = await self.converse(harness.TWO_UTTERANCES)
        self.assertEqual(self.texts(), ["w1 w2", "w3 w4 w5"])
        self.assertEqual([session.heard for session in self.fake.sessions], [[1, 2], [3, 4, 5]])
        self.assertEqual(self.kinds(), ["restarted"])
        self.assertEqual(recognition.note(2)["restarts"], 1)     # the turn the recovered speech belongs to
        self.assertEqual(self.states, [])                        # a silent restart changes nothing on screen
        evidence = self.coach._live_word_evidence.for_turns([{"role": "user", "text": "w1 w2"}, {"role": "user", "text": "w3 w4 w5"}])
        self.assertEqual([item["state"] for item in evidence], ["source_only", "source_only"])
        self.assertEqual([item["epoch"] for item in evidence], [1, 2])
        # Each stream's envelope is measured on the audio sent to it, the replay included.
        self.assertEqual([clock["epoch"] for clock in self.coach._stream_clocks.export()], [1, 2])
        self.assertEqual(rs.stuck_teardowns(), 0)

    async def test_transcribe_no_audio_timeout_neither_closes_the_session_nor_loses_later_speech(self):
        # KLSVDIT production (December): Elevate sessions closed on this provider error under the SDK's policy.
        session = AgentSession(stt=self.stt)
        self.stt.on("error", session._on_error)
        self.fake.plan.append(("error", .9))
        with patch.object(session, "_aclose_impl", new_callable=AsyncMock) as close:
            recognition, _ = await self.converse(harness.TWO_UTTERANCES)
            await asyncio.sleep(0)
            self.assertIsNone(session._closing_task)
            close.assert_not_called()
        self.assertEqual(self.texts(), ["w1 w2", "w3 w4 w5"])
        self.assertEqual(self.fake.sessions[1].heard, [3, 4, 5])
        self.assertEqual(self.kinds(), ["restarted"])
        self.assertEqual(self.issues[0][1]["reason"], "stream_error:BadRequestException")
        self.assertEqual(self.issues[0][1]["lostSeconds"], 0.0)
        self.assertEqual([(type(error.error).__name__, error.recoverable) for error in self.session_errors],
                         [("BadRequestException", True)])
        self.assertEqual(sum(note["restarts"] for note in recognition.integrity.values()), 1)

    async def test_no_audio_probe_engages_a_real_15_second_input_gap_at_the_installed_plugin_boundary(self):
        # Offline network peer enforces AWS's inactivity period from actual input arrival.
        # Unlike the older error-after-N-audio test, this cannot pass while frames keep flowing.
        session = AgentSession(stt=self.stt)
        self.stt.on("error", session._on_error)
        self.fake.plan.append(("idle", 15.0))
        with patch.object(session, "_aclose_impl", new_callable=AsyncMock) as close:
            await self.converse([(1, .3), (2, .3), (0, 18.0), (3, .3), (4, .3), (0, .6)],
                                fault="no-audio-once", watch=RecognizerWatch(), settle=9.0)
            self.assertIsNone(session._closing_task)
            close.assert_not_called()
        self.assertGreaterEqual(self.fake.sessions[0].input_gap, 15.0)
        self.assertEqual(self.texts(), ["w1 w2", "w3 w4"])
        self.assertEqual(self.kinds(), ["restarted"])
        self.assertEqual(self.issues[0][1]["reason"], "stream_error:BadRequestException")
        self.assertEqual([error.recoverable for error in self.session_errors], [True])

    async def test_a_possibly_replayed_word_tail_is_kept_in_transcript_and_evidence_and_noted(self):
        # One user turn; the first stream ends its last word early, so the replay carries that word's tail. Sound
        # running on past the replay start is equally a new word said without a pause, so nothing is removed.
        self.fake.plan.append(("early", .2, .9))
        recognition, _ = await self.converse(harness.TWO_UTTERANCES, turn_per_final=False)
        self.assertEqual(self.fake.sessions[1].heard, [2, 3, 4, 5])
        self.assertEqual(self.texts(), ["w1 w2", "w2", "w3 w4 w5"])
        self.assertTrue(recognition.note(1)["boundaryUnverified"])
        evidence = self.coach._live_word_evidence.for_turns(
            [{"role": "user", "text": "w1 w2"}, {"role": "user", "text": "w2"}, {"role": "user", "text": "w3 w4 w5"}])
        self.assertEqual([item["state"] for item in evidence], ["source_only"] * 3)

    async def test_a_replay_starting_in_a_pause_is_not_noted(self):
        self.fake.plan.append(.9)
        recognition, _ = await self.converse(harness.TWO_UTTERANCES, turn_per_final=False)
        self.assertEqual(self.texts(), ["w1 w2", "w3 w4 w5"])
        self.assertNotIn("boundaryUnverified", recognition.note(1))

    async def test_a_repetition_the_audio_cannot_settle_is_kept_and_noted(self):
        self.fake.plan.append(("early", .2, .9))
        recognition, _ = await self.converse([(1, .3), (2, .3), (harness.NOISE, .6), (0, .6), (3, .3), (0, .6)],
                                             turn_per_final=False)
        self.assertEqual(self.texts(), ["w1 w2", "w2", "w3"])
        self.assertTrue(recognition.note(1)["boundaryUnverified"])

    async def test_repeated_failures_show_recovering_then_ready(self):
        self.fake.plan.extend([.9, "deaf", "deaf"])
        recognition, _ = await self.converse(harness.TWO_UTTERANCES + [(0, 7.0)])
        self.assertEqual(self.texts(), ["w1 w2", "w3 w4 w5"])
        self.assertEqual(self.states, ["recovering", "ready"])
        self.assertTrue(recognition.note(2)["unavailable"])

    async def test_a_local_fault_hides_results_from_evidence_as_well_as_the_transcript(self):
        await self.converse(harness.TWO_UTTERANCES, fault="stream-completed")
        self.assertEqual(self.texts(), ["w1 w2", "w3 w4 w5"])
        evidence = self.coach._live_word_evidence.for_turns([{"role": "user", "text": "w1 w2"}, {"role": "user", "text": "w3 w4 w5"}])
        self.assertEqual([item["state"] for item in evidence], ["source_only", "source_only"])

    async def test_leaving_during_recovery_closes_promptly(self):
        self.fake.plan.extend([.9, .2])
        _, took = await self.converse(harness.TWO_UTTERANCES, leave_after_restart=.05)
        self.assertLess(took, rs.TEARDOWN_SECONDS * (rs.TEARDOWN_ROUNDS + 2) + .5)


if __name__ == "__main__":
    unittest.main()
