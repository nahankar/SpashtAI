import { pollUntil, wordRecall } from './types.js'

export interface SavedElevateTurn { role?: string; speaker?: string; text?: string; content?: string }
export const MIN_SAVED_REPLY_RECALL = 0.3

export function savedLearnerText(turns: SavedElevateTurn[]): string[] {
  return turns.filter(t => /user/i.test(t.role ?? t.speaker ?? '')).map(t => t.text ?? t.content ?? '')
}

/** Exact speech is evidence even when it has no four-letter content words. */
export function savedReplyRecall(spoken: string, captured: string): number {
  const normalize = (text: string) => text.toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim()
  const phrase = normalize(spoken)
  if (phrase && ` ${normalize(captured)} `.includes(` ${phrase} `)) return 1
  return wordRecall(spoken, captured)
}

/** A first Pause segment is not evidence that the resumed segment has saved. */
export async function waitForSavedElevateTurns(
  read: () => Promise<SavedElevateTurn[]>, spoken: string[], timeoutMs: number,
): Promise<SavedElevateTurn[]> {
  let latest: SavedElevateTurn[] = []
  const complete = await pollUntil(async () => {
    latest = await read()
    const users = savedLearnerText(latest)
    return latest.length && spoken.every(reply => users.some(text => savedReplyRecall(reply, text) >= MIN_SAVED_REPLY_RECALL)) ? latest : null
  }, timeoutMs, 5000)
  // Keep the actual partial response on timeout; the required coverage check
  // still fails for every missing reply. Never manufacture a complete result.
  return complete ?? latest
}
