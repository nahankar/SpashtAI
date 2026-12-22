// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AdminGoalRow, GoalDetail } from './goalsAdminApi'
import { setActiveWorkspace } from '../../activeWorkspace'

const auth = vi.hoisted(() => ({ user: { id: 'admin-1' } as { id: string } | null }))
const api = vi.hoisted(() => ({
  list: vi.fn(), preview: vi.fn(), create: vi.fn(), detail: vi.fn(), update: vi.fn(), remove: vi.fn(), archive: vi.fn(), restore: vi.fn(), duplicate: vi.fn(),
  assign: vi.fn(), recalculate: vi.fn(), sessions: vi.fn(), extend: vi.fn(), removeLearner: vi.fn(), readdLearner: vi.fn(), searchLearners: vi.fn(), exportPath: vi.fn(() => '/x'),
}))
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: auth.user }) }))
vi.mock('./goalsAdminApi', () => ({ adminGoalsApi: api }))
vi.mock('../../shell/context', () => ({
  useWorkspaceShell: () => ({ slug: 'org', snapshot: { workspace: { name: 'Org' }, membership: { role: 'OWNER' }, features: [] } }),
  useWorkspaceData: () => ({ data: [{ id: 'branch', label: 'Branch', options: ['CSE', 'ECE'] }], error: '', loading: false, refresh: () => undefined }),
}))
vi.mock('../ExportButton', () => ({ ExportButton: () => null }))

import { WorkspaceGoalDetail, WorkspaceGoals } from './GoalsAdmin'

beforeAll(() => {
  // Radix primitives in jsdom
  Object.assign(window.HTMLElement.prototype, { scrollIntoView: () => undefined, hasPointerCapture: () => false, releasePointerCapture: () => undefined, setPointerCapture: () => undefined })
  class RO { observe() {} unobserve() {} disconnect() {} }
  ;(globalThis as unknown as { ResizeObserver: typeof RO }).ResizeObserver = RO
})
const row = (id: string, title: string, over: Partial<AdminGoalRow> = {}): AdminGoalRow => ({ id, title, description: null, focusArea: 'clarity', targetSessions: 3, minMinutes: 5, thresholdScore: null,
  dueDate: '2099-01-31', timeZone: 'Asia/Kolkata', status: 'active', audienceMode: 'everyone', autoAssignNew: false, locked: false, assigned: 1, completed: 0, completedLate: 0, atRisk: 0, overdue: 0, suspended: 0, createdAt: '2098-01-01T00:00:00Z', ...over })
const detail = (id: string, title: string, over: Partial<GoalDetail> = {}, goalOver: Partial<AdminGoalRow> = {}): GoalDetail => ({
  goal: { ...row(id, title, goalOver), audience: {}, criteriaVersion: 1 }, removed: 0, removedLearners: [], totalRows: 1,
  rows: [{ assignmentId: `as-${id}`, userId: 'u1', name: 'Asha Rao', email: 'asha@example.org', via: 'rule', assignedAt: '2098-01-02T00:00:00Z', effectiveDueDate: '2099-01-31', extended: false, onTime: 0, total: 0, lastCountedAt: null, completedAt: null, status: 'not_started' }], ...over })
const deferred = <T,>() => { let resolve!: (value: T) => void; let reject!: (error: Error) => void; const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej }); return { promise, resolve, reject } }

beforeEach(() => { Object.values(api).forEach(fn => fn.mockReset()); api.exportPath.mockReturnValue('/x'); auth.user = { id: 'admin-1' }; setActiveWorkspace({ slug: 'org', workspaceId: 'w1', membershipId: 'm1', role: 'OWNER', token: 't' }) })
afterEach(() => { cleanup(); setActiveWorkspace(null) })

function Harness({ initial }: { initial: string }) {
  return <MemoryRouter initialEntries={[initial]}>
    <Routes>
      <Route path="/w/org/admin/goals" element={<WorkspaceGoals />} />
      <Route path="/w/org/admin/goals/:goalId" element={<><Jump /><WorkspaceGoalDetail /></>} />
    </Routes>
  </MemoryRouter>
}
function Jump() {
  const navigate = useNavigate()
  return <><button onClick={() => navigate('/w/org/admin/goals/B')}>go-to-B</button><button onClick={() => navigate('/w/org/admin/goals/A')}>go-to-A</button></>
}

describe('admin create wizard', () => {
  it('moves from the criteria step to the audience step, then creates the goal and opens it', async () => {
    api.list.mockResolvedValue([])
    api.preview.mockResolvedValue({ count: 12 })
    api.create.mockResolvedValue({ id: 'NEW', assigned: 12 })
    api.detail.mockResolvedValue(detail('NEW', 'Brand new'))
    const user = userEvent.setup()
    render(<Harness initial="/w/org/admin/goals" />)
    await user.click(await screen.findByRole('button', { name: /new goal/i }))
    await user.type(await screen.findByLabelText('Goal name'), 'Brand new')
    await user.click(screen.getByRole('button', { name: /next: choose learners/i }))
    // The reviewer's reproduction: the dialog used to close here.
    expect(await screen.findByText('Who is this goal for?')).toBeTruthy()
    expect(await screen.findByText('12 learners match now.')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /create goal/i }))
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1))
    expect(api.create.mock.calls[0][0]).toMatchObject({ title: 'Brand new', targetSessions: 5 })
    expect(api.create.mock.calls[0][1]).toEqual({ mode: 'everyone' })
    expect(await screen.findByRole('heading', { name: 'Brand new' })).toBeTruthy()           // returned to the app on the new goal
  })

  it('goes back to the criteria step without losing what was typed', async () => {
    api.list.mockResolvedValue([])
    api.preview.mockResolvedValue({ count: 1 })
    const user = userEvent.setup()
    render(<Harness initial="/w/org/admin/goals" />)
    await user.click(await screen.findByRole('button', { name: /new goal/i }))
    await user.type(await screen.findByLabelText('Goal name'), 'Keep me')
    await user.click(screen.getByRole('button', { name: /next: choose learners/i }))
    await user.click(await screen.findByRole('button', { name: /^back$/i }))
    expect((await screen.findByLabelText('Goal name') as HTMLInputElement).value).toBe('Keep me')
  })

  it('picks individual learners by search and sends their ids', async () => {
    api.list.mockResolvedValue([])
    api.searchLearners.mockResolvedValue([{ userId: 'u-asha', name: 'Asha Rao', email: 'asha@example.org' }, { userId: 'u-ben', name: 'Ben Roy', email: 'ben@example.org' }])
    api.preview.mockResolvedValue({ count: 1 })
    api.create.mockResolvedValue({ id: 'NEW2', assigned: 1 })
    api.detail.mockResolvedValue(detail('NEW2', 'Pair'))
    const user = userEvent.setup()
    render(<Harness initial="/w/org/admin/goals" />)
    await user.click(await screen.findByRole('button', { name: /new goal/i }))
    await user.type(await screen.findByLabelText('Goal name'), 'Pair')
    await user.click(screen.getByRole('button', { name: /next: choose learners/i }))
    await user.click(await screen.findByLabelText(/chosen learners/i))
    await user.type(await screen.findByLabelText('Search learners'), 'a')
    await user.click(await screen.findByLabelText(/Asha Rao/))
    await user.click(screen.getByRole('button', { name: /create goal/i }))
    await waitFor(() => expect(api.create).toHaveBeenCalled())
    expect(api.create.mock.calls[0][1]).toEqual({ mode: 'individual', userIds: ['u-asha'] })
    expect(api.create.mock.calls[0][2]).toBe(false)                                          // automatic assignment is not offered for chosen learners
  })
})

describe('admin goal detail identity', () => {
  it('never shows goal A while B is the route: the page is masked and no action can target B from A', async () => {
    const a = detail('A', 'Goal A'), b = deferred<GoalDetail>()
    api.detail.mockImplementation((id: string) => id === 'A' ? Promise.resolve(a) : b.promise)
    api.archive.mockResolvedValue({ ok: true })
    const user = userEvent.setup()
    render(<Harness initial="/w/org/admin/goals/A" />)
    expect(await screen.findByRole('heading', { name: 'Goal A' })).toBeTruthy()
    await user.click(screen.getByText('go-to-B'))
    // B has not answered: A must be gone, with nothing clickable that would act on B.
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Goal A' })).toBeNull())
    expect(screen.queryByRole('button', { name: /^archive$/i })).toBeNull()
    await act(async () => { b.resolve(detail('B', 'Goal B')) })
    expect(await screen.findByRole('heading', { name: 'Goal B' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /^archive$/i }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /^archive$/i }))
    await waitFor(() => expect(api.archive).toHaveBeenCalledWith('B'))
  })

  it('drops a late response for a goal the person already left, and a failed navigation shows an error not the old goal', async () => {
    const slowA = deferred<GoalDetail>(), failB = deferred<GoalDetail>()
    api.detail.mockImplementation((id: string) => id === 'A' ? slowA.promise : failB.promise)
    const user = userEvent.setup()
    render(<Harness initial="/w/org/admin/goals/A" />)
    await user.click(screen.getByText('go-to-B'))
    await act(async () => { slowA.resolve(detail('A', 'Goal A')) })                          // arrives after B was requested
    expect(screen.queryByRole('heading', { name: 'Goal A' })).toBeNull()
    await act(async () => { failB.reject(new Error('Goal not found')) })
    expect(await screen.findByText('Goal not found')).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Goal A' })).toBeNull()
  })

  it('resets open dialogs when the goal changes and masks data when the signed-in person or workspace changes', async () => {
    api.detail.mockImplementation((id: string) => Promise.resolve(detail(id, `Goal ${id}`)))
    const user = userEvent.setup()
    const view = render(<Harness initial="/w/org/admin/goals/A" />)
    await user.click(await screen.findByRole('button', { name: /duplicate/i }))
    expect(await screen.findByText('Duplicate goal')).toBeTruthy()
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /^cancel$/i }))
    await waitFor(() => expect(screen.queryByText('Duplicate goal')).toBeNull())
    await user.click(await screen.findByRole('button', { name: /duplicate/i }))
    expect(await screen.findByText('Duplicate goal')).toBeTruthy()
    fireEvent.click(screen.getByText('go-to-B'))                                              // route change while the dialog is open
    await waitFor(() => expect(screen.queryByText('Duplicate goal')).toBeNull())
    expect(screen.queryByText('Duplicate goal')).toBeNull()                                   // a dialog opened for A is gone on B
    expect(await screen.findByRole('heading', { name: 'Goal B' })).toBeTruthy()
    const second = deferred<GoalDetail>()
    api.detail.mockImplementation(() => second.promise)
    auth.user = { id: 'admin-2' }
    view.rerender(<Harness initial="/w/org/admin/goals/B" />)
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Goal B' })).toBeNull())  // previous person's data is masked at once
  })
})

describe('pending continuations after leaving the goal', () => {
  it('a Duplicate reply for goal A does not navigate away from goal B', async () => {
    const copy = deferred<{ id: string }>()
    api.detail.mockImplementation((id: string) => Promise.resolve(detail(id, `Goal ${id}`)))
    api.duplicate.mockReturnValue(copy.promise)
    const user = userEvent.setup()
    render(<Harness initial="/w/org/admin/goals/A" />)
    await user.click(await screen.findByRole('button', { name: /duplicate/i }))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /^duplicate$/i }))
    await waitFor(() => expect(api.duplicate).toHaveBeenCalledWith('A', expect.any(String)))
    fireEvent.click(screen.getByText('go-to-B'))
    expect(await screen.findByRole('heading', { name: 'Goal B' })).toBeTruthy()
    await act(async () => { copy.resolve({ id: 'COPY' }) })
    expect(screen.getByRole('heading', { name: 'Goal B' })).toBeTruthy()                       // still on B, not yanked to the copy
    expect(api.detail).not.toHaveBeenCalledWith('COPY', expect.anything())
  })

  it('normal success: Duplicate opens the copy', async () => {
    api.detail.mockImplementation((id: string) => Promise.resolve(detail(id, `Goal ${id}`)))
    api.duplicate.mockResolvedValue({ id: 'B' })
    const user = userEvent.setup()
    render(<Harness initial="/w/org/admin/goals/A" />)
    await user.click(await screen.findByRole('button', { name: /duplicate/i }))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /^duplicate$/i }))
    expect(await screen.findByRole('heading', { name: 'Goal B' })).toBeTruthy()
  })

  it('a create reply does not open the new goal after the admin left the Goals list', async () => {
    const made = deferred<{ id: string; assigned: number }>()
    api.list.mockResolvedValue([])
    api.preview.mockResolvedValue({ count: 3 })
    api.create.mockReturnValue(made.promise)
    api.detail.mockImplementation((id: string) => Promise.resolve(detail(id, `Goal ${id}`)))
    const user = userEvent.setup()
    function Leave() { const navigate = useNavigate(); return <button onClick={() => navigate('/w/org/admin/goals/B')}>leave</button> }
    render(<MemoryRouter initialEntries={['/w/org/admin/goals']}><Leave /><Routes>
      <Route path="/w/org/admin/goals" element={<WorkspaceGoals />} /><Route path="/w/org/admin/goals/:goalId" element={<WorkspaceGoalDetail />} /></Routes></MemoryRouter>)
    await user.click(await screen.findByRole('button', { name: /new goal/i }))
    await user.type(await screen.findByLabelText('Goal name'), 'Slow create')
    await user.click(screen.getByRole('button', { name: /next: choose learners/i }))
    await user.click(await screen.findByRole('button', { name: /create goal/i }))
    await waitFor(() => expect(api.create).toHaveBeenCalled())
    fireEvent.click(screen.getByText('leave'))
    expect(await screen.findByRole('heading', { name: 'Goal B' })).toBeTruthy()
    await act(async () => { made.resolve({ id: 'NEW', assigned: 3 }) })
    expect(screen.getByRole('heading', { name: 'Goal B' })).toBeTruthy()
  })

  it('an Assign reply for goal A does not write a notice onto goal B', async () => {
    const done = deferred<{ assigned: number }>()
    api.detail.mockImplementation((id: string) => Promise.resolve(detail(id, `Goal ${id}`)))
    api.preview.mockResolvedValue({ count: 2 })
    api.assign.mockReturnValue(done.promise)
    const user = userEvent.setup()
    render(<Harness initial="/w/org/admin/goals/A" />)
    await user.click(await screen.findByRole('button', { name: /assign more/i }))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /^assign$/i }))
    await waitFor(() => expect(api.assign).toHaveBeenCalled())
    fireEvent.click(screen.getByText('go-to-B'))
    expect(await screen.findByRole('heading', { name: 'Goal B' })).toBeTruthy()
    await act(async () => { done.resolve({ assigned: 2 }) })
    expect(screen.queryByText(/newly assigned|new learners? assigned|2 new/i)).toBeNull()
  })
})

describe('admin completion table paging', () => {
  it('shows a total and pages through learners beyond the first page', async () => {
    const page1 = detail('A', 'Big goal', { totalRows: 250 })
    api.detail.mockImplementation((_id: string, offset = 0) => Promise.resolve(offset === 0 ? page1 : detail('A', 'Big goal', { totalRows: 250, rows: [{ ...page1.rows[0], assignmentId: 'p2', name: 'Second Pager', email: 'p2@example.org' }] })))
    const user = userEvent.setup()
    render(<Harness initial="/w/org/admin/goals/A" />)
    expect(await screen.findByText(/1–1 of 250/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /next page/i }))
    expect(await screen.findByText('Second Pager')).toBeTruthy()
    expect(api.detail).toHaveBeenLastCalledWith('A', 100)
    expect(screen.getByText(/101–101 of 250/)).toBeTruthy()
  })
})

describe('deadline management', () => {
  it('extends several selected learners, and edits only title and due date once criteria are locked', async () => {
    const two = detail('A', 'Locked goal', { totalRows: 2, rows: [
      { assignmentId: 'a1', userId: 'u1', name: 'Asha Rao', email: 'asha@example.org', via: 'rule', assignedAt: '2098-01-02T00:00:00Z', effectiveDueDate: '2099-01-31', extended: false, onTime: 1, total: 1, lastCountedAt: null, completedAt: null, status: 'in_progress' },
      { assignmentId: 'a2', userId: 'u2', name: 'Ben Roy', email: 'ben@example.org', via: 'rule', assignedAt: '2098-01-02T00:00:00Z', effectiveDueDate: '2099-01-31', extended: false, onTime: 0, total: 0, lastCountedAt: null, completedAt: null, status: 'not_started' }] }, { locked: true })
    api.detail.mockResolvedValue(two)
    api.extend.mockResolvedValue({ extended: 2 })
    api.update.mockResolvedValue({ ok: true })
    const user = userEvent.setup()
    render(<Harness initial="/w/org/admin/goals/A" />)
    await user.click(await screen.findByLabelText('Select Asha Rao'))
    await user.click(screen.getByLabelText('Select Ben Roy'))
    await user.click(screen.getByRole('button', { name: /extend selected \(2\)/i }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('New due date'), { target: { value: '2099-03-01' } })
    await user.click(within(dialog).getByRole('button', { name: /^extend$/i }))
    await waitFor(() => expect(api.extend).toHaveBeenCalledWith('A', ['a1', 'a2'], '2099-03-01'))
    await user.click(screen.getByRole('button', { name: /^edit$/i }))
    const edit = await screen.findByRole('dialog')
    expect((within(edit).getByLabelText('Goal name') as HTMLInputElement).disabled).toBe(false)
    expect((within(edit).getByLabelText('Sessions to complete') as HTMLInputElement).disabled).toBe(true)
    expect((within(edit).getByLabelText('Due date') as HTMLInputElement).disabled).toBe(false)
  })
})
