import { describe, expect, it } from 'vitest'
import { boundedNumber, productUrl } from '../src/config.js'
import { classify } from '../src/report/report.js'
import { redact } from '../src/redact.js'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { confirmedExit, defaultMaxMinutes, runScenarios, settings } from '../src/workflow.js'

describe('workflow safety', () => {
  it('keeps bounded voice sessions long enough for manual Interview and Elevate completion', () => {
    expect(defaultMaxMinutes('confident-interview')).toBe(8)
    expect(defaultMaxMinutes('manual-interview')).toBe(12)
    expect(defaultMaxMinutes('elevate-learner')).toBe(12)
  })

  it('records exit 0 as passed only when that scenario wrote a passed report', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vtc-confirm-'))
    const since = Date.now() - 1000
    const run = (name: string, scenario: string, outcome?: string) => {
      mkdirSync(join(dir, name))
      writeFileSync(join(dir, name, 'manifest.json'), JSON.stringify({ scenario }))
      if (outcome) writeFileSync(join(dir, name, 'report.json'), JSON.stringify({ scenario, outcome }))
    }
    run('a', 'elevate-learner')
    expect(confirmedExit(0, dir, 'elevate-learner', since)).toBe(3)
    expect(confirmedExit(1, dir, 'elevate-learner', since)).toBe(1)
    run('b', 'confident-interview', 'passed')
    expect(confirmedExit(0, dir, 'confident-interview', since)).toBe(0)
    run('c', 'manual-interview', 'inconclusive')
    expect(confirmedExit(0, dir, 'manual-interview', since)).toBe(3)
    expect(confirmedExit(0, dir, 'silence-interview', since)).toBe(3)
  })

  it.each([undefined, 'inconclusive', 'failed', 'blocked', 'timed-out'])('fail-fast stops on an unconfirmed %s report despite exit zero', async outcome => {
    const dir = mkdtempSync(join(tmpdir(), 'vtc-fail-fast-'))
    try {
      const scenario = 'confident-interview', runDir = join(dir, 'first')
      mkdirSync(runDir)
      writeFileSync(join(runDir, 'manifest.json'), JSON.stringify({ scenario }))
      if (outcome) writeFileSync(join(runDir, 'report.json'), JSON.stringify({ scenario, outcome }))
      const started: string[] = []
      const run = async (id: string) => { started.push(id); return confirmedExit(0, dir, id, 0) }
      const flags = ['test', '--scenario', scenario, '--scenario', 'manual-interview']
      const strict = settings([...flags, '--fail-fast'], {})
      expect(await runScenarios(strict.scenarios, strict.failFast, run)).toEqual([{ scenario, exit: 3 }])
      expect(started).toEqual([scenario])
      const normal = settings(flags, {})
      expect(await runScenarios(normal.scenarios, normal.failFast, run)).toHaveLength(2)
    } finally { rmSync(dir, { recursive: true }) }
  })

  it('rejects a passed report for the wrong scenario', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vtc-mismatch-'))
    try {
      mkdirSync(join(dir, 'first'))
      writeFileSync(join(dir, 'first', 'manifest.json'), JSON.stringify({ scenario: 'manual-interview' }))
      writeFileSync(join(dir, 'first', 'report.json'), JSON.stringify({ scenario: 'confident-interview', outcome: 'passed' }))
      expect(confirmedExit(0, dir, 'manual-interview', 0)).toBe(3)
    } finally { rmSync(dir, { recursive: true }) }
  })

  it('keeps all navigation in the selected workspace, including playback queries', () => {
    expect(productUrl({ targetUrl: 'http://localhost:5273', workspace: 'northwind' }, '/interviews?run=one'))
      .toBe('http://localhost:5273/w/northwind/interviews?run=one')
    expect(productUrl({ targetUrl: 'http://localhost:5273' }, '/elevate')).toBe('http://localhost:5273/elevate')
    expect(() => productUrl({ targetUrl: 'http://localhost', workspace: '../admin' }, '/elevate')).toThrow()
    expect(() => productUrl({ targetUrl: 'http://localhost' }, '//spasht.ai')).toThrow()
  })
  it('refuses nonfinite and unbounded conversation limits', () => {
    for (const value of ['NaN', 'Infinity', '-1', '10000']) expect(() => boundedNumber(value, 'minutes', 0.1, 30)).toThrow()
    expect(boundedNumber('5', 'minutes', 0.1, 30)).toBe(5)
  })
  it('cannot call missing evidence a pass', () => {
    expect(classify({ stop: null, finish: null, checks: [] }).outcome).toBe('inconclusive')
    expect(classify({ stop: { kind: 'natural', detail: '' }, finish: { ended: true, detail: '' },
      checks: [{ name: 'recording', status: 'skipped', required: true, basis: 'api', detail: '' }] }).outcome).toBe('inconclusive')
  })
  it('redacts workspace headers and media tickets, including non-JWT values', () => {
    expect(redact('x-spasht-workspace: PRIVATE_WORKSPACE_HEADER\nx-spasht-workspace-scope: PRIVATE_SCOPE\nhttp://localhost/stream?workspace_media=PRIVATE_TICKET'))
      .not.toMatch(/PRIVATE/)
  })
})
