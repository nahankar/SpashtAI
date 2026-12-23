/** Stop waiting on abort, while still observing any eventual failure of the underlying operation. */
export async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason)
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    // Put cancellation first when the signal was already aborted before this call.
    return await Promise.race([cancelled, work])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}
