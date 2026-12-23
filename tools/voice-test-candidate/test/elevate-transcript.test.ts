import { afterEach, describe, expect, it, vi } from 'vitest'
import { MIN_SAVED_REPLY_RECALL, savedLearnerText, savedReplyRecall, waitForSavedElevateTurns } from '../src/adapters/elevate-transcript.js'

afterEach(() => vi.useRealTimers())

describe('saved Elevate speech across Pause/Resume', () => {
  it('waits past a nonempty first segment for the resumed replies without changing the timeout', async () => {
    vi.useFakeTimers()
    const first = [{ role: 'user', text: 'Servers can be rented over the internet.' }]
    const all = [...first, { role: 'user', text: "I don't get it." }, { role: 'user', text: 'It felt clearer.' }]
    const read = vi.fn().mockResolvedValueOnce(first).mockResolvedValue(all)
    let settled = false
    const pending = waitForSavedElevateTurns(read, [first[0].text, "I don't get it", 'It felt clearer.'], 10_000).then(value => { settled = true; return value })
    await vi.advanceTimersByTimeAsync(4999)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toEqual(all)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('retains a partial snapshot at the same deadline so missing speech still fails', async () => {
    vi.useFakeTimers()
    const partial = [{ role: 'user', text: 'The first segment was saved.' }]
    const read = vi.fn().mockResolvedValue(partial)
    const pending = waitForSavedElevateTurns(read, ['A completely different resumed explanation.'], 10_000)
    await vi.advanceTimersByTimeAsync(10_000)
    const result = await pending
    expect(result).toEqual(partial)
    expect(Math.max(...savedLearnerText(result).map(t => savedReplyRecall('A completely different resumed explanation.', t)))).toBeLessThan(MIN_SAVED_REPLY_RECALL)
    expect(read).toHaveBeenCalledTimes(3)
  })

  it.each(["I don't get it", 'Yes', 'I am ready'])('recognizes exact short speech: %s', speech => {
    expect(savedReplyRecall(speech, speech.toUpperCase() + '.')).toBe(1)
  })

  it('accepts punctuation/contraction normalization but not a different short answer or a substring', () => {
    expect(savedReplyRecall("I don't get it", 'I don’t get it.')).toBe(1)
    expect(savedReplyRecall("I don't get it", 'I get it.')).toBe(0)
    expect(savedReplyRecall('Yes', 'Yesterday')).toBe(0)
    expect(savedReplyRecall('', 'Anything')).toBe(0)
  })

  it('does not count a coach quoting the learner as saved learner speech', async () => {
    vi.useFakeTimers()
    const rows = [{ role: 'assistant', content: "You said: I don't get it." }]
    const pending = waitForSavedElevateTurns(async () => rows, ["I don't get it"], 5000)
    await vi.advanceTimersByTimeAsync(5000)
    expect(savedLearnerText(await pending)).toEqual([])
  })
})
