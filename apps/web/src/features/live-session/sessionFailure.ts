export const sessionFailures = {
  AI_ACCESS_UNAVAILABLE: { label: 'AI service unavailable', hint: 'The AI could not respond. Please pause or leave this session and try again shortly.' },
  AI_RESPONSE_UNAVAILABLE: { label: 'AI response failed', hint: 'The AI could not finish its response. Try speaking again, or leave and reconnect.' },
  SPEECH_INPUT_UNAVAILABLE: { label: 'Speech recognition unavailable', hint: 'Your speech could not be processed. Please leave and reconnect.' },
  SPEECH_OUTPUT_UNAVAILABLE: { label: 'AI audio unavailable', hint: 'The AI could not play its response. Please leave and reconnect.' },
  VOICE_SERVICE_UNAVAILABLE: { label: 'Voice service unavailable', hint: 'This voice session encountered a problem. Please leave and reconnect.' },
} as const
export type SessionFailure = typeof sessionFailures[keyof typeof sessionFailures]
export function parseSessionFailure(payload: { type?: unknown; code?: unknown }): SessionFailure | null {
  if (payload.type !== 'session_error' || typeof payload.code !== 'string' || !Object.prototype.hasOwnProperty.call(sessionFailures, payload.code)) return null
  return sessionFailures[payload.code as keyof typeof sessionFailures]
}
