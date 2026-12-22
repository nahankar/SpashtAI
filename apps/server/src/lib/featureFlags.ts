import type { Request, Response, NextFunction } from 'express'
import { prisma } from './prisma'
import { canReviewWorkspaceSessions, currentDataScope, type DataScope } from './dataScope'

/** Product modules that may be shown in navigation and counted in Pulse. */
export type PlatformFeature = 'elevate' | 'replay' | 'prepare' | 'interviews' | 'quick_try'
/** Controlled capabilities that are enabled from Admin but are not modules. */
export type InternalFeature = 'delivery_moments' | 'session_chat' | 'interview_evaluator' | 'interview_voice' | 'interview_adaptive' | 'interview_conversation' | 'goals'
export type ConfigurableFeature = PlatformFeature | InternalFeature

export const PLATFORM_FEATURES: PlatformFeature[] = ['elevate', 'replay', 'prepare', 'interviews', 'quick_try']
export const CONFIGURABLE_FEATURES: ConfigurableFeature[] = [
  ...PLATFORM_FEATURES,
  'delivery_moments',
  'session_chat',
  'interview_evaluator',
  'interview_voice',
  'interview_adaptive',
  'interview_conversation',
  'goals',
]
const PULSE_FEATURES: PlatformFeature[] = ['elevate', 'replay', 'prepare']

export interface FeatureFlagPublicState {
  audience?: 'EVERYONE' | 'SELECTED_USERS'
  hidden: boolean
  disabled: boolean
  overlayComment: string | null
  overlayPosition: 'top' | 'center'
}

const DEFAULT_FLAGS: Array<{
  feature: ConfigurableFeature
  label: string
  description: string
  audience?: 'EVERYONE' | 'SELECTED_USERS'
  hidden: boolean
  disabled: boolean
}> = [
  { feature: 'goals', label: 'Goals · pilot',
    description: 'Practice goals for Elevate. Organizations also need the workspace goals entitlement; Personal needs an individual grant. Global kill switch: disable to stop every Goals read and write.',
    audience: 'SELECTED_USERS', hidden: true, disabled: true },
  { feature: 'interview_conversation', label: 'Interview conversation · learner pilot',
    description: 'Automatic answer completion and next question in new interview practices. Finish, Skip and Next stay as fallbacks. Requires Interviews and Interview voice access.',
    audience: 'SELECTED_USERS', hidden: true, disabled: true },
  { feature: 'interview_adaptive', label: 'Interview technical evaluation · learner pilot',
    description: 'Evaluate saved learner answers. Separate from Admin tests; automatic conversation is a later checkpoint.',
    audience: 'SELECTED_USERS', hidden: true, disabled: true },
  {
    feature: 'interview_voice', label: 'Interview voice · learner pilot',
    description: 'Technical interview voice capture pilot. Requires Interviews access plus an individual grant. Independent of Elevate and the Admin evaluator.',
    audience: 'SELECTED_USERS', hidden: true, disabled: true,
  },
  {
    feature: 'interview_evaluator', label: 'Interview evaluator · Admin pilot',
    description: 'Test sample answers against bank guidance. Admin role and an individual grant are required. Separate from voice and Pulse.',
    audience: 'SELECTED_USERS', hidden: true, disabled: true,
  },
  {
    feature: 'elevate',
    label: 'Elevate',
    description: 'Live AI voice coaching sessions via LiveKit.',
    hidden: false,
    disabled: false,
  },
  {
    feature: 'replay',
    label: 'Replay',
    description: 'Upload recordings or transcripts for post-session analysis.',
    hidden: false,
    disabled: false,
  },
  {
    feature: 'prepare',
    label: 'Prepare',
    description: 'Build and track preparation journeys for important conversations.',
    hidden: true,
    disabled: false,
  },
  {
    feature: 'interviews',
    audience: 'SELECTED_USERS',
    label: 'Interviews',
    description: 'Interview practice and journeys (pilot; not yet released).',
    hidden: true,
    disabled: true,
  },
  {
    feature: 'quick_try',
    label: 'Quick Try',
    description: '3-minute Communication Snapshot on Home and in Elevate. Hide after booth or campaigns.',
    hidden: true,
    disabled: false,
  },
  {
    feature: 'delivery_moments',
    label: 'Delivery Moments',
    description:
      'Evidence-backed pause moments in Playback and Session Analytics. Requires complete audio and validated word alignment.',
    // This is a controlled analytical capability, not a navigation module.
    // It remains off until an administrator intentionally exposes it.
    hidden: true,
    disabled: false,
  },
  {
    feature: 'session_chat',
    label: 'Session Chat',
    description:
      'Ask-AI-Coach conversational Q&A grounded in a single session (Elevate/Replay). '
      + 'A controlled capability — visible but disabled until an administrator turns it on.',
    // Disabled (not hidden) by default: the "Ask AI Coach about this session" box
    // stays in its inactive/Pro state until an admin enables this flag.
    hidden: false,
    disabled: true,
  },
]

export type FeatureFlagsMap = Record<ConfigurableFeature, FeatureFlagPublicState>

let cache: { map: FeatureFlagsMap; expiresAt: number } | null = null
const CACHE_TTL_MS = 5_000

export function invalidateFeatureFlagCache(): void {
  cache = null
}

function rowToState(row: {
  audience?: 'EVERYONE' | 'SELECTED_USERS'
  hidden?: boolean
  disabled?: boolean
  enabled?: boolean
  overlayComment?: string | null
  overlayPosition?: string | null
}): FeatureFlagPublicState {
  const hidden = row.hidden ?? (row.enabled === false)
  const disabled = row.disabled ?? false
  return {
    audience: row.audience ?? 'EVERYONE',
    hidden,
    disabled: hidden ? false : disabled,
    overlayComment: row.overlayComment ?? null,
    overlayPosition: row.overlayPosition === 'top' ? 'top' : 'center',
  }
}

export async function ensureFeatureFlags(): Promise<void> {
  const count = await prisma.platformFeatureFlag.count()
  if (count === 0) {
    await prisma.platformFeatureFlag.createMany({
      data: DEFAULT_FLAGS.map((f) => ({ ...f, enabled: !f.hidden && !f.disabled })),
    })
    console.log(`✅ Seeded ${DEFAULT_FLAGS.length} platform feature flags`)
    return
  }

  const existing = await prisma.platformFeatureFlag.findMany()
  const have = new Set(existing.map((r) => r.feature))
  const missing = DEFAULT_FLAGS.filter((f) => !have.has(f.feature))
  if (missing.length > 0) {
    await prisma.platformFeatureFlag.createMany({
      data: missing.map((f) => ({ ...f, enabled: !f.hidden && !f.disabled })),
    })
    console.log(`✅ Added ${missing.length} missing platform feature flag(s)`)
  }

  // Migrate legacy `enabled=false` → hidden=true
  for (const row of existing) {
    if (row.enabled === false && !row.hidden && !row.disabled) {
      await prisma.platformFeatureFlag.update({
        where: { feature: row.feature },
        data: { hidden: true, enabled: false },
      })
    }
  }
}

export async function getFeatureFlagsMap(): Promise<FeatureFlagsMap> {
  const now = Date.now()
  if (cache && cache.expiresAt > now) {
    return cache.map
  }

  await ensureFeatureFlags()
  const rows = await prisma.platformFeatureFlag.findMany()
  const map: FeatureFlagsMap = {
    goals: { hidden: true, disabled: true, audience: 'SELECTED_USERS', overlayComment: null, overlayPosition: 'center' },
    interview_conversation: { hidden: true, disabled: true, audience: 'SELECTED_USERS', overlayComment: null, overlayPosition: 'center' },
    interview_adaptive: { hidden: true, disabled: true, audience: 'SELECTED_USERS', overlayComment: null, overlayPosition: 'center' },
    interview_voice: { hidden: true, disabled: true, audience: 'SELECTED_USERS', overlayComment: null, overlayPosition: 'center' },
    interview_evaluator: { hidden: true, disabled: true, audience: 'SELECTED_USERS', overlayComment: null, overlayPosition: 'center' },
    elevate: { hidden: false, disabled: false, overlayComment: null, overlayPosition: 'center' },
    replay: { hidden: false, disabled: false, overlayComment: null, overlayPosition: 'center' },
    prepare: { hidden: true, disabled: false, overlayComment: null, overlayPosition: 'center' },
    interviews: { hidden: true, disabled: true, audience: 'SELECTED_USERS', overlayComment: null, overlayPosition: 'center' },
    quick_try: { hidden: true, disabled: false, overlayComment: null, overlayPosition: 'center' },
    delivery_moments: {
      hidden: true,
      disabled: false,
      overlayComment: null,
      overlayPosition: 'center',
    },
    session_chat: {
      hidden: false,
      disabled: true,
      overlayComment: null,
      overlayPosition: 'center',
    },
  }
  for (const row of rows) {
    if (CONFIGURABLE_FEATURES.includes(row.feature as ConfigurableFeature)) {
      map[row.feature as ConfigurableFeature] = rowToState(row)
    }
  }

  cache = { map, expiresAt: now + CACHE_TTL_MS }
  return map
}

const ORGANIZATION_PRODUCTS: Partial<Record<ConfigurableFeature, string>> = {
  elevate: 'elevate', replay: 'replay', prepare: 'prepare', interviews: 'interviews',
  interview_voice: 'interviews', interview_adaptive: 'interviews', interview_conversation: 'interviews',
  goals: 'goals',
}

/**
 * Inside an organization the workspace decision (entitlement, setting, member
 * override, readiness) replaces Personal audience grants. Admin-only pilots and
 * selected-user capabilities have no tenant selection model and stay off.
 */
function organizationAccessible(feature: ConfigurableFeature, state: FeatureFlagPublicState, scope: DataScope): boolean {
  if (state.hidden || state.disabled) return false
  const product = ORGANIZATION_PRODUCTS[feature]
  if (product) return Boolean(scope.features[product])
  if (feature === 'quick_try' || feature === 'interview_evaluator') return false
  return state.audience !== 'SELECTED_USERS'
}

export async function isFeatureAccessible(feature: ConfigurableFeature, userId?: string): Promise<boolean> {
  const map = await getFeatureFlagsMap()
  const s = map[feature]
  const scope = currentDataScope()
  if (scope) return organizationAccessible(feature, s, scope)
  if (s.hidden || s.disabled) return false
  if (s.audience !== 'SELECTED_USERS') return true
  if (!userId) return false
  return Boolean(await prisma.userFeatureGrant.findUnique({ where: { userId_feature: { userId, feature } } }))
}

export async function isFeatureVisible(feature: ConfigurableFeature, userId?: string): Promise<boolean> {
  const map = await getFeatureFlagsMap()
  const state = map[feature]
  const scope = currentDataScope()
  if (scope) return organizationAccessible(feature, state, scope)
  if (state.hidden) return false
  if (state.audience !== 'SELECTED_USERS') return true
  if (!userId) return false
  return Boolean(await prisma.userFeatureGrant.findUnique({ where: { userId_feature: { userId, feature } } }))
}

export async function getEnabledFeatures(): Promise<PlatformFeature[]> {
  const map = await getFeatureFlagsMap()
  return PULSE_FEATURES.filter((f) => !map[f].hidden && !map[f].disabled)
}

/** @deprecated use isFeatureAccessible */
export async function isFeatureEnabled(feature: PlatformFeature): Promise<boolean> {
  return isFeatureAccessible(feature)
}

export function requireFeature(feature: PlatformFeature) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if ((req.method === 'GET' && canReviewWorkspaceSessions()) || await isFeatureAccessible(feature, req.user?.userId)) {
        next()
        return
      }
      res.status(403).json({
        error: 'Feature is not available',
        feature,
        code: 'FEATURE_DISABLED',
      })
    } catch (err) {
      console.error('Feature flag check failed:', err)
      res.status(500).json({ error: 'Failed to verify feature availability' })
    }
  }
}
