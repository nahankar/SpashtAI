import { describe, expect, it } from 'vitest'
import { elevateReportScore, replayReportScore } from '../src/workspaces/scoreSummaries'
import { calculateWeightedOverallScore } from '../src/analytics/skillScores'
import { replayResultView } from '../src/lib/replay-result-view'
import { transcriptRevision } from '../src/lib/replay-evidence'

const core = (value: number) => ({ clarity: value, confidence: value, engagement: value, structure: value, conciseness: value, pacing: 10, delivery: null, emotionalControl: null })
const pace = { status: 'available', source: 'validated_turn_audio', origin: 'live_logical_turns', totalWords: 40, speakingSeconds: 20, samples: 2, estimatedSamples: 0,
  coverage: 1, confidence: 'high', sourceComposition: { wordTimestampSamples: 0, validatedTurnAudioSamples: 2 } }

describe('learner report overall score eligibility', () => {
  it('uses the existing weighted session score and excludes unsupported pace', () => {
    const scores = core(8)
    expect(elevateReportScore({ scores }, null)).toBe(8)
    expect(elevateReportScore({ scores }, { pace })).toBe(calculateWeightedOverallScore(scores))
    expect(elevateReportScore({ scores }, { pace: { ...pace, estimatedSamples: 1 } })).toBe(8)
  })
  it('retains genuine zero scores and refuses absent, incomplete, invalid and stringified scores', () => {
    expect(elevateReportScore({ scores: core(0) }, null)).toBe(0)
    for (const input of [null, {}, { scores: {} }, { scores: { ...core(8), clarity: null } }, { scores: { ...core(8), confidence: '9' } },
      { scores: { ...core(8), structure: 11 } }, { scores: { ...core(8), conciseness: -1 } }, { scores: { ...core(8), engagement: NaN } }]) {
      expect(elevateReportScore(input, null)).toBeNull()
    }
  })
  const fixture = () => {
    const segments = [{ speaker: 'Learner', text: Array.from({ length: 50 }, (_, i) => `private${i}`).join(' ') }]
    const revision = transcriptRevision(segments)
    const selection = { speaker: 'Learner', transcriptRevision: revision, recordingSignature: null, revision: 'selection-1', provenance: 'user_confirmed' as const }
    const result = { structuredTranscript: segments, transcriptionSource: 'pasted', skillScores: { scores: core(7.8) }, overallScore: 10,
      deliveryEvidence: { version: 'replay-delivery-v1', recording: null, transcriptRevision: revision, transcriptSource: 'pasted', words: null,
        supplementaryTranscript: null, analysisSelectionRevision: selection.revision } }
    return { result, selection }
  }
  it('matches the current Replay result, not legacy/default overallScore or unverified pace', () => {
    const { result, selection } = fixture()
    expect(replayReportScore(result, selection)).toBe(replayResultView(result, selection).result.overallScore)
    expect(replayReportScore(result, selection)).toBe(7.8)
    expect(replayReportScore({ ...result, skillScores: { scores: core(0) } }, selection)).toBe(0)
  })
  it('refuses unconfirmed speakers, stale selections, changed transcripts and legacy results', () => {
    const { result, selection } = fixture()
    expect(replayReportScore(result, null)).toBeNull()
    expect(replayReportScore(result, { ...selection, revision: 'new-selection' })).toBeNull()
    expect(replayReportScore({ ...result, structuredTranscript: [{ speaker: 'Learner', text: 'changed private transcript' }] }, selection)).toBeNull()
    expect(replayReportScore({ ...result, deliveryEvidence: null }, selection)).toBeNull()
    expect(replayReportScore({ ...result, deliveryEvidence: { ...result.deliveryEvidence, assessmentGate: 'insufficient_speech' } }, selection)).toBeNull()
    expect(replayReportScore({ ...result, skillScores: { scores: { clarity: 10 } } }, selection)).toBeNull()
  })
})
