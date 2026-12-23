import { useCallback, useEffect, useRef, useState } from 'react'
import { useAuth } from '@/hooks/useAuth'
import { getActiveWorkspace } from '@/workspaces/activeWorkspace'
import { goalsAvailable, listGoals } from '@/lib/goals-api'
import { classifyGoalsError, identityKey, isCurrent, visibleState, type GoalsState, type Held } from './goalsIdentity'

/**
 * Goals data for the signed-in person in the workspace this tab is in. The identity key is part of every state, so:
 *  - when the person or the workspace changes, the previous data is not rendered (it is masked on the very next render,
 *    not after the next fetch lands);
 *  - a response or write that finishes after the identity changed is ignored.
 * 'off' means the server says Goals is not available here (kill switch, workspace or member access): render nothing.
 */
export function useGoalsIdentityKey(): string {
  const { user } = useAuth()
  return identityKey(user?.id, getActiveWorkspace()?.workspaceId)
}

export function useGoals() {
  const key = useGoalsIdentityKey()
  const [held, setHeld] = useState<Held>({ key, state: { status: 'loading' } })
  const latest = useRef(key)
  latest.current = key
  const load = useCallback(async (forKey: string, active: () => boolean = () => true) => {
    try {
      const available = await goalsAvailable()
      if (!active() || !isCurrent(latest.current, forKey)) return
      if (!available) {
        setHeld({ key: forKey, state: { status: 'off' } })
        return
      }
      const goals = await listGoals()
      if (active() && isCurrent(latest.current, forKey)) setHeld({ key: forKey, state: { status: 'ready', goals } })
    } catch (error) {
      if (!active() || !isCurrent(latest.current, forKey)) return
      setHeld({ key: forKey, state: classifyGoalsError(error) })
    }
  }, [])
  useEffect(() => { let active = true; void load(key, () => active); return () => { active = false } }, [key, load])
  const refresh = useCallback(() => load(latest.current), [load])
  /** Runs a write; its refresh is skipped when the person or workspace changed while it was in flight. */
  const mutate = useCallback(async <T,>(write: () => Promise<T>): Promise<T> => {
    const started = latest.current
    const result = await write()
    if (isCurrent(latest.current, started)) await load(started)
    return result
  }, [load])
  const state: GoalsState = visibleState(held, key)
  return { state, refresh, mutate, key }
}
