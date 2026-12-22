import { describe, expect, it } from 'vitest'
import { ApiError } from '@/lib/api-client'
import type { GoalCard } from '@/lib/goals-api'
import { criteriaSummary, daysLeft, dueText, REASON_TEXT, thresholdText } from '@/lib/goalStatus'
import { classifyGoalsError, identityKey, isCurrent, visibleState, type Held } from './goalsIdentity'
import { validateCriteria } from './goalCriteria'

const goal = (over: Partial<GoalCard> = {}): GoalCard => ({
  assignmentId: 'a1', goalId: 'g1', source: 'admin', title: 'Clear speaking', description: null, focusArea: 'clarity', targetSessions: 5, minMinutes: 5,
  thresholdScore: null, thresholdType: null, dueDate: '2099-01-31', effectiveDueDate: '2099-01-31', extended: false, timeZone: 'Asia/Kolkata', archived: false,
  locked: false, status: 'in_progress', onTime: 2, total: 2, lastCountedAt: null, completedAt: null, assignedAt: '2098-01-01T00:00:00Z', via: 'rule', ...over,
})

describe('goals wording', () => {
  it('names which score a threshold compares', () => {
    expect(thresholdText({ thresholdScore: 7.5, thresholdType: 'skill', focusArea: 'clarity' })).toBe('Clarity score of at least 7.5 in a session')
    expect(thresholdText({ thresholdScore: 6, thresholdType: 'overall', focusArea: null })).toBe('Overall score of at least 6 in a session')
    expect(thresholdText({ thresholdScore: null, thresholdType: null, focusArea: 'clarity' })).toBeNull()
    expect(criteriaSummary(goal({ thresholdScore: 6, thresholdType: 'overall', focusArea: null }))).toContain('Any focus · 5+ min each · Overall score of at least 6')
  })
  it('never calls a late completion on time, and shows extensions and goal-local dates', () => {
    expect(dueText(goal({ status: 'completed_late', completedAt: '2099-02-03T00:00:00Z' }))).toMatch(/^Completed /)
    expect(dueText(goal({ effectiveDueDate: '2000-01-01', extended: true }), new Date('2000-02-01T00:00:00Z'))).toBe('Was due Jan 1, 2000 (extended for you)')
    // 18:00 UTC on 31 Jan is already 1 Feb in Kolkata: the goal's own zone decides "today".
    expect(daysLeft({ effectiveDueDate: '2000-02-01', timeZone: 'Asia/Kolkata' }, new Date('2000-01-31T20:00:00Z'))).toBe(0)
    expect(daysLeft({ effectiveDueDate: '2000-02-01', timeZone: 'UTC' }, new Date('2000-01-31T20:00:00Z'))).toBe(1)
  })
  it('has a plain reason for every way a session may not count', () => {
    for (const text of Object.values(REASON_TEXT)) expect(text.length).toBeGreaterThan(5)
    expect(REASON_TEXT.skipped).toMatch(/skipped/i)
    expect(REASON_TEXT.not_tracked).toMatch(/Progress Pulse/)
  })
})

describe('goal form validation', () => {
  const base = { title: 'Goal', description: null, focusArea: 'clarity', targetSessions: 5, minMinutes: 5, thresholdScore: null, dueDate: '2099-01-01' }
  it('accepts a valid goal and explains the first problem otherwise', () => {
    expect(validateCriteria(base)).toBe('')
    expect(validateCriteria({ ...base, title: '  ' })).toMatch(/name/)
    expect(validateCriteria({ ...base, targetSessions: 0 })).toMatch(/Sessions/)
    expect(validateCriteria({ ...base, minMinutes: 500 })).toMatch(/minutes/)
    expect(validateCriteria({ ...base, thresholdScore: 7.55 })).toMatch(/one decimal/)
    expect(validateCriteria({ ...base, thresholdScore: 11 })).toMatch(/between 0 and 10/)
    expect(validateCriteria({ ...base, dueDate: '' })).toMatch(/due date/)
  })
})

describe('goals identity and workspace safety', () => {
  it('keys data by person and workspace', () => {
    expect(identityKey('u1', undefined)).toBe('u1|personal')
    expect(identityKey('u1', 'w1')).not.toBe(identityKey('u2', 'w1'))
    expect(identityKey('u1', 'w1')).not.toBe(identityKey('u1', 'w2'))
    expect(identityKey(undefined, undefined)).toBe('anonymous|personal')
  })
  it('masks data held for a different identity at once', () => {
    const held: Held = { key: identityKey('alice', 'w1'), state: { status: 'ready', goals: [goal({ title: 'Alice goal' })] } }
    expect(visibleState(held, identityKey('alice', 'w1')).status).toBe('ready')
    expect(visibleState(held, identityKey('bob', 'w1'))).toEqual({ status: 'loading' })
    expect(visibleState(held, identityKey('alice', 'w2'))).toEqual({ status: 'loading' })
  })
  it('applies a response or write result only while its identity is still current', () => {
    expect(isCurrent(identityKey('alice', 'w1'), identityKey('alice', 'w1'))).toBe(true)
    expect(isCurrent(identityKey('bob', 'w1'), identityKey('alice', 'w1'))).toBe(false)
    expect(isCurrent(identityKey('alice', 'w2'), identityKey('alice', 'w1'))).toBe(false)
  })
  it('treats 403 and 404 as "Goals is off here" and shows other failures', () => {
    expect(classifyGoalsError(new ApiError('Goals is not available', 403, 'FEATURE_DISABLED'))).toEqual({ status: 'off' })
    expect(classifyGoalsError(new ApiError('nope', 404))).toEqual({ status: 'off' })
    expect(classifyGoalsError(new ApiError('boom', 500))).toEqual({ status: 'error', message: 'boom' })
  })
})
