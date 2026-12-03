/** Per-chat unsent message drafts, kept device-locally in localStorage.
 *
 * Writes from the composer go through `scheduleDraftSave`, which debounces
 * them per chat so we don't hit localStorage on every keystroke; anything
 * still pending can be forced out with `flushDraft` / `flushAllDrafts`
 * (chat switch, unmount, page hide). Every storage access is wrapped in
 * try/catch - private mode, disabled storage or a full quota must never
 * break typing. */

import { MAX_MESSAGE_LENGTH } from "../constants";

const KEY_PREFIX = "stogram_draft:";
export const DRAFT_SAVE_DELAY_MS = 300;
/** Drafts are capped at the message limit - anything longer couldn't be sent anyway. */
export const MAX_DRAFT_LENGTH = MAX_MESSAGE_LENGTH;

const pending = new Map<string, { text: string; timer: ReturnType<typeof setTimeout> }>();

function storageKey(chatId: string): string {
  return KEY_PREFIX + chatId;
}

/** The draft key for one account's chat. Drafts are per account, not just
 * per chat, so on a shared device the next person to sign in never sees
 * the previous one's unsent text. Older drafts saved under the bare chat id
 * are simply no longer read (and are wiped by `clearAllDrafts`). */
export function draftKeyFor(uid: string, chatId: string): string {
  return `${uid}:${chatId}`;
}

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** Returns the saved draft for a chat (a not-yet-flushed pending write wins), or "". */
export function getDraft(chatId: string): string {
  if (!chatId) return "";
  const queued = pending.get(chatId);
  if (queued) return queued.text;
  try {
    return storage()?.getItem(storageKey(chatId)) ?? "";
  } catch {
    return "";
  }
}

export function hasDraft(chatId: string): boolean {
  return getDraft(chatId).trim().length > 0;
}

/** Writes the draft immediately (cancelling any pending debounced write).
 * Whitespace-only text removes the draft instead of storing it. */
export function setDraft(chatId: string, text: string): void {
  if (!chatId) return;
  cancelPending(chatId);
  const store = storage();
  if (!store) return;
  try {
    if (!text.trim()) {
      store.removeItem(storageKey(chatId));
    } else {
      store.setItem(storageKey(chatId), text.slice(0, MAX_DRAFT_LENGTH));
    }
  } catch {
    // Quota exceeded / storage disabled - drafts are best-effort.
  }
}

export function clearDraft(chatId: string): void {
  setDraft(chatId, "");
}

/** Debounced `setDraft`: only the last text within the delay window is written. */
export function scheduleDraftSave(chatId: string, text: string, delayMs = DRAFT_SAVE_DELAY_MS): void {
  if (!chatId) return;
  cancelPending(chatId);
  const timer = setTimeout(() => {
    pending.delete(chatId);
    setDraft(chatId, text);
  }, delayMs);
  pending.set(chatId, { text, timer });
}

/** Writes a pending debounced draft for this chat right now, if there is one. */
export function flushDraft(chatId: string): void {
  const queued = pending.get(chatId);
  if (queued) setDraft(chatId, queued.text);
}

export function flushAllDrafts(): void {
  for (const chatId of [...pending.keys()]) flushDraft(chatId);
}

function cancelPending(chatId: string) {
  const queued = pending.get(chatId);
  if (queued) {
    clearTimeout(queued.timer);
    pending.delete(chatId);
  }
}

/** Drops every saved and pending draft on this device - on sign-out. */
export function clearAllDrafts(): void {
  for (const key of [...pending.keys()]) cancelPending(key);
  const store = storage();
  if (!store) return;
  try {
    const keys: string[] = [];
    for (let i = 0; i < store.length; i++) {
      const k = store.key(i);
      if (k && k.startsWith(KEY_PREFIX)) keys.push(k);
    }
    keys.forEach((k) => store.removeItem(k));
  } catch {
    // storage unavailable - nothing to clear
  }
}
