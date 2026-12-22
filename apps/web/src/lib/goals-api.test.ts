import { beforeEach, describe, expect, it, vi } from 'vitest'

const call = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api-client', () => ({ apiClient: call, ApiError: class extends Error { status = 0 } }))
import contractFile from '../../../server/test/fixtures/goals-self-goal-contract.json?raw'
import { createGoal, updateGoal, type GoalCriteriaInput } from './goals-api'

// The same fixture the server's HTTP contract test sends to the real validation schema: if the browser body drifts
// from what the server accepts (the timeZone rejection found in review), one of the two suites fails.
const fixture = JSON.parse(contractFile).cases as Array<{ name: string; input: GoalCriteriaInput; body: unknown }>

describe('self-goal client contract', () => {
  beforeEach(() => { call.mockReset(); call.mockResolvedValue({ id: 'g' }); vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(() => ({ resolvedOptions: () => ({ timeZone: 'Asia/Kolkata' }) }) as Intl.DateTimeFormat) })
  it('has cases', () => expect(fixture.length).toBeGreaterThanOrEqual(3))
  for (const item of fixture) it(`createGoal sends exactly the accepted body: ${item.name}`, async () => {
    await createGoal(item.input)
    expect(call).toHaveBeenCalledTimes(1)
    const [path, init] = call.mock.calls[0]
    expect(path).toBe('/api/goals')
    expect(JSON.parse((init as { body: string }).body)).toEqual(item.body)
  })
  it('updateGoal never sends a timeZone (the goal keeps the one copied at creation)', async () => {
    await updateGoal('g1', fixture[0].input)
    expect(JSON.parse((call.mock.calls[0][1] as { body: string }).body)).not.toHaveProperty('timeZone')
  })
})
