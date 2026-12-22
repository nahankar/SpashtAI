import { ApiError } from '@/lib/api-client'
import type { GoalCard } from '@/lib/goals-api'

/**
 * The rules that keep Goals data tied to who is looking at it. Kept pure so they are unit-tested without a DOM:
 * the hook (useGoals) and the results component apply exactly these functions.
 */
export type GoalsState = { status: 'loading' } | { status: 'off' } | { status: 'error'; message: string } | { status: 'ready'; goals: GoalCard[] }
export interface Held { key: string; state: GoalsState }

/** What may be rendered for `currentKey`: data held for any other person or workspace is masked at once, never shown. */
export const visibleState = (held: Held, currentKey: string): GoalsState => (held.key === currentKey ? held.state : { status: 'loading' })

/** A response or write result is applied only while the identity that asked for it is still the current one. */
export const isCurrent = (latestKey: string, requestKey: string): boolean => latestKey === requestKey

/** 403/404 from the Goals API means "not available here" (kill switch, workspace or member access): render nothing. */
export function classifyGoalsError(error: unknown): GoalsState {
  if (error instanceof ApiError && (error.status === 403 || error.status === 404)) return { status: 'off' }
  return { status: 'error', message: error instanceof Error ? error.message : 'Unable to load goals' }
}

export const identityKey = (userId: string | undefined, workspaceId: string | undefined): string => `${userId ?? 'anonymous'}|${workspaceId ?? 'personal'}`

/** Generic form of `visibleState` for any held result: data kept for another identity or resource is never returned. */
export const visibleHeld = <H extends { key: string }>(held: H, currentKey: string): H | { key: string; data?: undefined; error: string } =>
  (held.key === currentKey ? held : { key: currentKey, error: '' })
