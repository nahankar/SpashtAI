/** Focus areas a goal may use (null means any Elevate communication session). Mirrors the SQL CHECK on Goal.focusArea. */
export const GOAL_FOCUS_AREAS = ['clarity', 'confidence', 'engagement', 'pacing', 'structure', 'conciseness', 'filler_words', 'action_items'] as const
export type GoalFocusArea = typeof GOAL_FOCUS_AREAS[number]

/** Skills whose own raw score can carry a threshold. Filler words and action items have no 0-10 score key. */
export const THRESHOLD_FOCUS_AREAS = ['clarity', 'confidence', 'engagement', 'pacing', 'structure', 'conciseness'] as const

export function thresholdAllowed(focusArea: string | null): boolean {
  return focusArea === null || (THRESHOLD_FOCUS_AREAS as readonly string[]).includes(focusArea)
}

export const MAX_TARGET_SESSIONS = 200
export const MAX_MIN_MINUTES = 120

/** Learner-facing and API status values (one SQL rule: goal_status). */
export const GOAL_STATUSES = ['suspended', 'completed', 'completed_late', 'closed', 'overdue', 'at_risk', 'in_progress', 'not_started'] as const
export type GoalStatus = typeof GOAL_STATUSES[number]

/** Full verification: a pass never walks more than this many sessions per assignment per run, and resumes next cycle. */
export const VERIFY_PAGE_SIZE = 50
export const VERIFY_SESSIONS_PER_RUN = 200
export const VERIFY_INTERVAL_HOURS = 24
/** Assignments handled per learner-scope run, and Personal assignments per sweep. */
export const ASSIGNMENTS_PER_RUN = 25
export const PERSONAL_ASSIGNMENTS_PER_SWEEP = 500
