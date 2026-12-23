import { afterEach, expect, it, vi } from 'vitest'
import { boundedCleanup, cancelledLocalRead } from '../src/browser/cleanup.js'

afterEach(() => vi.useRealTimers())

it('trace export does not consume the context and browser close deadlines', async () => {
  vi.useFakeTimers()
  const work = async () => {
    await boundedCleanup('trace', () => new Promise(resolve => setTimeout(resolve, 3500)))
    await boundedCleanup('context close', () => new Promise(resolve => setTimeout(resolve, 1400)))
    await boundedCleanup('browser close', () => new Promise(resolve => setTimeout(resolve, 200)))
    return 'closed'
  }
  const result = work()
  await vi.advanceTimersByTimeAsync(5100)
  await expect(result).resolves.toBe('closed')
})

it('a hung close still fails at five seconds and does not block the next cleanup operation', async () => {
  vi.useFakeTimers()
  const hung = boundedCleanup('context close', () => new Promise(() => undefined))
  const rejected = expect(hung).rejects.toThrow('context close exceeded 5 s')
  await vi.advanceTimersByTimeAsync(5000)
  await rejected
  await expect(boundedCleanup('browser close', async () => 'forced closed')).resolves.toBe('forced closed')
})

it.each([
  ['GET', 'http://localhost:4000/api/interviews/options', 'net::ERR_ABORTED', true],
  ['GET', 'http://localhost:5173/interviews', 'net::ERR_ABORTED', true],
  ['GET', 'http://localhost:4000/sessions/x/recording/stream', 'net::ERR_ABORTED', true],
  ['POST', 'http://localhost:4000/api/interviews/runs', 'net::ERR_ABORTED', false],
  ['GET', 'https://api.spasht.ai/api/interviews/options', 'net::ERR_ABORTED', false],
  ['GET', 'http://localhost:4999/api/interviews/options', 'net::ERR_ABORTED', false],
  ['GET', 'http://localhost:4000/api/interviews/options', 'net::ERR_CONNECTION_RESET', false],
  ['GET', 'http://localhost:4000/api/interviews/options', 'net::ERR_FAILED', false],
])('classifies only cancelled reads from the bound app/API as diagnostics (%s %s %s)', (method, url, error, diagnostic) => {
  expect(cancelledLocalRead(method, url, error, ['http://localhost:4000', 'http://localhost:5173'])).toBe(diagnostic)
})
