"""Recognizer supervision for Elevate's streaming speech recognition (shared with Interview).

The learner's recognizer stream is replaced when it stops returning results for voiced input, fails or ends early
(see recognition_supervisor). While recognition stays unavailable the learner sees the existing 'Recovering...'
session state, and 'Ready' once results resume. Each user turn a restart touched keeps a recognition_integrity
note in its stored turn metrics: counts and seconds only, never words or audio.
"""
import logging
from collections.abc import AsyncIterable, AsyncIterator, Callable

from recognition_supervisor import (
    RecognizerWatch, ReplayBoundary, dev_stt_fault, inject_stt_fault, recognized, supervise_recognizer,
)

logger = logging.getLogger("spashtai-agent.recognition")


def supervision_applies(effective_backend: str | None, stt_provider: str | None) -> bool:
    """Only a streaming recognizer with partial results is supervised. Batch Whisper returns nothing until an
    utterance ends, so a progress check would misfire; Nova Sonic has no separate recognizer."""
    return effective_backend == "pipeline-bedrock" and (stt_provider or "").strip().lower() == "transcribe"


class ElevateRecognition:
    def __init__(self, *, turn_index: Callable[[], int], publish_state: Callable[[str], None],
                 watch: RecognizerWatch | None = None, fault: str | None = None):
        self.watch = watch or RecognizerWatch()
        self.fault = fault
        self._turn_index = turn_index
        self._publish_state = publish_state
        self.integrity: dict[int, dict] = {}
        self.unavailable = False
        self.results = ReplayBoundary(label="elevate", on_outcome=self.on_boundary)

    @classmethod
    def from_environment(cls, **kwargs) -> "ElevateRecognition":
        return cls(fault=dev_stt_fault(), **kwargs)

    def speech_started(self, at: float | None = None) -> None:
        self.watch.speech_started(at)

    def speech_ended(self, at: float | None = None) -> None:
        self.watch.speech_ended(at)

    def provider(self, open_stream: Callable[[AsyncIterable], AsyncIterable]) -> Callable[[AsyncIterable], AsyncIterable]:
        """The provider stream for one recognition pipeline (the local-only fault applied when enabled), with each
        result timed and a replacement's replay boundary checked."""
        return self.results.wrap(inject_stt_fault(open_stream, self.fault) if self.fault else open_stream)

    def note(self, turn_index: int) -> dict | None:
        return self.integrity.get(turn_index)

    def _current_turn(self) -> int:
        try:
            return self._turn_index()
        except Exception:
            return 0

    def _note(self, index: int) -> dict:
        return self.integrity.setdefault(index, {"restarts": 0, "replayedSeconds": 0.0, "lostSeconds": 0.0,
                                                 "unavailable": False, "recovered": False})

    def on_boundary(self, outcome: str) -> None:
        """A replacement's first words may repeat committed speech (kept): the turn's transcript may hold a
        repeated word at the recovery point."""
        if outcome == "unverified":
            self._note(self._current_turn())["boundaryUnverified"] = True

    def on_issue(self, kind: str, detail: dict) -> None:
        index = self._current_turn()
        note = self._note(index)
        if kind == "restarted":
            note["restarts"] += 1
            note["replayedSeconds"] = round(note["replayedSeconds"] + float(detail.get("replayedSeconds") or 0.0), 1)
            note["lostSeconds"] = round(note["lostSeconds"] + float(detail.get("lostSeconds") or 0.0), 1)
        elif kind == "unavailable":
            note["unavailable"] = True
            self.unavailable = True
            self._publish_state("recovering")
        elif kind == "recovered":
            note["recovered"] = True
            self.unavailable = False
            self._publish_state("ready")
        logger.info("elevate_recognition %s turn=%d restarts=%d lost_s=%.1f", kind, index, note["restarts"], note["lostSeconds"])

    async def supervise(self, audio: AsyncIterable, open_stream: Callable[[AsyncIterable], AsyncIterable]) -> AsyncIterator:
        """Yield recognizer events for `audio`, replacing a stream that stops responding. Each stream is opened
        with `open_stream`, which receives exactly the frames sent to that stream (replayed audio first) and must
        read the provider through `provider()`: only timed results count as recognizer progress."""
        self.watch.new_stream()
        self.results.reset()
        async for event in supervise_recognizer(audio, open_stream, self.watch, self.results.opened,
                                                on_issue=self.on_issue, on_stream=self.results.streamed,
                                                on_replay=self.results.replaying, label="elevate"):
            if (result := recognized(event)) is not None and (result.final or result.has_words):
                self.watch.result(result.final, result.covered_until)
            yield event
