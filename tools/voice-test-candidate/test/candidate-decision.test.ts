import { describe, expect, it, vi } from 'vitest'
import { CandidateBrain, InvalidCandidateDecision, parseDecision } from '../src/candidate/brain.js'
import { PROFILES } from '../src/candidate/profiles.js'
import { SCENARIOS } from '../src/candidate/scenarios.js'
import { Budget, ProviderBudgetExceeded } from '../src/providers/http.js'
import type { ChatModel } from '../src/providers/index.js'

describe('candidate decision protocol stays out of speech', () => {
  it('permits ordinary spoken explanations that refer to an API property', () => {
    const text = 'The API uses an "action": "submit" property to describe what the caller wants to do.'
    expect(parseDecision(JSON.stringify({ action: 'answer', text, sessionComplete: false })).text).toBe(text)
  })
  it.each([
    '{"action":"answer","text":"',
    '```json\n{"action":"answer","text":"',
    '{"action":"answer","text":"missing close"',
    '{"action":"unknown","text":"hello"}',
    '{"action":"answer","text":"hello","sessionComplete":"false"}',
    JSON.stringify({ action: 'answer', text: '{"action":"answer","text":"', sessionComplete: false }),
    JSON.stringify({ action: 'answer', text: 'Action, answer text.', sessionComplete: false }),
  ])('rejects malformed/enclosed control data instead of speaking it: %s', raw => {
    expect(() => parseDecision(raw)).toThrow(InvalidCandidateDecision)
  })

  it('repairs once with the same cancellation signal, without committing or speaking the invalid fragment', async () => {
    const complete = vi.fn().mockResolvedValueOnce('{"action":"answer","text":"')
      .mockResolvedValueOnce('{"action":"answer","text":"Agile uses small steps and feedback to adapt to user needs.","sessionComplete":false}')
    const chat: ChatModel = { budget: new Budget('local fixture', 2), description: 'local fixture', complete }
    const brain = new CandidateBrain(PROFILES['learner-pm'], SCENARIOS['elevate-learner'], chat)
    const signal = new AbortController().signal
    const decision = await brain.decide('Please summarize agile in one sentence.', signal)
    expect(complete).toHaveBeenCalledTimes(2)
    expect(complete.mock.calls.every(call => call[1].signal === signal)).toBe(true)
    expect(decision).toMatchObject({ action: 'answer', text: 'Agile uses small steps and feedback to adapt to user needs.', note: 'candidate decision repaired once after invalid model JSON' })
    expect(brain.transcript).toEqual([])
  })

  it('fails after a second malformed response, with no automatic voice-case retry', async () => {
    const complete = vi.fn().mockResolvedValue('{"action":"answer","text":"')
    const brain = new CandidateBrain(PROFILES['learner-pm'], SCENARIOS['elevate-learner'], { budget: new Budget('local fixture', 2), description: 'local fixture', complete })
    await expect(brain.decide('Please summarize.')).rejects.toBeInstanceOf(InvalidCandidateDecision)
    expect(complete).toHaveBeenCalledTimes(2)
    expect(brain.transcript).toEqual([])
  })

  it('cannot bypass the provider request budget to repair a response', async () => {
    const budget = new Budget('local fixture', 1)
    const complete = vi.fn(async () => { budget.take(); return '{"action":"answer","text":"' })
    const brain = new CandidateBrain(PROFILES['learner-pm'], SCENARIOS['elevate-learner'], { budget, description: 'local fixture', complete })
    await expect(brain.decide('Please summarize.')).rejects.toBeInstanceOf(ProviderBudgetExceeded)
    expect(budget.count).toBe(1)
    expect(brain.transcript).toEqual([])
  })
})
