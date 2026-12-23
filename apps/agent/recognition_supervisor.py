"""Streaming speech-recognition supervision shared by Elevate and Interview.

One supervised recognizer stream runs over the learner's audio. It is replaced when it stops returning results
for voiced input, raises, or ends while audio is still flowing. The replacement first receives the buffered audio
heard after the last committed words, so nothing short of the buffer bound is lost; where the replay may begin
inside a committed word, ReplayBoundary reports that the replacement may repeat it. Silence, short sounds and
mute are owed nothing and never cause a restart.

Amazon Transcribe (livekit-plugins-aws 1.5.8, awscrt 0.28) can fail without ever raising to its caller: when the
HTTP/2 stream completes (AWS_ERROR_HTTP_STREAM_HAS_COMPLETED), awscrt's request-body writer task dies, smithy's
bounded event buffer (16 chunks) is no longer drained, and the plugin's audio sender blocks forever in `send()`.
Results stop; no error surfaces. Closing that stream also blocks: the plugin's sender sends a final empty frame
into the same full buffer from its `finally`. A replacement therefore never waits on the old stream's teardown:
it is closed in the background with repeated, bounded cancellation.
"""
import asyncio
import bisect
import contextlib
import logging
import os
import re
import time
from collections import deque
from collections.abc import AsyncIterable, AsyncIterator, Callable
from dataclasses import dataclass
from urllib.parse import urlparse

import numpy as np
from livekit.agents import stt

# The deployed Interview provider-error handoff (supervised_stt) is the single implementation for both paths.
from supervised_stt import keep_session_through_provider_errors  # noqa: F401

# Amazon Transcribe streams can stop returning results without an error reaching the plugin, including in the
# middle of an utterance after earlier results. Partial results normally follow speech within about a second and
# keep coming while words are spoken, so voiced input (or an unfinished partial) with no recognizer progress for
# this long means the stream has stopped.
STALL_SECONDS = 6.0
MIN_VOICED_SECONDS = 1.5      # voiced input owed a result once speech ends (shorter sounds may be noise)
MAX_STALL_SECONDS = 30.0      # backoff ceiling while replacements keep stalling
FAILED_AFTER_RESTARTS = 2     # consecutive replacements without progress before the learner is told
REPLAY_SECONDS = 20.0         # unrecognised audio resent to the replacement stream (bounded)
REPLAY_MARGIN_SECONDS = 0.3   # voice activity starts slightly after the first voiced audio
COMMITTED_MARGIN_SECONDS = 0.1  # resume just after the last committed word, never inside it
REPLAY_SPEED = 2.0
TEARDOWN_SECONDS = 1.5        # per cancellation round when closing a replaced or finished stream
TEARDOWN_ROUNDS = 3
CLOCK_JOIN_SECONDS = 0.25     # capture-time jitter tolerated inside one contiguous run of audio
CLOCK_MAX_RUNS = 4096
CLOCK_BOUNDARY_SECONDS = .001   # provider times are rounded; a time this close to a run boundary is on it
CLOCK_REGRESSION_SECONDS = 1.0  # a result this far before the previous final means the provider clock restarted
# Replay boundary (ReplayBoundary): whether a replacement's first words can include committed speech.
BOUNDARY_SILENCE_SECONDS = 0.1    # quiet this long ends a word's sound
BOUNDARY_VOICED_RATIO = 0.1       # sound, relative to the committed word's median level
BOUNDARY_VOICE_FLOOR = 100.0      # int16 RMS that is quiet whatever the word's level
RESULT_ATTR = "_spashtai_recognized"

logger = logging.getLogger("spashtai-agent.recognition")

# Teardowns that did not finish within their bound. Held so the event loop does not collect them while pending
# (a provider stream blocked in its own cleanup); each leaves this set when it finally completes.
_stuck_teardowns: set[asyncio.Task] = set()


def stuck_teardowns() -> int:
    return sum(1 for task in _stuck_teardowns if not task.done())


class RecognizerWatch:
    """Recognizer progress against voiced input: notices a stream that stops responding, even mid-utterance.

    Progress and coverage are separate. Progress is any interim or final arriving: the stream is alive, so every
    waiting window restarts from it. Coverage is the audio a final's provider timing reaches: only that discharges
    speech. A final that arrives late for older audio leaves newer speech owed, and a result without provider
    timing is progress but covers nothing (its arrival time says nothing about which audio it recognised).

    A result is owed while the learner keeps speaking, while a partial result has no final yet, and once at least
    MIN_VOICED_SECONDS of speech lies beyond the coverage (that threshold also absorbs the small offset between
    provider word times and voice-activity times). Each is timed from the later of when it became owed, the
    latest progress and the latest restart. Silence, or a short sound such as a cough, is owed nothing.
    """

    def __init__(self, stall: float = STALL_SECONDS, min_voiced: float = MIN_VOICED_SECONDS,
                 clock: Callable[[], float] = time.time):
        self.base_stall, self.min_voiced, self.clock = stall, min_voiced, clock
        self.reset()

    def reset(self) -> None:
        self.stall = self.base_stall
        self.speaking = False
        self.run_start: float | None = None        # start of the current voiced run
        self.last_voice_end: float | None = None
        self.runs: deque = deque()                 # completed voiced runs (start, end) of this stream
        self.forgiven_until: float | None = None   # short sounds ending by then, before a long silence, are owed nothing
        self.progress_at: float | None = None      # arrival of the latest interim or final
        self.awaiting_final = False                # a partial result has no final yet
        self.committed_until: float | None = None  # wall-clock end of the audio timed finals cover
        self.untimed_finals = 0                    # finals since the coverage last moved whose audio is unknown
        self.restart_at: float | None = None       # each replacement gets its own full window
        self.restarts = 0                          # consecutive replacements without progress

    def new_stream(self) -> None:
        """A new recognizer stream (session start or a question change): forget recognizer progress, but keep
        the voice-activity state, which belongs to the session and may already say the learner is speaking."""
        speaking = self.speaking
        self.reset()
        if speaking:
            self.speech_started()

    def speech_started(self, at: float | None = None) -> None:
        at = at if at is not None else self.clock()
        if (not self.speaking and not self.awaiting_final and self.last_voice_end is not None
                and at - self.last_voice_end > self.base_stall and self.uncovered(at)[0] < self.min_voiced):
            # A short sound followed by a long silence is owed nothing: do not let it count towards new speech.
            self.forgiven_until = self.last_voice_end
        self.speaking, self.run_start = True, at

    def speech_ended(self, at: float | None = None) -> None:
        at = at if at is not None else self.clock()
        if self.speaking and self.run_start is not None:
            self.runs.append((self.run_start, max(at, self.run_start)))
            while self.runs and at - self.runs[0][1] > 300:
                self.runs.popleft()
        self.speaking, self.last_voice_end = False, at

    def _spans(self, now: float) -> list[tuple[float, float]]:
        return list(self.runs) + ([(self.run_start, now)] if self.speaking and self.run_start is not None else [])

    def voiced_between(self, start: float, end: float) -> float:
        """Seconds of detected speech between two wall-clock times (silence is not counted)."""
        return sum(max(0.0, min(b, end) - max(a, start)) for a, b in self._spans(self.clock()))

    def uncovered(self, now: float) -> tuple[float, float | None]:
        """Seconds of speech (finished or ongoing) beyond the audio timed finals cover, and where it begins."""
        floor = self.committed_until
        total, first = 0.0, None
        for start, end in self._spans(now):
            if self.forgiven_until is not None and end <= self.forgiven_until:
                continue
            begin = start if floor is None else max(start, floor)
            if end > begin:
                total += end - begin
                first = begin if first is None else min(first, begin)
        return total, first

    def result(self, final: bool, covered_until: float | None = None) -> None:
        """Any interim or final is progress. A final ends the stream's open partial, and with provider timing
        (`covered_until`, the wall-clock end of its audio) also covers that audio; without timing it covers nothing."""
        self.progress_at = self.clock()
        self.restarts, self.stall = 0, self.base_stall
        self.awaiting_final = not final
        if not final:
            return
        if covered_until is None:
            self.untimed_finals += 1
        elif self.committed_until is None or covered_until > self.committed_until:
            self.committed_until, self.untimed_finals = covered_until, 0

    def _owed_since(self, now: float) -> list[float]:
        owed = []
        if self.speaking and self.run_start is not None:
            owed.append(self.run_start)
        if self.awaiting_final and self.progress_at is not None:
            owed.append(self.progress_at)
        seconds, first = self.uncovered(now)
        if seconds >= self.min_voiced and first is not None:
            owed.append(first)
        floors = [at for at in (self.progress_at, self.restart_at) if at is not None]
        return [max([at, *floors]) for at in owed]

    def stalled(self) -> bool:
        now = self.clock()
        return any(now - at >= self.stall for at in self._owed_since(now))

    def replay_from(self) -> float:
        """Where the replacement should start: just after the covered words, else at the first unrecognised speech.

        Speech that only untimed results may have recognised is resent: losing it unnoticed is worse than
        recognising it twice (the restart log counts such finals)."""
        if self.committed_until is not None:
            return self.committed_until + COMMITTED_MARGIN_SECONDS
        first = self.uncovered(self.clock())[1]
        return (first if first is not None else self.clock()) - REPLAY_MARGIN_SECONDS

    def restarted(self) -> None:
        """Give the replacement its own window; back off while replacements keep failing."""
        self.restarts += 1
        self.stall = min(self.base_stall * (2 ** self.restarts), MAX_STALL_SECONDS)
        self.restart_at = self.clock()

    @property
    def failing(self) -> bool:
        return self.restarts >= FAILED_AFTER_RESTARTS


class StreamTimeline:
    """Audio seconds sent to one recognizer stream, mapped to the wall-clock time that audio was captured.

    Provider timestamps count the audio a stream received. Replayed audio keeps its original capture time, and a
    pause in input (mute, detach) is a jump in wall time but not in stream time, so a result is placed through the
    frames that were actually sent rather than from the moment the stream opened.
    """

    def __init__(self):
        self.audio = 0.0
        self._audio: list[float] = []  # stream time at the start of each contiguous run
        self._wall: list[float] = []   # capture time of that run's first audio
        self.overflow = False

    def add(self, captured_at: float, duration: float) -> None:
        start = captured_at - duration  # a frame is delivered once all of its audio has been captured
        if self._audio and abs(start - (self._wall[-1] + self.audio - self._audio[-1])) <= CLOCK_JOIN_SECONDS:
            self.audio += duration
            return
        if len(self._audio) >= CLOCK_MAX_RUNS:
            self.overflow = True
        else:
            self._audio.append(self.audio)
            self._wall.append(start)
        self.audio += duration

    @property
    def first(self) -> float | None:
        return self._wall[0] if self._wall else None

    def wall(self, stream_seconds: float, *, ending: bool = False) -> float | None:
        """A time on a boundary between runs belongs to the audio after it, or before it when it ends a span."""
        if self.overflow or not self._audio or stream_seconds < 0:
            return None
        if ending:
            index = bisect.bisect_left(self._audio, stream_seconds - CLOCK_BOUNDARY_SECONDS) - 1
        else:
            index = bisect.bisect_right(self._audio, stream_seconds + CLOCK_BOUNDARY_SECONDS) - 1
        index = max(index, 0)
        return self._wall[index] + stream_seconds - self._audio[index]


class ProviderClock:
    """Maps one recognizer stream's result times to the wall-clock time the audio was spoken.

    LiveKit adds the stream's start_time_offset to provider times and also records it on each word. Subtracting it
    gives stream time, which `timeline` maps through the frames actually sent; without a timeline the stream is
    assumed to have received audio continuously from `opened`. Until a result with words names the offset, results
    are untimed. A stream whose offset changes, or whose times run backwards past a final (the provider restarted
    inside the SDK), is untimed from then on rather than placed at a wrong time.
    """

    def __init__(self, opened: float, timeline: StreamTimeline | None = None):
        self.opened = opened
        self.timeline = timeline
        self.offset: float | None = None
        self.final_end: float | None = None
        self.broken: str | None = None

    def _wall(self, stream_seconds: float, ending: bool = False) -> float | None:
        if self.timeline is not None and self.timeline.first is not None:
            return self.timeline.wall(stream_seconds, ending=ending)
        return self.opened + stream_seconds

    def timing(self, alternative, final: bool = False) -> dict:
        words = getattr(alternative, "words", None) or []
        offset = getattr(words[0], "start_time_offset", None) if words else None
        if isinstance(offset, (int, float)):
            if self.offset is None:
                self.offset = offset
            elif abs(offset - self.offset) > 1e-6 and self.broken is None:
                self.broken = "offset_changed"
                logger.warning("stt_clock untimed reason=offset_changed")
        if self.offset is None or self.broken is not None:
            return {}
        start = alternative.start_time - self.offset
        end = alternative.end_time - self.offset
        if self.final_end is not None and start < self.final_end - CLOCK_REGRESSION_SECONDS:
            self.broken = "time_regressed"
            logger.warning("stt_clock untimed reason=time_regressed")
            return {}
        last = getattr(words[-1], "end_time", None) if words else None
        word_end = last - self.offset if isinstance(last, (int, float)) else None
        if final:
            self.final_end = max(self.final_end or 0.0, word_end if word_end is not None else end)
        start_at, end_at = self._wall(start), self._wall(end, ending=True)
        if start_at is None or end_at is None:
            return {}
        return {"start": start_at, "end": end_at,
                "word_end": self._wall(word_end, ending=True) if word_end is not None else None}

    def word_times(self, alternative) -> list[tuple[float, float]] | None:
        """Wall-clock (start, end) of each word item of a result `timing` placed; None when any is untimed."""
        if self.offset is None or self.broken is not None:
            return None
        times = []
        for word in getattr(alternative, "words", None) or []:
            start, end = getattr(word, "start_time", None), getattr(word, "end_time", None)
            if not isinstance(start, (int, float)) or not isinstance(end, (int, float)):
                return None
            start_at, end_at = self._wall(start - self.offset), self._wall(end - self.offset, ending=True)
            if start_at is None or end_at is None:
                return None
            times.append((start_at, end_at))
        return times


def _spoken(token) -> str:
    """A word as spoken, for comparing recognitions of the same audio: no case or punctuation."""
    return re.sub(r"[^\w']+", "", str(token).lower()).strip("'")


def _level(frame) -> float:
    data = getattr(frame, "data", None)
    if data is None:
        return 0.0
    samples = np.frombuffer(bytes(data), dtype=np.int16).astype(np.float64)
    return float(np.sqrt(np.mean(samples * samples))) if samples.size else 0.0


@dataclass
class Recognized:
    """One provider result with its wall-clock timing, as every consumer of a supervised stream reads it."""
    final: bool
    text: str
    timing: dict
    boundary: str | None = None  # 'clear' or 'unverified' for a replacement's first results at a replay boundary

    @property
    def has_words(self) -> bool:
        return bool(self.text and self.text.strip())

    @property
    def covered_until(self) -> float | None:
        return self.timing.get("word_end") or self.timing.get("end")


def recognized(event) -> Recognized | None:
    return getattr(event, RESULT_ATTR, None)


class ReplayBoundary:
    """Times every result of a supervised stream and states whether a replacement may repeat committed speech.

    The replay resumes just after the end time the provider gave the last committed word. A provider can place
    that end before the word's sound ends, so the replay can begin inside the word and the replacement recognise
    its tail as the word again ("...previous roles. roles. But..."). Neither provider timing nor the audio shows
    whether sound running on past that end is the same spoken word or a new one said without a pause ("to tea",
    "go go"), so nothing is ever removed: the words are kept and the boundary is reported.

    A replacement's first results are 'clear' only when the replay cannot contain committed speech: the buffered
    audio falls quiet between the last committed word's end and the replay start, so that word's sound ended before
    the replay. Otherwise (sound at the replay start, an untimed committed word, audio missing from the buffer)
    they are 'unverified': a repeated word is possible and is kept.

    One instance serves one recognizer node. Its `opened`, `streamed` and `replaying` methods are the supervisor's
    callbacks; `wrap` the provider stream so every consumer of its events reads the same timing and boundary
    outcome with `recognized(event)`. Events are passed through unchanged.
    """

    def __init__(self, *, label: str = "interview", on_outcome: Callable[[str], None] | None = None):
        self.label, self._on_outcome = label, on_outcome
        self.reset()

    def reset(self) -> None:
        self._clock = ProviderClock(time.time())
        self._committed: tuple | None = None  # (start, end) of the last committed word; (None, None) when untimed
        self._cut: dict | None = None
        self._stream = 0

    def opened(self, at: float) -> None:
        self._clock = ProviderClock(at)

    def streamed(self, timeline: StreamTimeline) -> None:
        self._clock.timeline = timeline

    def replaying(self, cut: float, history: list) -> None:
        self._cut = {"at": cut, "history": history, "open": self._committed is not None}

    def wrap(self, open_stream: Callable[[AsyncIterable], AsyncIterable]) -> Callable[[AsyncIterable], AsyncIterable]:
        def open_observed(frames):
            async def events():
                self._stream += 1
                stream, clock, cut = self._stream, self._clock, self._cut
                self._cut = None
                inner = open_stream(frames).__aiter__()
                try:
                    async for event in inner:
                        yield self._process(event, clock, cut, stream == self._stream)
                finally:
                    if (close := getattr(inner, "aclose", None)) is not None:
                        with contextlib.suppress(Exception):
                            await close()
            return events()
        return open_observed

    def _process(self, event, clock: ProviderClock, cut: dict | None, current: bool):
        if not (isinstance(event, stt.SpeechEvent) and event.alternatives
                and event.type in (stt.SpeechEventType.INTERIM_TRANSCRIPT, stt.SpeechEventType.FINAL_TRANSCRIPT)):
            return event
        alternative = event.alternatives[0]
        final = event.type == stt.SpeechEventType.FINAL_TRANSCRIPT
        timing = clock.timing(alternative, final=final)
        times = clock.word_times(alternative) if timing else None
        spoken = [index for index, word in enumerate(alternative.words or []) if _spoken(word)]
        outcome = None
        if current and cut is not None and cut["open"] and _spoken(alternative.text):
            outcome, reason, lead = self._compare(cut, times[spoken[0]] if times and spoken else None)
            if final:
                cut["open"], cut["history"] = False, ()
                logger.info("%s_stt boundary outcome=%s reason=%s lead_start_s=%s", self.label, outcome, reason,
                            "-" if lead is None else f"{lead:.2f}")
                if self._on_outcome is not None:
                    self._on_outcome(outcome)
        if final and current and spoken:
            self._committed = times[spoken[-1]] if times else (None, None)
        setattr(event, RESULT_ATTR, Recognized(final, alternative.text or "", timing, outcome))
        return event

    def _compare(self, cut: dict, first: tuple[float, float] | None) -> tuple[str, str, float | None]:
        """(outcome, reason, the first word's start in seconds from the replay start, when timed)."""
        lead = None if first is None else first[0] - cut["at"]
        start, end = self._committed
        if end is None:
            return "unverified", "untimed_committed", lead
        if cut["at"] < end - CLOCK_BOUNDARY_SECONDS:
            return "unverified", "replay_overlaps_committed", lead
        quiet = self._quiet_at_cut(cut, start, end)
        if quiet is None:
            return "unverified", "audio_unavailable", lead
        return ("clear", "quiet_at_cut", lead) if quiet else ("unverified", "sound_at_cut", lead)

    @staticmethod
    def _quiet_at_cut(cut: dict, start: float, end: float) -> bool | None:
        """Whether the committed word's sound ended before the replay: BOUNDARY_SILENCE_SECONDS of quiet (relative to
        that word's level, or an absolute floor once it has left the buffer) begin between its end and the replay
        start. None when the buffered audio after the word is missing."""
        frames = [(at - getattr(frame, "duration", 0.0), at, _level(frame)) for at, frame in cut["history"]
                  if start - CLOCK_JOIN_SECONDS <= at <= cut["at"] + BOUNDARY_SILENCE_SECONDS + CLOCK_JOIN_SECONDS]
        word = [level for begin, finish, level in frames if begin >= start - CLOCK_BOUNDARY_SECONDS and finish <= end + CLOCK_BOUNDARY_SECONDS]
        floor = max(BOUNDARY_VOICE_FLOOR, BOUNDARY_VOICED_RATIO * float(np.median(word))) if word else BOUNDARY_VOICE_FLOOR
        after = [(begin, finish, level) for begin, finish, level in frames if finish > end + CLOCK_BOUNDARY_SECONDS]
        if not after or (word and after[0][0] > end + CLOCK_JOIN_SECONDS):
            return None
        quiet = None
        for begin, finish, level in after:
            if quiet is None and begin > cut["at"] + CLOCK_BOUNDARY_SECONDS:
                return False     # sounding at the replay start
            if level >= floor:
                quiet = None
                continue
            quiet = begin if quiet is None else quiet
            if finish - quiet >= BOUNDARY_SILENCE_SECONDS - CLOCK_BOUNDARY_SECONDS:
                return True
        return None


async def _retire_stream(events, upcoming, *, label: str, rounds: int, bound: float) -> None:
    """Close a replaced or finished stream without ever waiting on it indefinitely.

    Each cancellation round reaches one level deeper into a provider stream that is blocked in its own cleanup;
    a stream still blocked after every round is left to finish on its own and counted."""
    async def close():
        if upcoming is not None:
            if not upcoming.done():
                upcoming.cancel()
            await asyncio.gather(upcoming, return_exceptions=True)
        if events is not None:
            with contextlib.suppress(Exception):
                await events.aclose()

    closer = asyncio.create_task(close())
    for _ in range(rounds):
        if (await asyncio.wait({closer}, timeout=bound))[0]:
            break
        closer.cancel()
    if not closer.done():
        await asyncio.wait({closer}, timeout=bound)
    if not closer.done():
        _stuck_teardowns.add(closer)
        closer.add_done_callback(_stuck_teardowns.discard)
        logger.warning("%s_stt teardown_stuck rounds=%d stuck=%d", label, rounds, stuck_teardowns())
        return
    if not closer.cancelled():
        closer.exception()  # retrieved: a failing close is not an unhandled loop error


async def supervise_recognizer(audio: AsyncIterable, open_stream: Callable[[AsyncIterable], AsyncIterable],
                               watch: RecognizerWatch, on_open: Callable[[float], None], *, poll: float = .25,
                               replay: float = REPLAY_SECONDS, clock: Callable[[], float] = time.time,
                               on_issue: Callable[[str, dict], None] = lambda kind, detail: None,
                               on_stream: Callable[[StreamTimeline], None] | None = None,
                               on_replay: Callable[[float, list], None] | None = None,
                               label: str = "interview", teardown: float = TEARDOWN_SECONDS) -> AsyncIterator:
    """Run one recognizer stream over `audio`, replacing it when it stalls, fails or ends early.

    The replacement first receives the audio heard after the last committed words (at most `replay` seconds, at
    twice real time), so speech during a short stall is recognised once and in order. `on_open` receives the
    wall-clock time of each stream's first frame, and `on_stream` the timeline of the audio sent to it. Before a
    replacement opens, `on_replay` receives where its audio begins (the capture time of the first replayed audio)
    and the buffered (capture end time, frame) history, for reconciling its results with the committed words.
    `on_issue` reports 'restarted' (with replayed and lost seconds), 'unavailable' after repeated failures, and
    'recovered' at the first result after a restart. The caller records progress on `watch` while handling each
    yielded event. Closing the iterator (question change, leave, session end) discards the buffer, so no audio
    crosses answers or sessions.
    """
    history: deque = deque()  # (capture time, frame) for the last `replay` seconds
    queue: asyncio.Queue = asyncio.Queue()
    dropped = {"until": None}  # capture time of the newest frame pushed out of the bounded buffer
    retiring: set[asyncio.Task] = set()
    sent = {"frames": 0, "results": 0}
    # Frames are stamped on one session timeline, the same one every stream's results are placed on: an arrival
    # time includes delivery jitter, which would make the replay start inside committed words and shift the
    # replacement's word times by that jitter.
    captured = StreamTimeline()

    async def pump():
        try:
            async for frame in audio:
                now = clock()
                captured.add(now, getattr(frame, "duration", 0.0))
                at = captured.wall(captured.audio, ending=True)
                at = now if at is None else at
                history.append((at, frame))
                while history and now - history[0][0] > replay:
                    dropped["until"] = history.popleft()[0]
                queue.put_nowait((at, frame))
        finally:
            queue.put_nowait(None)

    def feed(source: asyncio.Queue, timeline: StreamTimeline, replayed=()) -> AsyncIterator:
        async def frames():
            # Streaming recognizers expect near real-time input: resend held audio at twice real time.
            for at, frame in replayed:
                timeline.add(at, getattr(frame, "duration", 0.0))
                sent["frames"] += 1
                yield frame
                await asyncio.sleep(getattr(frame, "duration", 0.0) / REPLAY_SPEED)
            while (item := await source.get()) is not None:
                at, frame = item
                timeline.add(at, getattr(frame, "duration", 0.0))
                sent["frames"] += 1
                yield frame
        return frames()

    def retire(events, upcoming) -> None:
        task = asyncio.create_task(_retire_stream(events, upcoming, label=label, rounds=TEARDOWN_ROUNDS, bound=teardown))
        retiring.add(task)
        task.add_done_callback(retiring.discard)

    pumping = asyncio.create_task(pump())
    events = None
    upcoming = None
    replayed: list = []
    reported = False
    try:
        on_open(clock())
        while True:
            timeline = StreamTimeline()
            if on_stream is not None:
                on_stream(timeline)
            sent["frames"] = sent["results"] = 0
            events = open_stream(feed(queue, timeline, replayed)).__aiter__()
            reason = None
            while reason is None:
                upcoming = asyncio.ensure_future(anext(events))
                while not (await asyncio.wait({upcoming}, timeout=poll))[0]:
                    if watch.stalled():
                        # The pending read is retired with the stream; a result it may still produce is covered by
                        # the replay, which starts after the last result the caller has seen.
                        reason = "no_result_while_speaking"
                        break
                if reason is not None:
                    break
                try:
                    event, upcoming = upcoming.result(), None
                except StopAsyncIteration:
                    upcoming = None
                    if pumping.done():
                        return  # the audio ended (teardown or question change): nothing to recover
                    reason = "stream_ended"
                    break
                except Exception as error:
                    upcoming = None
                    reason = f"stream_error:{type(error).__name__}"
                    break
                sent["results"] += 1
                yield event
                # The consumer records progress on the watch while handling the event.
                if reported and watch.restarts == 0:
                    reported = False
                    logger.info("%s_stt recovered", label)
                    on_issue("recovered", {})
            # Swap streams without awaiting, so every later frame reaches the replacement, and close the old stream
            # in the background: a provider stream blocked in its own cleanup must not hold up recognition.
            since = watch.replay_from()
            old, queue = queue, asyncio.Queue()
            replayed = [(at, frame) for at, frame in history if at >= since]
            first = replayed[0][0] if replayed else clock()
            if on_replay is not None:
                cut = first - getattr(replayed[0][1], "duration", 0.0) if replayed else first
                on_replay(cut, list(history))
            # Speech older than the buffer bound is not resent (it stays in the recording, untranscribed). Count
            # only detected speech in that span, never silence.
            lost = watch.voiced_between(since, dropped["until"]) if dropped["until"] is not None and dropped["until"] > since else 0.0
            old.put_nowait(None)
            retire(events, upcoming)
            events = upcoming = None
            frames_sent, results_seen = sent["frames"], sent["results"]
            progress_age = clock() - watch.progress_at if watch.progress_at is not None else -1.0
            watch.restarted()
            replayed_seconds = round(sum(getattr(frame, "duration", 0.0) for _, frame in replayed), 1)
            logger.warning("%s_stt restarted reason=%s attempt=%d replay_s=%.1f lost_s=%.1f frames=%d results=%d "
                           "last_result_age_s=%.1f untimed_finals=%d stuck_teardowns=%d", label, reason, watch.restarts,
                           replayed_seconds, lost, frames_sent, results_seen, progress_age, watch.untimed_finals,
                           stuck_teardowns())
            on_issue("restarted", {"reason": reason, "replayedSeconds": replayed_seconds, "lostSeconds": round(lost, 1)})
            if watch.failing and not reported:
                reported = True
                logger.warning("%s_stt unavailable reason=%s attempt=%d", label, reason, watch.restarts)
                on_issue("unavailable", {"reason": reason})
            on_open(first)
            if reason.startswith("stream_") and watch.restarts > 1:
                # A stream that fails at once again (for example credentials) is retried with backoff, not in a loop.
                await asyncio.sleep(min(.5 * 2 ** (watch.restarts - 1), 5.0))
    finally:
        # Teardown (question change, leave, session end, or a cancelled consumer): the stream is closed with the
        # same bound as a replacement, then the audio pump; nothing here waits on a provider indefinitely.
        if events is not None or upcoming is not None:
            retire(events, upcoming)
        pumping.cancel()
        await asyncio.gather(pumping, return_exceptions=True)
        if retiring:
            await asyncio.wait(set(retiring), timeout=teardown * (TEARDOWN_ROUNDS + 2))


STT_FAULT_MODES = ("stall-once", "stall-repeatedly", "partial-stall-repeatedly", "no-audio-once",
                   "stream-completed", "error-once", "end-once")
DEV_NO_AUDIO_SECONDS = 17.0


def dev_stt_fault(environ=None) -> str | None:
    """Opt-in recognizer fault for local verification only (SPASHTAI_DEV_STT_FAULT). Refused outside a local
    development agent: ENVIRONMENT must not be production and LiveKit must be on localhost."""
    env = os.environ if environ is None else environ
    mode = (env.get("SPASHTAI_DEV_STT_FAULT") or "").strip()
    if not mode:
        return None
    host = urlparse(env.get("LIVEKIT_URL", "")).hostname or ""
    if mode not in STT_FAULT_MODES or env.get("ENVIRONMENT", "development").lower() == "production" or host not in {"localhost", "127.0.0.1", "::1"}:
        logger.warning("stt fault injection refused mode=%s", mode)
        return None
    logger.warning("stt fault injection ACTIVE mode=%s (local development only)", mode)
    return mode


class InjectedStreamError(RuntimeError):
    """Raised by the local-only `error-once` fault, standing in for a provider error mid-stream."""


def inject_stt_fault(open_stream, mode: str):
    """Make recognizer streams fail as observed in voice validation. Audio keeps flowing to the real recognizer
    underneath except for no-audio-once, which drops provider-bound frames during a controlled silence.

    stall-once: the first stream of each node stops returning results after its first final; replacements are healthy.
    stall-repeatedly: the first three streams stop (the first after its first final, the next two at once); the
        fourth is healthy.
    partial-stall-repeatedly: stop after the first interim, then silence one replacement. The third is healthy.
        Two stalls engage repeated failure while keeping the initial answer within the 20-second replay bound
        at normal 6/12-second detection settings. Three stalls would take 42 seconds and intentionally lose it.
    no-audio-once: after the first final, withhold frames from the first provider RPC for 17 wall-clock seconds.
        Use an 18-second silent candidate pause; real AWS, not this hook, must raise its inactivity exception.
        Replacement streams are untouched. A mute button is not a substitute for this provider-input fault.
    stream-completed: as stall-once, and closing that stream blocks like the AWS plugin after
        STREAM_HAS_COMPLETED (the first cancellation is absorbed; a second one is needed).
    error-once: the first stream raises after its first final.
    end-once: the first stream ends after its first final while audio is still flowing.
    """
    opened = {"count": 0}

    def open_faulty(frames):
        opened["count"] += 1
        index = opened["count"]
        fault_count = 2 if mode == "partial-stall-repeatedly" else (3 if mode == "stall-repeatedly" else 1)
        faulty = index <= fault_count

        async def stream():
            stalled = faulty and index > 1
            drop_until = 0.0

            async def provider_frames():
                async for frame in frames:
                    if time.monotonic() >= drop_until:
                        yield frame

            inner = open_stream(provider_frames() if mode == "no-audio-once" and faulty else frames).__aiter__()
            try:
                async for event in inner:
                    if not stalled:
                        yield event
                    kind = str(getattr(getattr(event, "type", None), "value", getattr(event, "type", None)))
                    trigger = "interim_transcript" if mode == "partial-stall-repeatedly" else "final_transcript"
                    if faulty and not stalled and not drop_until and kind.endswith(trigger):
                        logger.warning("stt fault engaged mode=%s stream=%s trigger=%s", mode, index, trigger)
                        if mode == "no-audio-once":
                            if not drop_until:
                                drop_until = time.monotonic() + DEV_NO_AUDIO_SECONDS
                            continue
                        if mode == "error-once":
                            raise InjectedStreamError("injected provider error")
                        if mode == "end-once":
                            return
                        stalled = True
            finally:
                try:
                    if faulty and mode == "stream-completed":
                        try:
                            await asyncio.Event().wait()
                        except asyncio.CancelledError:
                            await asyncio.Event().wait()
                finally:
                    if (close := getattr(inner, "aclose", None)) is not None:
                        with contextlib.suppress(Exception):
                            await close()
        return stream()
    return open_faulty
