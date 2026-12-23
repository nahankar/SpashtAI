import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { PlatformFeatures } from './Workspaces'
import { platformFeatureChange } from './platformFeatureChange'
import type { Feature } from './client'

// The platform list as the server returns it for a workspace created before Goals: saved rows plus an unsaved, off Goals row.
const features: Feature[] = [
  { feature: 'elevate', entitled: true, enabled: true, memberDefault: false, saved: true },
  { feature: 'replay', entitled: true, enabled: false, memberDefault: true, saved: true },
  { feature: 'goals', entitled: false, enabled: false, memberDefault: false, saved: false },
]
const html = renderToStaticMarkup(<PlatformFeatures features={features} busy={false} onSave={() => {}} />)
const switchFor = (label: string) => {
  const match = new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`).exec(html)
  expect(match, label).toBeTruthy()
  return match![0]
}

describe('platform entitlements', () => {
  it('shows one Goals control for an older workspace, with access off', () => {
    expect(html.match(/>Goals</g)).toHaveLength(1)
    expect(html).toContain('Not yet saved')
    for (const name of ['entitled', 'enabled', 'memberDefault']) expect(switchFor(`goals ${name}`)).toContain('aria-checked="false"')
    expect(switchFor('goals enabled')).toContain('disabled=""') // cannot enable before entitling
  })
  it('shows saved choices as stored', () => {
    expect(switchFor('elevate entitled')).toContain('aria-checked="true"')
    expect(switchFor('elevate enabled')).toContain('aria-checked="true"')
    expect(switchFor('elevate memberDefault')).toContain('aria-checked="false"')
    expect(switchFor('replay enabled')).toContain('aria-checked="false"')
    expect(switchFor('replay memberDefault')).toContain('aria-checked="true"')
    expect(html.match(/Not yet saved/g)).toHaveLength(1)
  })
  it('saving the unsaved Goals row sends its complete value without granting members by default', () => {
    const goals = features[2]
    expect(platformFeatureChange(goals, { entitled: true })).toEqual({ entitled: true, enabled: false, memberDefault: false })
    expect(platformFeatureChange({ ...goals, entitled: true, enabled: true }, { entitled: false })).toEqual({ entitled: false, enabled: false, memberDefault: false })
    expect(platformFeatureChange(features[0], { memberDefault: true })).toEqual({ entitled: true, enabled: true, memberDefault: true })
  })
})
