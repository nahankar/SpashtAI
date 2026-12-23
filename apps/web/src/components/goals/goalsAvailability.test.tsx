// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setActiveWorkspace } from '@/workspaces/activeWorkspace'

const auth = vi.hoisted(() => ({ user: { id: 'learner-a' } }))
const api = vi.hoisted(() => ({ goalsAvailable: vi.fn(), listGoals: vi.fn(), goalsForSession: vi.fn() }))
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => auth }))
vi.mock('@/lib/goals-api', () => api)
import { useGoals } from './useGoals'
import { SessionGoalResult } from './SessionGoalResult'

function List() { const { state } = useGoals(); return <output>{state.status === 'ready' ? state.goals.map(g => g.title).join(',') : state.status}</output> }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r }); return { promise, resolve } }
beforeEach(() => { vi.resetAllMocks(); auth.user = { id: 'learner-a' }; setActiveWorkspace(null); api.listGoals.mockResolvedValue([]); api.goalsForSession.mockResolvedValue([]) })
afterEach(() => { cleanup(); setActiveWorkspace(null) })

describe('Goals availability before protected requests', () => {
  it('does not request goal lists or session outcomes when the pilot is off', async () => {
    api.goalsAvailable.mockResolvedValue(false)
    render(<><List /><SessionGoalResult sessionId="session-a" /></>)
    await screen.findByText('off')
    expect(api.goalsAvailable).toHaveBeenCalledTimes(2)
    expect(api.listGoals).not.toHaveBeenCalled()
    expect(api.goalsForSession).not.toHaveBeenCalled()
    expect(screen.queryByRole('region', { name: 'Goals' })).toBeNull()
  })

  it('loads both data routes when access is available', async () => {
    api.goalsAvailable.mockResolvedValue(true)
    api.listGoals.mockResolvedValue([{ title: 'Speak clearly' }])
    render(<><List /><SessionGoalResult sessionId="session-a" /></>)
    await screen.findByText('Speak clearly')
    await waitFor(() => expect(api.goalsForSession).toHaveBeenCalledWith('session-a'))
    expect(api.listGoals).toHaveBeenCalledTimes(1)
  })

  it('drops late availability after a workspace switch before requesting any data', async () => {
    const late = deferred<boolean>()
    api.goalsAvailable.mockReturnValueOnce(late.promise).mockResolvedValue(false)
    const view = render(<List />)
    setActiveWorkspace({ slug: 'org', workspaceId: 'workspace-b', membershipId: 'm-b', role: 'LEARNER', token: 'test' })
    view.rerender(<List />)
    await screen.findByText('off')
    await act(async () => late.resolve(true))
    expect(api.listGoals).not.toHaveBeenCalled()
    expect(screen.getByText('off')).toBeTruthy()
  })

  it('drops late availability after a person switch', async () => {
    const late = deferred<boolean>()
    api.goalsAvailable.mockReturnValueOnce(late.promise).mockResolvedValue(false)
    const view = render(<><List /><SessionGoalResult sessionId="session-a" /></>)
    auth.user = { id: 'learner-b' }
    view.rerender(<><List /><SessionGoalResult sessionId="session-a" /></>)
    await screen.findByText('off')
    await act(async () => late.resolve(true))
    expect(api.listGoals).not.toHaveBeenCalled()
    expect(api.goalsForSession).not.toHaveBeenCalled()
  })

  it('does not request outcomes for a session whose availability reply arrived after navigation', async () => {
    const late = deferred<boolean>()
    api.goalsAvailable.mockReturnValueOnce(late.promise).mockResolvedValue(false)
    const view = render(<SessionGoalResult sessionId="session-a" />)
    view.rerender(<SessionGoalResult sessionId="session-b" />)
    await waitFor(() => expect(api.goalsAvailable).toHaveBeenCalledTimes(2))
    await act(async () => late.resolve(true))
    expect(api.goalsForSession).not.toHaveBeenCalled()
  })

  it('does not request outcomes after unmount', async () => {
    const late = deferred<boolean>()
    api.goalsAvailable.mockReturnValue(late.promise)
    const view = render(<SessionGoalResult sessionId="session-a" />)
    view.unmount()
    await act(async () => late.resolve(true))
    expect(api.goalsForSession).not.toHaveBeenCalled()
  })

  it('does not request a goal list after unmount', async () => {
    const late = deferred<boolean>()
    api.goalsAvailable.mockReturnValue(late.promise)
    const view = render(<List />)
    view.unmount()
    await act(async () => late.resolve(true))
    expect(api.listGoals).not.toHaveBeenCalled()
  })

  it('does not fall through to data calls if the availability check fails', async () => {
    api.goalsAvailable.mockRejectedValue(new Error('Network unavailable'))
    render(<><List /><SessionGoalResult sessionId="session-a" /></>)
    await screen.findByText('error')
    expect(api.listGoals).not.toHaveBeenCalled()
    expect(api.goalsForSession).not.toHaveBeenCalled()
  })
})
