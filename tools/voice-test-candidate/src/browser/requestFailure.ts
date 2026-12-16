/** React cancels in-flight reads when navigating or unmounting a view.
 * Keep them in the timeline; required data/playback checks still must pass.
 * Failed writes and connection/server failures remain errors.
 */
export function isCancelledRead(method: string, failure: string): boolean {
  return method === 'GET' && failure === 'net::ERR_ABORTED'
}
