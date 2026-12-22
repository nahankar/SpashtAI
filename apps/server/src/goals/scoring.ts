import { assessPaceEvidence, readPersistedPaceEvidence } from '../analytics/pace'
import { elevateReportScore } from '../workspaces/scoreSummaries'
import { THRESHOLD_FOCUS_AREAS } from './constants'

export type GoalScore =
  | { kind: 'score'; value: number; basis: 'overall' | string }
  | { kind: 'missing'; reason: 'no_overall_score' | 'no_skill_score' | 'pacing_unmeasurable'; basis: 'overall' | string }

/**
 * The score a goal threshold is compared with, read from the stored (raw, per-session) scores. Never the smoothed
 * Pulse score. Any focus uses the overall report score (and the UI says "overall score"); a skill focus uses that
 * skill's own score, with the pace-evidence gate for pacing. Callers never ask for filler words or action items.
 */
export function goalScore(focusArea: string | null, skillScores: unknown, processingStatus: unknown): GoalScore {
  if (focusArea === null) {
    const overall = elevateReportScore(skillScores, processingStatus)
    return overall === null ? { kind: 'missing', reason: 'no_overall_score', basis: 'overall' } : { kind: 'score', value: overall, basis: 'overall' }
  }
  if (!(THRESHOLD_FOCUS_AREAS as readonly string[]).includes(focusArea)) return { kind: 'missing', reason: 'no_skill_score', basis: focusArea }
  const scores = skillScores && typeof skillScores === 'object' && !Array.isArray(skillScores)
    ? (skillScores as { scores?: unknown }).scores : null
  const raw = scores && typeof scores === 'object' ? (scores as Record<string, unknown>)[focusArea] : null
  if (focusArea === 'pacing') {
    const pace = readPersistedPaceEvidence(processingStatus)
    const words = pace && typeof pace === 'object' ? Number((pace as Record<string, unknown>).totalWords) || 0 : 0
    if (assessPaceEvidence(pace, words).status !== 'available') return { kind: 'missing', reason: 'pacing_unmeasurable', basis: focusArea }
  }
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= 10
    ? { kind: 'score', value: raw, basis: focusArea }
    : { kind: 'missing', reason: 'no_skill_score', basis: focusArea }
}

/** Integer tenths avoid floating-point noise at the boundary (6.96 cannot occur: scores are rounded at source). */
export const tenths = (value: number) => Math.round(value * 10)
export const meetsThreshold = (score: number, threshold: number) => tenths(score) >= tenths(threshold)
