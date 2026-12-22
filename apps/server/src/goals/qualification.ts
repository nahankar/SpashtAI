import { goalScore, meetsThreshold } from './scoring'
import { thresholdAllowed } from './constants'

/** What the evaluator needs to know about the session. Pure data, so the rule is unit-testable. */
export interface SessionFacts {
  id: string
  userId: string
  module: string
  purpose: string
  focusArea: string | null
  startedAt: Date
  endedAt: Date | null
  durationSec: number | null
  discardedAt: Date | null
  progressPulseStatus: string | null
  preparationOwned: boolean
  /** Sum of ended SessionSegment.activeDurationSec, or null when the session has no segments. */
  segmentSeconds: number | null
  skillScores: unknown
  processingStatus: unknown
  hasMetrics: boolean
}

export interface GoalFacts {
  id: string
  status: string
  focusArea: string | null
  targetSessions: number
  minMinutes: number | null
  thresholdScore: number | null
  criteriaVersion: number
}

export interface AssignmentFacts { id: string; assignedAt: Date; removedAt: Date | null }

/** Reasons a session does or does not count; the results screen and goal card show these. */
export type CreditReason =
  | 'counted' | 'not_eligible' | 'not_ended' | 'discarded' | 'skipped' | 'not_tracked' | 'before_assignment' | 'focus_differs'
  | 'too_short' | 'pending_analysis' | 'no_overall_score' | 'no_skill_score' | 'pacing_unmeasurable' | 'below_threshold' | 'removed' | 'goal_archived'

export interface Qualification {
  qualifies: boolean
  reason: CreditReason
  minutes: number
  /** Present when a threshold was evaluated. */
  score?: { value: number | null; threshold: number; basis: string }
}

/** Active minutes: the segment sum when segments exist, otherwise the reported duration clamped to the session's own span. */
export function sessionMinutes(facts: Pick<SessionFacts, 'segmentSeconds' | 'durationSec' | 'startedAt' | 'endedAt'>): number {
  let seconds: number
  if (facts.segmentSeconds !== null) seconds = facts.segmentSeconds
  else {
    const span = facts.endedAt ? Math.max(0, Math.floor((facts.endedAt.getTime() - facts.startedAt.getTime()) / 1000)) : 0
    seconds = Math.min(Math.max(0, facts.durationSec ?? 0), span)
  }
  return Math.floor(Math.max(0, seconds) / 60)
}

/** Standalone Elevate communication practice that can feed Progress Pulse (mirrors isPulseEligible plus the module). */
export function sessionEligible(facts: SessionFacts): CreditReason | null {
  if (facts.module !== 'elevate' || facts.purpose !== 'COMMUNICATION' || facts.preparationOwned || facts.focusArea === 'snapshot') return 'not_eligible'
  if (facts.discardedAt) return 'discarded'
  if (!facts.endedAt) return 'not_ended'
  if (facts.progressPulseStatus === 'skipped') return 'skipped'
  if (facts.progressPulseStatus !== 'tracked') return 'not_tracked'
  return null
}

/** The single qualification rule. Check order is the order a learner can act on. */
export function qualifySession(facts: SessionFacts, goal: GoalFacts, assignment: AssignmentFacts): Qualification {
  const minutes = sessionMinutes(facts)
  const ineligible = sessionEligible(facts)
  if (ineligible) return { qualifies: false, reason: ineligible, minutes }
  if (assignment.removedAt) return { qualifies: false, reason: 'removed', minutes }
  if (facts.startedAt.getTime() < assignment.assignedAt.getTime()) return { qualifies: false, reason: 'before_assignment', minutes }
  if (goal.focusArea !== null && goal.focusArea !== facts.focusArea) return { qualifies: false, reason: 'focus_differs', minutes }
  if (goal.minMinutes !== null && minutes < goal.minMinutes) return { qualifies: false, reason: 'too_short', minutes }
  if (goal.thresholdScore !== null && thresholdAllowed(goal.focusArea)) {
    if (!facts.hasMetrics || facts.skillScores === null || facts.skillScores === undefined) {
      return { qualifies: false, reason: 'pending_analysis', minutes, score: { value: null, threshold: goal.thresholdScore, basis: goal.focusArea ?? 'overall' } }
    }
    const score = goalScore(goal.focusArea, facts.skillScores, facts.processingStatus)
    if (score.kind === 'missing') return { qualifies: false, reason: score.reason, minutes, score: { value: null, threshold: goal.thresholdScore, basis: score.basis } }
    if (!meetsThreshold(score.value, goal.thresholdScore)) {
      return { qualifies: false, reason: 'below_threshold', minutes, score: { value: score.value, threshold: goal.thresholdScore, basis: score.basis } }
    }
  }
  return { qualifies: true, reason: 'counted', minutes }
}
