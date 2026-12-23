import { abortable } from '../abortable.js'
import { isCancelledRead } from './requestFailure.js'

export class CleanupDeadlineExceeded extends Error {}

/** Each browser operation gets its own bound; exporting evidence cannot exhaust a later close's budget. */
export async function boundedCleanup<T>(name: string, work: () => Promise<T>, timeoutMs = 5000): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new CleanupDeadlineExceeded(`${name} exceeded ${timeoutMs / 1000} s`)), timeoutMs)
  try { return await abortable(Promise.resolve().then(work), controller.signal) }
  finally { clearTimeout(timer) }
}

/** Chromium reports deliberately cancelled read requests on navigation, seeking and teardown this way. */
export function cancelledLocalRead(method: string, url: string, errorText: string | undefined, origins: string[]): boolean {
  return isCancelledRead(method, errorText ?? '') && origins.includes(new URL(url).origin)
}
