import { describe, expect, it } from 'vitest'
import { goalScore, meetsThreshold, tenths } from '../src/goals/scoring'
import { qualifySession, sessionEligible, sessionMinutes, type AssignmentFacts, type GoalFacts, type SessionFacts } from '../src/goals/qualification'
import { thresholdAllowed } from '../src/goals/constants'

const scores = (o: Record<string, number | null> = {}) => ({ clarity: 8, confidence: 8, engagement: 8, structure: 8, conciseness: 8, pacing: 6.5, delivery: null, emotionalControl: null, ...o })
const pace = { status: 'available', source: 'validated_turn_audio', origin: 'live_logical_turns', totalWords: 40, speakingSeconds: 20, samples: 2, estimatedSamples: 0,
  coverage: 1, confidence: 'high', sourceComposition: { wordTimestampSamples: 0, validatedTurnAudioSamples: 2 } }
const T0 = new Date('2027-01-05T10:00:00Z')
const session = (over: Partial<SessionFacts> = {}): SessionFacts => ({
  id: 's1', userId: 'u1', module: 'elevate', purpose: 'COMMUNICATION', focusArea: 'clarity', startedAt: T0, endedAt: new Date(T0.getTime() + 600_000),
  durationSec: 600, discardedAt: null, progressPulseStatus: 'tracked', preparationOwned: false, segmentSeconds: null,
  skillScores: { scores: scores() }, processingStatus: { pace }, hasMetrics: true, ...over })
const goal = (over: Partial<GoalFacts> = {}): GoalFacts => ({ id: 'g1', status: 'active', focusArea: 'clarity', targetSessions: 3, minMinutes: 5, thresholdScore: null, criteriaVersion: 1, ...over })
const assignment = (over: Partial<AssignmentFacts> = {}): AssignmentFacts => ({ id: 'a1', assignedAt: new Date('2027-01-01T00:00:00Z'), removedAt: null, ...over })

describe('goal score selection', () => {
  it('uses the raw focus-skill score, never a smoothed Pulse score', () => {
    expect(goalScore('clarity', { scores: scores({ clarity: 7.4 }) }, null)).toEqual({ kind: 'score', value: 7.4, basis: 'clarity' })
    expect(goalScore('conciseness', { scores: scores({ conciseness: 0 }) }, null)).toEqual({ kind: 'score', value: 0, basis: 'conciseness' })
  })
  it('uses the overall report score for Any and says so', () => {
    const result = goalScore(null, { scores: scores() }, { pace })
    expect(result.kind).toBe('score')
    expect(result).toMatchObject({ basis: 'overall' })
    expect(goalScore(null, { scores: scores({ clarity: null }) }, null)).toEqual({ kind: 'missing', reason: 'no_overall_score', basis: 'overall' })
  })
  it('applies the pace-evidence gate to pacing', () => {
    expect(goalScore('pacing', { scores: scores() }, { pace })).toEqual({ kind: 'score', value: 6.5, basis: 'pacing' })
    expect(goalScore('pacing', { scores: scores() }, null)).toEqual({ kind: 'missing', reason: 'pacing_unmeasurable', basis: 'pacing' })
    expect(goalScore('pacing', { scores: scores() }, { pace: { ...pace, estimatedSamples: 1 } })).toMatchObject({ kind: 'missing' })
  })
  it('treats absent, stringified and out-of-range scores as missing, never a guessed grade', () => {
    for (const bad of [null, undefined, {}, { scores: {} }, { scores: { clarity: '8' } }, { scores: { clarity: 11 } }, { scores: { clarity: -1 } }, { scores: { clarity: Number.NaN } }]) {
      expect(goalScore('clarity', bad, null)).toEqual({ kind: 'missing', reason: 'no_skill_score', basis: 'clarity' })
    }
    expect(goalScore('filler_words', { scores: scores() }, null).kind).toBe('missing')
  })
  it('compares in integer tenths at the boundary', () => {
    expect(tenths(6.95)).toBe(70)
    expect(meetsThreshold(7.0, 7.0)).toBe(true)
    expect(meetsThreshold(6.9, 7.0)).toBe(false)
    expect(meetsThreshold(0.1 + 0.2, 0.3)).toBe(true)
    expect(thresholdAllowed(null)).toBe(true)
    expect(thresholdAllowed('clarity')).toBe(true)
    expect(thresholdAllowed('filler_words')).toBe(false)
    expect(thresholdAllowed('action_items')).toBe(false)
  })
})

describe('session minutes', () => {
  it('sums ended segments when they exist, even when that is zero', () => {
    expect(sessionMinutes(session({ segmentSeconds: 359 }))).toBe(5)
    expect(sessionMinutes(session({ segmentSeconds: 0, durationSec: 3600 }))).toBe(0)
  })
  it('clamps a reported duration to the session span and treats null as zero', () => {
    expect(sessionMinutes(session({ durationSec: 99_999 }))).toBe(10)         // span is 10 minutes
    expect(sessionMinutes(session({ durationSec: null }))).toBe(0)
    expect(sessionMinutes(session({ durationSec: -5 }))).toBe(0)
    expect(sessionMinutes(session({ endedAt: null }))).toBe(0)
  })
})

describe('qualification', () => {
  it('counts an eligible, tracked, long-enough session on the goal focus', () => {
    expect(qualifySession(session(), goal(), assignment())).toMatchObject({ qualifies: true, reason: 'counted', minutes: 10 })
  })
  it('explains every reason a session does not count, in the order a learner can act on them', () => {
    const reason = (s: Partial<SessionFacts>, g: Partial<GoalFacts> = {}, a: Partial<AssignmentFacts> = {}) => qualifySession(session(s), goal(g), assignment(a)).reason
    expect(reason({ module: 'interview' })).toBe('not_eligible')
    expect(reason({ purpose: 'INTERVIEW' })).toBe('not_eligible')
    expect(reason({ preparationOwned: true })).toBe('not_eligible')
    expect(reason({ focusArea: 'snapshot' }, { focusArea: null })).toBe('not_eligible')
    expect(reason({ discardedAt: new Date() })).toBe('discarded')
    expect(reason({ endedAt: null })).toBe('not_ended')
    expect(reason({ progressPulseStatus: 'skipped' })).toBe('skipped')
    expect(reason({ progressPulseStatus: null })).toBe('not_tracked')
    expect(reason({}, {}, { removedAt: new Date() })).toBe('removed')
    expect(reason({ startedAt: new Date('2026-12-31T23:59:59Z') })).toBe('before_assignment')
    expect(reason({ focusArea: 'pacing' })).toBe('focus_differs')
    expect(reason({ segmentSeconds: 120 })).toBe('too_short')
  })
  it('Any counts every eligible focus; a focus goal rejects others without a warning for Any', () => {
    expect(qualifySession(session({ focusArea: 'pacing' }), goal({ focusArea: null }), assignment()).qualifies).toBe(true)
    expect(qualifySession(session({ focusArea: null }), goal({ focusArea: null }), assignment()).qualifies).toBe(true)
    expect(qualifySession(session({ focusArea: null }), goal({ focusArea: 'clarity' }), assignment()).reason).toBe('focus_differs')
  })
  it('applies the threshold per type: pending, missing, below, equal', () => {
    const g = goal({ thresholdScore: 8 })
    expect(qualifySession(session({ hasMetrics: false, skillScores: null }), g, assignment()).reason).toBe('pending_analysis')
    expect(qualifySession(session({ skillScores: { scores: scores({ clarity: null }) } }), g, assignment()).reason).toBe('no_skill_score')
    expect(qualifySession(session({ skillScores: { scores: scores({ clarity: 7.9 }) } }), g, assignment())).toMatchObject({ reason: 'below_threshold', score: { value: 7.9, threshold: 8, basis: 'clarity' } })
    expect(qualifySession(session({ skillScores: { scores: scores({ clarity: 8 }) } }), g, assignment()).qualifies).toBe(true)
    expect(qualifySession(session({ focusArea: 'pacing', processingStatus: null }), goal({ focusArea: 'pacing', thresholdScore: 5 }), assignment()).reason).toBe('pacing_unmeasurable')
    expect(qualifySession(session({ skillScores: { scores: scores({ clarity: null }) } }), goal({ focusArea: null, thresholdScore: 5 }), assignment()).reason).toBe('no_overall_score')
  })
  it('never evaluates a threshold for filler words or action items; those goals count on sessions and minutes', () => {
    const g = goal({ focusArea: 'filler_words', thresholdScore: 9 })
    expect(qualifySession(session({ focusArea: 'filler_words', hasMetrics: false, skillScores: null }), g, assignment()).qualifies).toBe(true)
  })
  it('keeps the eligibility check separate so the results screen can ask it alone', () => {
    expect(sessionEligible(session())).toBeNull()
    expect(sessionEligible(session({ progressPulseStatus: 'skipped' }))).toBe('skipped')
  })
})
