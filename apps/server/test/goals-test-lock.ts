import type { PrismaClient } from '@prisma/client'

/**
 * Goals suites share one database and the recovery sweep deliberately visits every workspace, so two suites running in
 * parallel can heal each other's fixtures mid-test. Each Goals database suite holds this transaction-scoped advisory lock
 * for its whole run, which serializes them without touching vitest's global settings.
 */
export async function holdGoalsTestLock(admin: PrismaClient): Promise<() => Promise<void>> {
  let release!: () => void
  const released = new Promise<void>(resolve => { release = resolve })
  let acquired!: () => void
  const held = new Promise<void>(resolve => { acquired = resolve })
  const transaction = admin.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(7270031)`
    acquired()
    await released
  }, { timeout: 600_000, maxWait: 600_000 })
  await held
  return async () => { release(); await transaction }
}
