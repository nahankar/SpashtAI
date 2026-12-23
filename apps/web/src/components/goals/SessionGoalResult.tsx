import { useEffect, useRef, useState } from 'react'
import { CheckCircle2, Clock, Info, Target } from 'lucide-react'
import { goalsAvailable, goalsForSession, type SessionGoalOutcome } from '@/lib/goals-api'
import { REASON_TEXT } from '@/lib/goalStatus'
import { useGoalsIdentityKey } from './useGoals'

const POLL_MS = 6000
const POLL_LIMIT = 10

/**
 * On a results page: for each of the learner's goals, did this session count and why not. Renders nothing when Goals is
 * off or the person has no goals. While analysis is pending it re-checks a few times (the server counts it automatically).
 */
export function SessionGoalResult({ sessionId }: { sessionId: string }) {
  const key = useGoalsIdentityKey()
  const [held, setHeld] = useState<{ key: string; sessionId: string; outcomes: SessionGoalOutcome[] } | null>(null)
  const latest = useRef(`${key}|${sessionId}`)
  latest.current = `${key}|${sessionId}`
  useEffect(() => {
    const mine = `${key}|${sessionId}`
    let timer: ReturnType<typeof setTimeout> | undefined
    let attempts = 0
    let stopped = false
    const check = async () => {
      try {
        const available = await goalsAvailable()
        if (stopped || latest.current !== mine) return
        if (!available) { setHeld(null); return }
        const outcomes = await goalsForSession(sessionId)
        if (stopped || latest.current !== mine) return
        setHeld({ key, sessionId, outcomes })
        attempts += 1
        if (outcomes.some(outcome => outcome.reason === 'pending_analysis' || outcome.reason === 'no_overall_score' || outcome.reason === 'no_skill_score') && attempts < POLL_LIMIT) timer = setTimeout(check, POLL_MS)
      } catch {
        if (!stopped && latest.current === mine) setHeld(null)       // Goals off or unavailable: show nothing
      }
    }
    void check()
    return () => { stopped = true; if (timer) clearTimeout(timer) }
  }, [key, sessionId])
  const outcomes = held && held.key === key && held.sessionId === sessionId ? held.outcomes : []
  if (!outcomes.length) return null
  return <section aria-label="Goals" className="grid gap-2 rounded-md border bg-card p-3">
    <h3 className="flex items-center gap-2 text-sm font-semibold"><Target className="h-4 w-4" />Goals</h3>
    <ul className="grid gap-2">{outcomes.map(outcome => <li key={outcome.assignmentId} className="flex items-start gap-2 text-sm">
      {outcome.counted ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" aria-hidden />
        : outcome.reason === 'pending_analysis' ? <Clock className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden /> : <Info className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />}
      <div><p className="font-medium">{outcome.title}</p>
        <p className="text-muted-foreground">{outcome.counted
          ? `This session counted: ${Math.min(outcome.total, outcome.targetSessions)} of ${outcome.targetSessions}.${outcome.completedNow ? (outcome.completedLate ? ' You completed the goal, after its due date.' : ' You completed this goal on time.') : ''}`
          : REASON_TEXT[outcome.reason]}</p></div></li>)}</ul>
  </section>
}
