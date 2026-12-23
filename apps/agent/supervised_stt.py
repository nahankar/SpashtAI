"""Let the bounded recognizer supervisor (Interview and Elevate) own provider failures."""

import logging
from livekit.agents.stt import STTError

logger = logging.getLogger("spashtai-agent.supervised_stt")


def keep_session_through_provider_errors(agent) -> None:
    """Keep SDK errors from closing a session before its supervisor can recover.

    The single implementation of Stage 5 aac15c8, deployed first for Interview and
    shared with Elevate's supervision. Use only where the caller already
    supervises/replays the stream and reports lasting failure unavailable.
    The stream still raises its original error; this changes its session-level
    notification, not audio, transcripts, credentials or provider acceptance.
    """
    try:
        recognizer = agent._get_activity_or_raise().stt
    except RuntimeError:
        return
    if recognizer is None or getattr(recognizer, "_spashtai_supervised", False):
        return
    emit = recognizer.emit

    def supervised_emit(event, *args):
        if event == "error" and args and isinstance(args[0], STTError) and not args[0].recoverable:
            logger.warning("recognizer error left to supervision error=%s", type(args[0].error).__name__)
            args = (args[0].model_copy(update={"recoverable": True}), *args[1:])
        return emit(event, *args)

    recognizer.emit = supervised_emit
    recognizer._spashtai_supervised = True
