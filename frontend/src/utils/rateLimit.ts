/** Crude client-side anti-flood for a chat: at most SEND_RATE_MAX sends per
 * SEND_RATE_WINDOW_MS. Shared by ChatWindow (which enforces it) and the
 * composer (which never queues more photos in one batch than it allows). */
export const SEND_RATE_MAX = 8;
export const SEND_RATE_WINDOW_MS = 10_000;

/** Tries to take a send slot. Returns the updated timestamp list (with `now`
 * added) when the send is allowed, or null when it would exceed the limit -
 * in which case nothing is recorded. Pure: the caller keeps the list. */
export function takeSendSlot(
  sentAt: readonly number[],
  now: number,
  max = SEND_RATE_MAX,
  windowMs = SEND_RATE_WINDOW_MS
): number[] | null {
  const recent = sentAt.filter((t) => now - t < windowMs);
  if (recent.length >= max) return null;
  recent.push(now);
  return recent;
}
