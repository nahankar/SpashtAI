import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { gitInfo } from '../src/run.js'
import { isCancelledRead } from '../src/browser/requestFailure.js'

describe('release provenance and browser diagnostics', () => {
  it('records the full commit and detects changed tool sources', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vtc-provenance-'))
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()
    try {
      git('init', '-q'); git('config', 'user.email', 'fixture@example.invalid'); git('config', 'user.name', 'Fixture')
      writeFileSync(join(dir, 'tool'), 'original'); git('add', '.'); git('commit', '-qm', 'fixture')
      const commit = git('rev-parse', 'HEAD')
      expect(commit).toHaveLength(40)
      expect(gitInfo(dir)).toEqual({ commit, dirty: false })
      writeFileSync(join(dir, 'tool'), 'changed')
      expect(gitInfo(dir)).toEqual({ commit, dirty: true })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  it('classifies only explicitly aborted reads as cancellations', () => {
    expect(isCancelledRead('GET', 'net::ERR_ABORTED')).toBe(true)
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) expect(isCancelledRead(method, 'net::ERR_ABORTED')).toBe(false)
    for (const error of ['net::ERR_CONNECTION_RESET', 'net::ERR_CONNECTION_REFUSED', 'net::ERR_FAILED', '']) expect(isCancelledRead('GET', error)).toBe(false)
  })
})
