import { AgentVisualizer, SessionStatusBar } from '@/components/layout/AgentVisualizer'
import { ConnectionStatus } from './ConnectionStatus'
import type { SessionFailure } from '../sessionFailure'

export type RoomStatusOverride = { label: string; hint?: string }
export function LiveRoomStatus({ override, error, isPaused, assistantState }: {
  override?: RoomStatusOverride
  error?: SessionFailure | null
  isPaused: boolean
  assistantState: 'restarting' | 'ready' | 'recovering' | 'unknown'
}) {
  if (error) return <div role="alert" className="w-full rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-destructive">
    <p className="font-semibold">{error.label}</p>
    <p className="mt-1 text-sm">{error.hint}</p>
  </div>
  if (override) return <SessionStatusBar className="bg-muted/20 rounded-lg w-full" label={override.label} hint={override.hint} isPaused />
  return <>
    <div className="flex justify-center w-full mb-2">
      <AgentVisualizer className="bg-muted/20 rounded-lg w-full" isPaused={isPaused} compact />
    </div>
    <ConnectionStatus assistantState={assistantState} />
  </>
}
