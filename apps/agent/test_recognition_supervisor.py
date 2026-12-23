"""Recognizer recovery against the real LiveKit AWS plugin (livekit-plugins-aws) and smithy's bounded event buffer.

Only the network is replaced. Each fake Transcribe session reads the plugin's real event publisher and recognises
marker audio (one marker value per word); its request-body writer can die with AWS_ERROR_HTTP_STREAM_HAS_COMPLETED
after a set amount of audio, as awscrt's does, while the response stream ends. The plugin's audio sender then
blocks on the full buffer, results stop without an error, and closing the stream needs repeated cancellation.
"""
import asyncio
import struct
import time
import unittest
from collections import deque
from types import SimpleNamespace
from unittest import mock
from unittest.mock import AsyncMock
from uuid import uuid4

from aws_sdk_transcribe_streaming.models import (
    Alternative, BadRequestException, Item, Result, Transcript, TranscriptEvent, TranscriptResultStreamTranscriptEvent,
)
from livekit import rtc
from livekit.agents import DEFAULT_API_CONNECT_OPTIONS, Agent, stt
from livekit.agents.voice.agent import ModelSettings
from livekit.agents.voice.io import TimedString
from livekit.plugins import aws
from smithy_aws_event_stream.aio import AWSEventPublisher
from smithy_core.aio.types import AsyncBytesProvider
from smithy_json import JSONCodec

import recognition_supervisor as rs
from interview_capture import CaptureUnavailable, InterviewCapture
from recognition_supervisor import (
    ProviderClock, RecognizerWatch, ReplayBoundary, StreamTimeline, keep_session_through_provider_errors,
    recognized, supervise_recognizer,
)

RATE = 16000
FRAME = .02
FINAL_SILENCE = .25   # the fake recogniser finalises an utterance after this much silence
PARTIAL_EVERY = .1    # and updates its partial result this often while a word is spoken
NOISE = 9             # marker audio the recogniser treats as non-speech (a cough)
STALL, MIN_VOICED, TEARDOWN = .6, .2, .3
TIMING_TOLERANCE = .1


def frame(marker: int) -> rtc.AudioFrame:
    samples = int(RATE * FRAME)
    return rtc.AudioFrame(struct.pack("<h", marker * 1000) * samples, RATE, 1, samples)


def payload(message: bytes) -> bytes:
    total, headers = struct.unpack(">II", message[:8])
    return message[12 + headers: total - 4]


class FakeSession:
    """One Transcribe HTTP/2 session. `mode`: None healthy; a number: the stream completes after that many seconds
    of audio (the writer dies, the response ends); 'deaf': audio is consumed, nothing is returned; 'partials':
    words are returned as partials only; ('error', seconds): after that much audio the response stream raises
    Transcribe's inactivity BadRequestException and later audio is ignored; ('prefix', n): the first n words are
    finalised as their own segment when the next word begins, then nothing more is returned (('prefix', n, shift)
    also places that final's last word end early, as below); ('early', shift, seconds): each final places its last
    word's end `shift` seconds before that word's audio ends (as observed for "roles"), and the stream completes
    after `seconds` of audio."""

    def __init__(self, mode):
        self.mode = mode
        early = isinstance(mode, tuple) and mode[0] == "early"
        self.early = mode[1] if early else (mode[2] if isinstance(mode, tuple) and mode[0] == "prefix" and len(mode) > 2 else 0.0)
        self.dies = mode if isinstance(mode, float) else (mode[2] if early else None)
        self.provider = AsyncBytesProvider()   # smithy's default bound (16 chunks), as in awscrt
        self.input_stream = AWSEventPublisher(payload_codec=JSONCodec(), async_writer=self.provider)
        self.output: asyncio.Queue = asyncio.Queue()
        self.audio = 0.0
        self.heard: list[int] = []             # word markers that reached this session
        self.completed = False
        self.prefix = mode[1] if isinstance(mode, tuple) and mode[0] == "prefix" else None
        self.input_gap = 0.0
        self.writer = asyncio.create_task(self._write())
        self.writer.add_done_callback(lambda task: task.cancelled() or task.exception())

    async def await_output(self):
        async def events():
            while (event := await self.output.get()) is not None:
                if isinstance(event, BaseException):
                    raise event
                yield event
        return None, events()

    def _result(self, words, partial):
        if self.mode == "deaf" or (self.mode == "partials" and not partial) or (self.prefix and self.completed):
            return
        if self.early and not partial:
            marker, start, end = words[-1]
            words = words[:-1] + [(marker, start, max(start + FRAME, end - self.early))]
        items = [Item(start_time=start, end_time=end, type="pronunciation", content=f"w{marker}", confidence=.9)
                 for marker, start, end in words]
        result = Result(result_id="r", start_time=words[0][1], end_time=words[-1][2], is_partial=partial,
                        alternatives=[Alternative(transcript=" ".join(item.content for item in items), items=items)])
        self.output.put_nowait(TranscriptResultStreamTranscriptEvent(value=TranscriptEvent(transcript=Transcript(results=[result]))))

    async def _write(self):
        words, current, silence = [], None, 0.0
        async def messages():
            source = self.provider.__aiter__()
            while True:
                started = time.monotonic()
                try:
                    if isinstance(self.mode, tuple) and self.mode[0] == "idle" and not self.completed:
                        pending = asyncio.create_task(anext(source))
                        try:
                            if not (await asyncio.wait({pending}, timeout=self.mode[1]))[0]:
                                self.input_gap = time.monotonic() - started
                                self.completed = True
                                self.output.put_nowait(BadRequestException(
                                    message="Your request timed out because no new audio was received for 15 seconds."))
                            # Keep draining the request body, including SDK cleanup's empty frame.
                            message = await pending
                        finally:
                            pending.cancel()
                            await asyncio.gather(pending, return_exceptions=True)
                    else:
                        message = await anext(source)
                except StopAsyncIteration:
                    return
                yield message
        try:
            async for message in messages():
                if self.dies is not None and self.audio >= self.dies:
                    self.completed = True
                    raise RuntimeError("AWS_ERROR_HTTP_STREAM_HAS_COMPLETED: Stream already completed or cancelled")
                if isinstance(self.mode, tuple) and self.mode[0] == "error" and self.audio >= self.mode[1]:
                    if not self.completed:
                        self.completed = True
                        self.output.put_nowait(BadRequestException(
                            message="Your request timed out because no new audio was received for 15 seconds."))
                    continue
                audio = payload(message)
                if not audio:
                    break
                marker = struct.unpack_from("<h", audio)[0] // 1000
                start = self.audio
                self.audio += len(audio) / (2 * RATE)
                if marker and marker != NOISE:
                    silence = 0.0
                    if current and current[0] == marker:
                        current[2] = self.audio
                        if round((self.audio - current[1]) / FRAME) % round(PARTIAL_EVERY / FRAME) == 0:
                            self._result(words + [tuple(current)], partial=True)
                    else:
                        if current:
                            words.append(tuple(current))
                        if self.prefix and len(words) == self.prefix and not self.completed:
                            self._result(words, partial=False)
                            self.completed, words = True, []
                        current = [marker, start, self.audio]
                        self.heard.append(marker)
                        self._result(words + [tuple(current)], partial=True)
                    continue
                if current:
                    words.append(tuple(current))
                    current = None
                silence += self.audio - start
                if words and silence >= FINAL_SILENCE:
                    self._result(words, partial=False)
                    words = []
        finally:
            self.output.put_nowait(None)


class FakeTranscribe:
    """Stands in for TranscribeStreamingClient: sessions follow `plan` in order (then healthy)."""

    def __init__(self, plan=()):
        self.plan = deque(plan)
        self.sessions: list[FakeSession] = []

    async def start_stream_transcription(self, input):
        mode = self.plan.popleft() if self.plan else None
        if isinstance(mode, BaseException):
            raise mode
        session = FakeSession(mode)
        self.sessions.append(session)
        return session

    async def release(self):
        """Unblock everything the plugin left waiting on a dead session's buffer."""
        for session in self.sessions:
            await session.provider.close(flush=False)
            session.writer.cancel()


class RealPluginHarness(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.fake = FakeTranscribe()
        patcher = mock.patch("livekit.plugins.aws.stt.TranscribeStreamingClient", lambda config: self.fake)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.stt = aws.STT(region="us-east-1", sample_rate=RATE)
        session = SimpleNamespace(conn_options=SimpleNamespace(stt_conn_options=DEFAULT_API_CONNECT_OPTIONS),
                                  _recorder_io=None, _started_at=time.time() - 30)
        activity = SimpleNamespace(stt=self.stt, vad=None, _audio_recognition=None, session=session)
        self.agent = SimpleNamespace(_get_activity_or_raise=lambda: activity)
        self.session_errors: list = []   # what AgentSession would receive; an unrecoverable one closes it
        self.stt.on("error", self.session_errors.append)
        self.issues: list = []
        self.finals: list = []
        self.pending_after: list = []   # (final text, whether the capture still had an unresolved partial)
        self.lag = None
        self.delivered: list = []       # (event type, text) of every result as the session receives it
        self.outcomes: list = []        # replay-boundary outcomes
        self.spoken: dict = {}
        self.restarted = asyncio.Event()
        self.loop_errors: list = []
        asyncio.get_running_loop().set_exception_handler(lambda loop, context: self.loop_errors.append(context))

    async def asyncTearDown(self):
        await self.fake.release()
        current = asyncio.current_task()
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline and any(not task.done() for task in asyncio.all_tasks() if task is not current):
            await asyncio.sleep(.02)
        leftover = [task for task in asyncio.all_tasks() if task is not current and not task.done()]
        self.assertEqual(leftover, [])
        self.assertEqual(self.loop_errors, [])

    def open_stream(self, frames):
        return Agent.default.stt_node(self.agent, frames, ModelSettings())

    async def speak(self, script, watch, done=None):
        """Real-time marker audio with voice activity. Script items: (marker, seconds) for a word, (0, seconds)
        for silence, (NOISE, seconds) for a short non-speech sound, ('mute', seconds) for no audio at all."""
        started, at, speaking = time.time(), 0.0, False
        for kind, seconds in script:
            voiced = kind not in (0, "mute")
            if voiced and not speaking:
                watch.speech_started(started + at)
                speaking = True
            elif not voiced and speaking:
                watch.speech_ended(started + at)
                speaking = False
            if kind == "mute":
                at += seconds
                await asyncio.sleep(max(0.0, started + at - time.time()))
                continue
            for _ in range(round(seconds / FRAME)):
                if voiced and kind != NOISE:
                    span = self.spoken.setdefault(kind, [started + at, started + at])
                at += FRAME
                # Network delay: from `lag[0]` seconds into the answer, frames reach the agent `lag[1]` s late.
                late = self.lag[1] if self.lag is not None and at > self.lag[0] else 0.0
                await asyncio.sleep(max(0.0, started + at + late - time.time()))
                if voiced and kind != NOISE:
                    span[1] = started + at
                yield frame(kind if kind != "mute" else 0)
        if speaking:
            watch.speech_ended(started + at)
        if done is not None:
            done.set()

    async def recognise(self, script, *, settle=1.0, leave_after_restart=None, watch=None, capture=None, fault=None):
        """Run one supervised answer to the end of `script` (plus `settle`), or leave `leave_after_restart`
        seconds after the first restart. Returns how long leaving took. With `capture`, an InterviewCapture is
        fed as interview_voice feeds it: voice activity, every timed result and each restart."""
        watch = watch or RecognizerWatch(stall=STALL, min_voiced=MIN_VOICED)
        keep_session_through_provider_errors(self.agent)
        results = ReplayBoundary(label="test", on_outcome=self.outcomes.append)
        done = asyncio.Event()
        voice = watch if capture is None else SimpleNamespace(
            speech_started=lambda at: (watch.speech_started(at), capture.observe_speech_start(at)),
            speech_ended=lambda at: (watch.speech_ended(at), capture.observe_speech_end(at)))

        def on_issue(kind, detail):
            self.issues.append((kind, detail))
            if kind == "restarted":
                self.restarted.set()
                if capture is not None:
                    capture.recognizer_restarted()

        async def consume():
            open_stream = rs.inject_stt_fault(self.open_stream, fault) if fault else self.open_stream
            async for event in supervise_recognizer(
                    self.speak(script, voice, done), results.wrap(open_stream), watch, results.opened,
                    poll=.02, on_issue=on_issue, on_stream=results.streamed, on_replay=results.replaying,
                    label="test", teardown=TEARDOWN):
                if (result := recognized(event)) is None:
                    continue
                self.delivered.append((event.type, event.alternatives[0].text))
                watch.result(result.final, result.covered_until)
                if capture is not None:
                    capture.observe_provider_transcript(result.text, result.final, **result.timing)
                if result.final and result.has_words:
                    self.finals.append((result.text, result.timing))
                    if capture is not None:
                        self.pending_after.append((result.text, capture.pending_interim))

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
        return time.monotonic() - left

    def texts(self):
        return [text for text, _ in self.finals]

    def assert_timed(self, text, first, last):
        timing = dict(self.finals)[text]
        self.assertAlmostEqual(timing["start"], self.spoken[first][0], delta=TIMING_TOLERANCE)
        self.assertAlmostEqual(timing["word_end"], self.spoken[last][1], delta=TIMING_TOLERANCE)

    def kinds(self):
        return [kind for kind, _ in self.issues]


TWO_UTTERANCES = [(1, .3), (2, .3), (0, .6), (3, .3), (4, .3), (5, .3), (0, .6)]


class StreamCompletedRootCauseTests(RealPluginHarness):
    async def test_stream_completed_stops_results_silently_and_one_cancellation_cannot_close_it(self):
        self.fake.plan.append(.7)
        events = self.open_stream(self.speak([(1, .3), (0, .5), (2, .6)], RecognizerWatch())).__aiter__()
        upcoming = asyncio.ensure_future(anext(events))
        seen = []
        while (await asyncio.wait({upcoming}, timeout=2.0))[0]:
            seen.append(upcoming.result().type)
            upcoming = asyncio.ensure_future(anext(events))
        session = self.fake.sessions[0]
        self.assertTrue(session.completed)
        self.assertIn(stt.SpeechEventType.FINAL_TRANSCRIPT, seen)
        self.assertEqual(session.heard, [1])                 # the second word never reached the recogniser
        self.assertFalse(upcoming.done())                    # no error, no end: results just stop
        self.assertEqual(len(session.provider._data), 16)   # the plugin's sender is blocked on the full buffer
        upcoming.cancel()
        self.assertFalse((await asyncio.wait({upcoming}, timeout=1.0))[0])  # closing hangs in plugin cleanup
        upcoming.cancel()
        self.assertTrue((await asyncio.wait({upcoming}, timeout=1.0))[0])

    async def test_transcribe_inactivity_timeout_escapes_the_plugin_retry_and_would_close_the_session(self):
        self.fake.plan.append(("error", .4))
        with self.assertRaises(BadRequestException):
            async for _ in self.open_stream(self.speak([(1, .3), (0, .6)], RecognizerWatch())):
                pass
        self.assertEqual([error.recoverable for error in self.session_errors], [False])


class RealPluginRecoveryTests(RealPluginHarness):
    async def test_recognition_resumes_after_stream_completed_without_duplicates_and_with_true_timing(self):
        self.fake.plan.append(.9)
        await self.recognise(TWO_UTTERANCES)
        self.assertEqual(self.texts(), ["w1 w2", "w3 w4 w5"])
        self.assertEqual(self.fake.sessions[1].heard, [3, 4, 5])   # replay starts after the committed words
        self.assert_timed("w1 w2", 1, 2)
        self.assert_timed("w3 w4 w5", 3, 5)
        self.assertEqual(self.kinds(), ["restarted"])   # 'recovered' follows only a reported 'unavailable'
        self.assertEqual(self.issues[0][1]["reason"], "no_result_while_speaking")
        self.assertEqual(self.issues[0][1]["lostSeconds"], 0.0)
        self.assertEqual(rs.stuck_teardowns(), 0)

    async def test_voiced_input_with_no_results_is_replayed(self):
        self.fake.plan.append("deaf")
        await self.recognise([(1, .3), (2, .3), (0, .8)])
        self.assertEqual(self.texts(), ["w1 w2"])
        self.assertEqual(self.fake.sessions[1].heard, [1, 2])
        self.assert_timed("w1 w2", 1, 2)
        self.assertEqual(self.kinds(), ["restarted"])

    async def test_partials_that_never_finalise_are_replayed_once(self):
        self.fake.plan.append("partials")
        await self.recognise([(1, .3), (2, .3), (0, 1.2)])
        self.assertEqual(self.texts(), ["w1 w2"])
        self.assert_timed("w1 w2", 1, 2)
        self.assertEqual(self.kinds(), ["restarted"])

    async def test_explicit_provider_error_is_retried(self):
        self.fake.plan.append(RuntimeError("provider refused"))
        await self.recognise([(0, .3), (1, .3), (2, .3), (0, .6)])
        self.assertEqual(self.texts(), ["w1 w2"])
        self.assert_timed("w1 w2", 1, 2)
        self.assertEqual(self.issues[0], ("restarted", {"reason": "stream_error:RuntimeError", "replayedSeconds": 0.0, "lostSeconds": 0.0}))
        self.assertEqual([error.recoverable for error in self.session_errors], [True])

    async def test_provider_error_mid_answer_keeps_the_session_and_resumes_after_the_committed_words(self):
        self.fake.plan.append(("error", .9))
        await self.recognise(TWO_UTTERANCES)
        self.assertEqual(self.texts(), ["w1 w2", "w3 w4 w5"])
        self.assertEqual(self.fake.sessions[1].heard, [3, 4, 5])
        self.assert_timed("w3 w4 w5", 3, 5)
        self.assertEqual(self.issues[0][1]["reason"], "stream_error:BadRequestException")
        self.assertEqual([error.recoverable for error in self.session_errors], [True])

    async def test_repeated_failures_report_unavailable_then_recover(self):
        self.fake.plan.extend([.9, "deaf", "deaf"])
        await self.recognise(TWO_UTTERANCES + [(0, 2.0)], settle=5.0)
        self.assertEqual(self.texts(), ["w1 w2", "w3 w4 w5"])
        self.assert_timed("w3 w4 w5", 3, 5)
        self.assertEqual(self.kinds(), ["restarted", "restarted", "unavailable", "restarted", "recovered"])
        self.assertEqual(len(self.fake.sessions), 4)

    async def test_long_silence_short_noise_and_mute_never_restart_and_keep_timing(self):
        await self.recognise([(1, .3), (0, 1.5), (NOISE, .1), (0, 1.5), ("mute", 1.5), (2, .3), (0, .6)])
        self.assertEqual(self.texts(), ["w1", "w2"])
        self.assert_timed("w1", 1, 1)
        self.assert_timed("w2", 2, 2)   # after a gap with no audio sent, not shifted by the mute
        self.assertEqual(self.issues, [])
        self.assertEqual(len(self.fake.sessions), 1)

    async def test_replay_after_mute_keeps_each_word_at_its_spoken_time(self):
        self.fake.plan.append(.9)
        await self.recognise([(1, .3), (2, .3), (0, .6), ("mute", 1.0), (3, .3), (4, .3), (0, .6)])
        self.assertEqual(self.texts(), ["w1 w2", "w3 w4"])
        self.assert_timed("w3 w4", 3, 4)

    async def test_leaving_during_recovery_closes_promptly(self):
        self.fake.plan.extend([.9, .2])
        took = await self.recognise(TWO_UTTERANCES, leave_after_restart=.05)
        self.assertLess(took, TEARDOWN * (rs.TEARDOWN_ROUNDS + 2) + .5)
        self.assertEqual(self.kinds(), ["restarted"])

    async def test_no_audio_is_replayed_into_the_next_answer(self):
        self.fake.plan.append(.9)
        await self.recognise([(1, .3), (2, .3), (0, .6), (3, .3)], settle=.1)   # answer ends before recovery
        answer_one = len(self.fake.sessions)
        self.restarted.clear()
        await self.recognise([(6, .3), (0, .6)])
        self.assertEqual([session.heard for session in self.fake.sessions[answer_one:]], [[6]])
        self.assertEqual(self.texts(), ["w1 w2", "w6"])
        self.assert_timed("w6", 6, 6)


FOUR_WORDS = [(1, .3), (2, .3), (3, .3), (4, .3)]


class CaptureHarness(RealPluginHarness):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.sent = []

        async def send(path, body):
            self.sent.append((path, body.copy()))
            return {"id": body.get("id", "chunk")}
        self.capture = InterviewCapture(
            {"nextTurnIndex": 0, "segmentId": "segment-1", "attempt": {"id": "attempt-1", "status": "ASKED"}},
            send, AsyncMock(), settle=.05, max_barrier=.4, unresolved_wait=.1, vad_tail=.03, grace=.01, poll=.005)
        self.capture.accepting = self.capture.attached = True
        self.session = mock.Mock()
        self.session.user_state = "listening"

    def chunks(self):
        return [body["text"] for path, body in self.sent if path.endswith("/chunks")]


class SupervisorWithCaptureTests(CaptureHarness):
    """The supervisor, its watch and the Interview capture together: real replay, timed results, Finish."""

    async def test_partial_stall_probe_blocks_finish_before_repeated_recovery_then_saves_all_words(self):
        running = asyncio.create_task(self.recognise(FOUR_WORDS + [(0, 22.0)], capture=self.capture,
                                                    watch=RecognizerWatch(), fault="partial-stall-repeatedly"))
        try:
            async with asyncio.timeout(2):
                while not self.capture.pending_interim:
                    await asyncio.sleep(.01)
            self.assertEqual(self.finals, [])  # Fault engages before the first committed answer.
            with self.assertRaisesRegex(CaptureUnavailable, "TRANSCRIPT_PENDING"):
                await self.capture.drain(self.session, "FINISH", str(uuid4()))
            self.assertFalse(any(path.endswith("/receipts") for path, _ in self.sent))
            await running
            self.assertEqual(self.kinds().count("restarted"), 2)
            self.assertIn("unavailable", self.kinds())
            self.assertIn("recovered", self.kinds())
            self.assertTrue(all(detail["lostSeconds"] == 0 for kind, detail in self.issues if kind == "restarted"))
            self.assertFalse(self.capture.pending_interim)
            await self.capture.drain(self.session, "FINISH", str(uuid4()))
            self.assertEqual(self.chunks(), ["w1 w2 w3 w4"])
        finally:
            running.cancel()
            await asyncio.gather(running, return_exceptions=True)

    async def test_a_resegmented_replay_completes_the_abandoned_partial_before_finish_succeeds(self):
        # The stream dies inside 'w3'; the replacement finalises only 'w1 w2' and goes quiet, so the old partial's
        # tail (w3, and w4 spoken after it) stays owed: a second replacement resumes after 'w2' and covers it.
        self.fake.plan.extend([.9, ("prefix", 2)])
        await self.recognise(FOUR_WORDS + [(0, 2.5)], capture=self.capture)
        self.assertEqual(self.kinds(), ["restarted", "restarted"])
        self.assertEqual([session.heard for session in self.fake.sessions], [[1, 2, 3], [1, 2, 3, 4], [3, 4]])
        self.assertEqual(self.pending_after, [("w1 w2", True), ("w3 w4", False)])
        self.assert_timed("w1 w2", 1, 2)
        # The second replacement resumes just after the committed 'w2' (inside the gapless 'w3') and reaches 'w4'.
        timing = dict(self.finals)["w3 w4"]
        self.assertAlmostEqual(timing["start"], self.spoken[2][1] + rs.COMMITTED_MARGIN_SECONDS, delta=TIMING_TOLERANCE)
        self.assertAlmostEqual(timing["word_end"], self.spoken[4][1], delta=TIMING_TOLERANCE)
        ack = await self.capture.drain(self.session, "FINISH", str(uuid4()))
        self.assertEqual(ack["action"], "FINISH")
        self.assertEqual(self.chunks(), ["w1 w2", "w3 w4"])

    async def test_finish_stays_pending_while_the_recovered_tail_is_unrecognised(self):
        self.fake.plan.extend([.9, ("prefix", 2), "deaf", "deaf", "deaf"])
        await self.recognise(FOUR_WORDS + [(0, 1.0)], settle=1.2, capture=self.capture)
        self.assertEqual(self.kinds()[:2], ["restarted", "restarted"])
        self.assertEqual(self.texts(), ["w1 w2"])
        self.assertTrue(self.capture.pending_interim)
        with self.assertRaisesRegex(CaptureUnavailable, "TRANSCRIPT_PENDING"):
            await self.capture.drain(self.session, "FINISH", str(uuid4()))
        self.assertFalse(any(path.endswith("/receipts") for path, _ in self.sent))
        # Saving only the confirmed speech stays an explicit, recorded choice.
        await self.capture.drain(self.session, "FINISH", str(uuid4()), accept_unresolved=True)
        self.assertEqual(self.chunks(), ["w1 w2"])
        self.assertIn("UNCONFIRMED_ACCEPTED", [body.get("kind") for path, body in self.sent if path.endswith("/transcript-issues")])


class RecoveryFinishWindowTests(CaptureHarness):
    """Finish between a replacement's shorter final and anything that recognises the rest of its partial."""

    # The first stream hears audio but returns nothing (no partial to abandon); the replacement's partial reaches
    # 'w3', then it finalises 'w1 w2' early and completes.
    PLAN = ["deaf", ("prefix", 2, .2)]

    def receipts(self):
        return [body for path, body in self.sent if path.endswith("/receipts")]

    async def test_a_replacement_s_left_out_tail_blocks_finish_before_another_restart(self):
        self.fake.plan.extend(self.PLAN + ["deaf"])
        await self.recognise(FOUR_WORDS + [(0, .1)], settle=0.0, capture=self.capture)
        self.assertEqual(self.kinds(), ["restarted"])
        self.assertEqual(self.texts(), ["w1 w2"])
        self.assertEqual(self.pending_after, [("w1 w2", True)])
        self.assertTrue(self.capture.truncated)
        self.assertEqual(self.capture.abandoned_interims, [])
        with self.assertRaisesRegex(CaptureUnavailable, "TRANSCRIPT_PENDING"):
            await self.capture.drain(self.session, "FINISH", str(uuid4()))
        self.assertEqual(self.receipts(), [])
        self.assertTrue(self.capture.accepting)

    async def test_finish_succeeds_once_a_later_replacement_covers_the_tail(self):
        self.fake.plan.extend(self.PLAN)
        await self.recognise(FOUR_WORDS + [(0, 2.5)], capture=self.capture)
        self.assertEqual(self.kinds(), ["restarted", "restarted"])
        self.assertEqual(self.pending_after[0], ("w1 w2", True))
        self.assertFalse(self.capture.pending_interim)
        # The second replay begins inside 'w2' (the early end), so its words are kept with that boundary unverified.
        self.assertEqual(self.texts(), ["w1 w2", "w2 w3 w4"])
        self.assertEqual(self.outcomes, ["unverified"])
        self.assertAlmostEqual(dict(self.finals)["w2 w3 w4"]["word_end"], self.spoken[4][1], delta=TIMING_TOLERANCE)
        ack = await self.capture.drain(self.session, "FINISH", str(uuid4()))
        self.assertEqual(ack["action"], "FINISH")
        self.assertEqual(self.chunks(), ["w1 w2", "w2 w3 w4"])

    async def test_saving_without_the_tail_is_an_explicit_recorded_choice(self):
        self.fake.plan.extend(self.PLAN + ["deaf"])
        await self.recognise(FOUR_WORDS + [(0, .1)], settle=0.0, capture=self.capture)
        with self.assertRaisesRegex(CaptureUnavailable, "TRANSCRIPT_PENDING"):
            await self.capture.drain(self.session, "FINISH", str(uuid4()))
        self.assertEqual(self.receipts(), [])
        ack = await self.capture.drain(self.session, "FINISH", str(uuid4()), accept_unresolved=True)
        self.assertEqual(ack["action"], "FINISH")
        self.assertEqual(self.chunks(), ["w1 w2"])
        self.assertEqual([body["kind"] for path, body in self.sent if path.endswith("/transcript-issues")],
                         ["UNCONFIRMED_ACCEPTED"])


class ReplayBoundaryRealPluginTests(CaptureHarness):
    """Recovery resumes after the committed words. Where the replay may begin inside the last committed word, the
    replacement's results are kept and the boundary is reported unverified.

    These tests used to expect the replayed tail removed. That removal relied on sound running on past the replay
    start and a similar-looking first word, which equally describe a new word said without a pause ('to tea',
    'go go'): it deleted genuine speech, so a possible repetition now stays in the transcript and is reported."""

    async def test_an_early_provider_word_end_keeps_the_possible_repeat_and_reports_it(self):
        # Organization answer 4 (run 20261203-082806-c04e3f) saved "...previous roles.\nroles.\nBut I understand...":
        # the final placed the end of its last word before that word's audio ended, so the replay (from just after
        # that end) carried the word's tail and the replacement recognised it again.
        self.fake.plan.append(("early", .2, .9))
        await self.recognise(TWO_UTTERANCES, capture=self.capture)
        self.assertEqual(self.kinds(), ["restarted"])
        self.assertEqual(self.fake.sessions[1].heard, [2, 3, 4, 5])     # the fault engaged: w2's tail was replayed
        self.assertEqual(self.texts(), ["w1 w2", "w2", "w3 w4 w5"])
        self.assertEqual(self.outcomes, ["unverified"])
        self.assert_timed("w3 w4 w5", 3, 5)
        await self.capture.drain(self.session, "FINISH", str(uuid4()))
        self.assertEqual(self.chunks(), ["w1 w2", "w2", "w3 w4 w5"])

    async def test_delayed_delivery_does_not_resend_committed_audio_or_shift_its_timing(self):
        # Frames arriving late (within one contiguous run) used to be stamped with their arrival: the replay then
        # started inside the committed words and the replacement placed the same audio later than the first stream.
        self.lag = (.2, .2)
        self.fake.plan.append(.9)
        await self.recognise(TWO_UTTERANCES, capture=self.capture)
        self.assertEqual(self.kinds(), ["restarted"])
        self.assertEqual(self.fake.sessions[1].heard, [3, 4, 5])
        self.assertEqual(self.texts(), ["w1 w2", "w3 w4 w5"])
        self.assertEqual(self.outcomes, ["clear"])
        self.assert_timed("w1 w2", 1, 2)
        self.assert_timed("w3 w4 w5", 3, 5)

    async def test_the_same_word_said_again_just_after_the_boundary_is_kept(self):
        # 'w2' is committed when the next word begins; it is said again after a 0.12 s pause, inside the replay.
        self.fake.plan.append(("prefix", 2))
        await self.recognise([(1, .3), (2, .3), (0, .12), (2, .3), (3, .3), (0, .6)], capture=self.capture)
        self.assertEqual(self.kinds(), ["restarted"])
        self.assertEqual(self.texts(), ["w1 w2", "w2 w3"])
        self.assertEqual(self.outcomes, ["clear"])
        await self.capture.drain(self.session, "FINISH", str(uuid4()))
        self.assertEqual(self.chunks(), ["w1 w2", "w2 w3"])

    async def test_a_final_combining_a_possible_tail_with_new_words_is_kept_whole(self):
        self.fake.plan.append(("prefix", 2, .2))
        await self.recognise([(1, .3), (2, .3), (0, .12), (3, .3), (4, .3), (0, .6)], capture=self.capture)
        self.assertEqual(self.fake.sessions[1].heard, [2, 3, 4])
        self.assertEqual(self.texts(), ["w1 w2", "w2 w3 w4"])
        self.assertEqual(self.outcomes, ["unverified"])
        await self.capture.drain(self.session, "FINISH", str(uuid4()))
        self.assertEqual(self.chunks(), ["w1 w2", "w2 w3 w4"])

    async def test_a_possible_tail_followed_at_once_by_the_same_word_said_again_keeps_both(self):
        self.fake.plan.append(("prefix", 2, .2))
        await self.recognise([(1, .3), (2, .3), (0, .12), (2, .3), (3, .3), (0, .6)], capture=self.capture)
        self.assertEqual(self.texts(), ["w1 w2", "w2 w2 w3"])
        self.assertEqual(self.outcomes, ["unverified"])
        await self.capture.drain(self.session, "FINISH", str(uuid4()))
        self.assertEqual(self.chunks(), ["w1 w2", "w2 w2 w3"])

    async def test_a_possible_tail_in_its_own_final_and_a_second_restart_lose_no_words(self):
        # The first replacement finalises only the tail, then fails before 'w3': the second resumes after the tail,
        # in the pause, so its boundary is clear.
        self.fake.plan.extend([("early", .2, .9), .5])
        await self.recognise(TWO_UTTERANCES, capture=self.capture)
        self.assertEqual(self.kinds(), ["restarted", "restarted"])
        self.assertEqual([session.heard for session in self.fake.sessions[1:]], [[2], [3, 4, 5]])
        self.assertEqual(self.texts(), ["w1 w2", "w2", "w3 w4 w5"])
        self.assertEqual(self.outcomes, ["unverified", "clear"])
        self.assert_timed("w3 w4 w5", 3, 5)
        await self.capture.drain(self.session, "FINISH", str(uuid4()))
        self.assertEqual(self.chunks(), ["w1 w2", "w2", "w3 w4 w5"])

    async def test_a_replacement_failing_inside_the_tail_leaves_the_boundary_to_the_next(self):
        self.fake.plan.extend([("early", .2, .9), .05])
        await self.recognise(TWO_UTTERANCES, capture=self.capture)
        self.assertEqual(self.kinds(), ["restarted", "restarted"])
        self.assertEqual(self.fake.sessions[2].heard, [2, 3, 4, 5])
        self.assertEqual(self.texts(), ["w1 w2", "w2", "w3 w4 w5"])
        self.assertEqual(self.outcomes, ["unverified"])
        self.assert_timed("w3 w4 w5", 3, 5)

    async def test_sound_running_on_after_the_committed_word_keeps_the_repeated_word_and_marks_it_unverified(self):
        self.fake.plan.append(("early", .2, .9))
        await self.recognise([(1, .3), (2, .3), (NOISE, .6), (0, .6), (3, .3), (0, .6)], capture=self.capture)
        self.assertEqual(self.texts(), ["w1 w2", "w2", "w3"])
        self.assertEqual(self.outcomes, ["unverified"])


class StreamTimelineTests(unittest.TestCase):
    def test_continuous_audio_maps_from_the_first_frame(self):
        timeline = StreamTimeline()
        for index in range(1, 11):
            timeline.add(100.0 + index * .02, .02)
        self.assertAlmostEqual(timeline.first, 100.0)
        self.assertAlmostEqual(timeline.wall(.1), 100.1)

    def test_a_pause_in_audio_is_a_jump_in_wall_time_only(self):
        timeline = StreamTimeline()
        timeline.add(100.5, .5)
        timeline.add(103.0, .5)
        self.assertAlmostEqual(timeline.wall(.25), 100.25)
        self.assertAlmostEqual(timeline.wall(.75), 102.75)

    def test_a_time_on_a_run_boundary_starts_the_later_run_and_ends_the_earlier(self):
        timeline = StreamTimeline()
        timeline.add(100.5, .5)
        timeline.add(103.0, .5)
        self.assertAlmostEqual(timeline.wall(.4999999), 102.5, delta=1e-3)
        self.assertAlmostEqual(timeline.wall(.5000001, ending=True), 100.5, delta=1e-3)

    def test_replayed_audio_keeps_its_capture_time(self):
        timeline = StreamTimeline()
        for index in range(1, 6):
            timeline.add(50.0 + index * .1, .1)   # sent later than captured, at twice real time
        self.assertAlmostEqual(timeline.wall(.3), 50.3)

    def test_overflow_and_empty_are_untimed(self):
        self.assertIsNone(StreamTimeline().wall(1.0))
        timeline = StreamTimeline()
        for index in range(rs.CLOCK_MAX_RUNS + 1):
            timeline.add(index * 10.0, .1)
        self.assertIsNone(timeline.wall(.05))


class ProviderClockTests(unittest.TestCase):
    @staticmethod
    def alternative(start, end, offset=10.0, words=True):
        timed = [SimpleNamespace(start_time=start, end_time=end - .2, start_time_offset=offset)] if words else []
        return SimpleNamespace(start_time=start, end_time=end, words=timed)

    def test_offset_change_makes_the_stream_untimed(self):
        clock = ProviderClock(1000.0)
        self.assertTrue(clock.timing(self.alternative(11.0, 12.0), final=True))
        self.assertEqual(clock.timing(self.alternative(13.0, 14.0, offset=12.0)), {})
        self.assertEqual(clock.timing(self.alternative(15.0, 16.0)), {})

    def test_provider_time_restarting_inside_the_sdk_is_untimed(self):
        clock = ProviderClock(1000.0)
        self.assertTrue(clock.timing(self.alternative(30.0, 32.0), final=True))
        self.assertEqual(clock.timing(self.alternative(10.5, 11.0)), {})

    def test_results_before_the_offset_is_known_are_untimed(self):
        self.assertEqual(ProviderClock(1000.0).timing(self.alternative(11.0, 12.0, words=False)), {})


def sounds(*spans, step=FRAME):
    """Buffered (capture end time, frame) history from (start, end, level) spans."""
    history = []
    for start, end, level in spans:
        for index in range(round((end - start) / step)):
            samples = int(RATE * step)
            history.append((start + (index + 1) * step, rtc.AudioFrame(struct.pack("<h", level) * samples, RATE, 1, samples)))
    return history


def result(words, *, final=True, offset=0.0, text=None, timed=True):
    """A provider event: words are (text, start, end) in stream seconds."""
    items = [TimedString(word, start_time=start + offset, end_time=end + offset,
                         **({"start_time_offset": offset} if timed else {})) for word, start, end in words]
    return stt.SpeechEvent(
        type=stt.SpeechEventType.FINAL_TRANSCRIPT if final else stt.SpeechEventType.INTERIM_TRANSCRIPT,
        alternatives=[stt.SpeechData(language="en-US", text=" ".join(items) if text is None else text,
                                     start_time=(words[0][1] if words else 0.0) + offset,
                                     end_time=(words[-1][2] if words else 0.0) + offset, words=items)])


class ReplayBoundaryTests(unittest.IsolatedAsyncioTestCase):
    """The committed answer ends '... previous roles' at 100.3-100.4 s (the provider's early end); sound runs on
    until 100.6 s. The replacement opens at the replay start, 100.5 s.

    Earlier versions removed a first word resembling the committed one when sound ran on past the replay start.
    The same audio and timing arise when a new word follows without a pause ('to' then 'tea', 'go go'), so that
    removal was never established: every result now passes through unchanged and such a boundary is unverified."""

    SPOKEN = ((100.0, 100.3, 3000), (100.3, 100.6, 3000), (100.6, 101.0, 0), (101.0, 101.3, 3000), (101.3, 101.6, 0))
    PAUSED = ((100.0, 100.3, 3000), (100.3, 100.42, 3000), (100.42, 100.6, 0), (100.6, 100.9, 3000), (100.9, 101.6, 0))

    def setUp(self):
        self.outcomes = []
        self.boundary = ReplayBoundary(label="test", on_outcome=self.outcomes.append)

    async def stream(self, opened, events):
        async def provider(frames):
            for event in events:
                yield event
        self.boundary.opened(opened)
        return [event async for event in self.boundary.wrap(provider)(None)]

    async def commit_previous_roles(self, **kwargs):
        await self.stream(100.0, [result([("previous", 0.0, .3), ("roles", .3, .4)], **kwargs)])

    async def replace(self, events, *, cut=100.5, spoken=SPOKEN, history=None):
        self.boundary.replaying(cut, sounds(*spoken) if history is None else history)
        return await self.stream(cut, events)

    def assertKept(self, events, text, outcome):
        self.assertEqual(events[-1].alternatives[0].text, text)
        self.assertEqual(recognized(events[-1]).text, text)
        self.assertEqual(self.outcomes, [outcome])

    def assertReason(self, logs, reason):
        self.assertIn(f"reason={reason}", "\n".join(logs.output))

    async def test_a_possible_tail_passes_through_unchanged_and_is_unverified(self):
        await self.commit_previous_roles()
        provider = result([("roles", 0.0, .1), ("but", .5, .8)], offset=7.0)
        with self.assertLogs("spashtai-agent.recognition", "INFO") as logs:
            events = await self.replace([provider])
        self.assertIs(events[0], provider)
        alternative = events[0].alternatives[0]
        self.assertEqual((events[0].type, alternative.text, list(alternative.words)),
                         (stt.SpeechEventType.FINAL_TRANSCRIPT, "roles but", ["roles", "but"]))
        self.assertAlmostEqual(alternative.start_time, 7.0)
        self.assertAlmostEqual(recognized(events[0]).timing["start"], 100.5)
        self.assertAlmostEqual(recognized(events[0]).covered_until, 101.3)
        self.assertEqual(recognized(events[0]).boundary, "unverified")
        self.assertEqual(self.outcomes, ["unverified"])
        self.assertReason(logs, "sound_at_cut")

    async def test_a_new_word_said_without_a_pause_is_kept(self):
        # Independent review: 'to' committed, then 'tea' straight after it. The replay carries the end of 'tea'.
        await self.stream(100.0, [result([("to", .3, .4)])])
        events = await self.replace([result([("tea", 0.0, .1), ("please", .5, .8)])])
        self.assertKept(events, "tea please", "unverified")

    async def test_a_short_repetition_without_a_pause_is_kept(self):
        # Independent review: 'go go' said back to back; the replay carries the end of the second 'go'.
        await self.stream(100.0, [result([("go", .3, .4)])])
        events = await self.replace([result([("go", 0.0, .1), ("please", .5, .8)])])
        self.assertKept(events, "go please", "unverified")

    async def test_a_final_of_only_the_possible_tail_is_kept_and_compared_once(self):
        await self.commit_previous_roles()
        events = await self.replace([result([("roles", 0.0, .1)], final=False), result([("roles", 0.0, .1)])])
        self.assertEqual([(event.type, event.alternatives[0].text) for event in events],
                         [(stt.SpeechEventType.INTERIM_TRANSCRIPT, "roles"), (stt.SpeechEventType.FINAL_TRANSCRIPT, "roles")])
        self.assertEqual([recognized(event).boundary for event in events], ["unverified", "unverified"])
        self.assertAlmostEqual(recognized(events[1]).covered_until, 100.6)
        self.assertEqual(self.outcomes, ["unverified"])

    async def test_a_homophone_or_numeral_is_kept(self):
        # Organization answer 3 (run 20261203-093236-6c7a5e), spoken "...after the build, to... uh, verify...", saved
        # "...after the build too. | 2, | Ah, verify...". Whether '2' was the committed word's tail cannot be
        # established from the result, so the remaining repetition is reported rather than removed.
        await self.stream(100.0, [result([("build", 0.0, .3), ("too", .3, .4), (".", .4, .4)], text="build too.")])
        self.assertKept(await self.replace([result([("2", 0.0, .1), (",", .1, .1)], text="2,")]), "2,", "unverified")

    async def test_quiet_before_the_replay_start_is_clear(self):
        await self.commit_previous_roles()
        with self.assertLogs("spashtai-agent.recognition", "INFO") as logs:
            events = await self.replace([result([("roles", .1, .4)])], spoken=self.PAUSED)
        self.assertKept(events, "roles", "clear")
        self.assertReason(logs, "quiet_at_cut")

    async def test_sound_at_the_replay_start_is_unverified_even_when_the_first_word_starts_later(self):
        # The replacement may simply not have transcribed a tail; its later start does not show the tail's absence.
        await self.commit_previous_roles()
        self.assertKept(await self.replace([result([("but", .5, .8)])]), "but", "unverified")

    async def test_sound_running_on_without_a_pause_is_unverified_and_kept(self):
        await self.commit_previous_roles()
        events = await self.replace([result([("roles", 0.0, .5)])], spoken=((100.0, 100.3, 3000), (100.3, 101.0, 3000), (101.0, 101.3, 0)))
        self.assertKept(events, "roles", "unverified")

    async def test_untimed_replacement_results_are_judged_by_the_audio(self):
        await self.commit_previous_roles()
        self.assertKept(await self.replace([result([("roles", 0.0, .1), ("but", .5, .8)], timed=False)]),
                        "roles but", "unverified")
        self.outcomes.clear()
        self.boundary.reset()
        await self.commit_previous_roles()
        self.assertKept(await self.replace([result([("roles", .1, .4)], timed=False)], spoken=self.PAUSED),
                        "roles", "clear")

    async def test_untimed_committed_words_are_unverified(self):
        await self.commit_previous_roles(timed=False)
        with self.assertLogs("spashtai-agent.recognition", "INFO") as logs:
            events = await self.replace([result([("roles", .1, .4)])], spoken=self.PAUSED)
        self.assertKept(events, "roles", "unverified")
        self.assertReason(logs, "untimed_committed")

    async def test_a_replay_starting_inside_the_committed_words_is_unverified(self):
        await self.commit_previous_roles()
        self.assertKept(await self.replace([result([("roles", 0.0, .3)])], cut=100.2), "roles", "unverified")

    async def test_a_committed_word_no_longer_buffered_uses_the_absolute_floor(self):
        await self.commit_previous_roles()
        self.assertKept(await self.replace([result([("but", .3, .6)])], history=sounds((100.5, 101.6, 3000))),
                        "but", "unverified")
        self.outcomes.clear()
        self.boundary.reset()
        await self.commit_previous_roles()
        self.assertKept(await self.replace([result([("but", .3, .6)])], history=sounds((100.45, 100.7, 0), (100.7, 101.0, 3000))),
                        "but", "clear")

    async def test_missing_audio_is_unverified(self):
        await self.commit_previous_roles()
        with self.assertLogs("spashtai-agent.recognition", "INFO") as logs:
            events = await self.replace([result([("roles", .1, .4)])], history=[])
        self.assertKept(events, "roles", "unverified")
        self.assertReason(logs, "audio_unavailable")

    async def test_only_the_first_final_after_a_replay_is_compared(self):
        await self.commit_previous_roles()
        events = await self.replace([result([("but", .5, .8)]), result([("roles", 1.0, 1.1)])])
        self.assertEqual([event.alternatives[0].text for event in events], ["but", "roles"])
        self.assertEqual([recognized(event).boundary for event in events], ["unverified", None])
        self.assertEqual(self.outcomes, ["unverified"])

    async def test_the_first_stream_and_a_reset_node_have_no_boundary(self):
        events = await self.stream(100.0, [result([("roles", 0.0, .1)])])
        self.assertEqual(events[0].alternatives[0].text, "roles")
        self.boundary.reset()
        self.assertEqual((await self.replace([result([("roles", 0.0, .1)])]))[0].alternatives[0].text, "roles")
        self.assertEqual(self.outcomes, [])


if __name__ == "__main__":
    unittest.main()
