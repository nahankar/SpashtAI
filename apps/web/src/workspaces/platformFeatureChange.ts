import type { Feature } from './client'

/** The complete saved value for one switch change; removing an entitlement also turns the product off. */
export function platformFeatureChange(row: Feature, change: Partial<Pick<Feature, 'entitled' | 'enabled' | 'memberDefault'>>) {
  const value = { entitled: row.entitled, enabled: row.enabled, memberDefault: row.memberDefault, ...change }
  if (!value.entitled) value.enabled = false
  return value
}
