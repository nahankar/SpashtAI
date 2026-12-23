import type { Route } from 'playwright'
import { expectedApiOrigin, type RunConfig } from '../config.js'

/**
 * Route handler that refuses app API/session requests to any origin other than the expected API (and, for a
 * local target, to any non-local origin). A violation means the frontend is bound to another (possibly
 * production) API: the request is aborted and the caller blocks the run.
 */
export function apiOriginGuard(cfg: Pick<RunConfig, 'apiUrl' | 'targetKind' | 'allowProduction'>, onViolation: (origin: string) => void) {
  const expected = expectedApiOrigin(cfg.apiUrl, cfg.targetKind, cfg.allowProduction)
  return async (route: Pick<Route, 'request' | 'abort' | 'continue'>) => {
    const url = new URL(route.request().url())
    // Case-insensitive like Express routing: /API/... and /Sessions reach the same handlers.
    if (/^\/(?:api|sessions)(?:\/|$)/i.test(url.pathname) && url.origin !== expected) {
      onViolation(url.origin)
      return route.abort()
    }
    return route.continue()
  }
}
