import type { ChatMessage } from "../types";

/** Pure helpers behind multi-select in a chat (copy / forward / delete). */

/** Adds the id if missing, removes it if present. Returns a new array. */
export function toggleSelected(selected: readonly string[], id: string): string[] {
  return selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id];
}

/** The selected messages in chat (chronological) order, whatever order they
 * were tapped in. Ids that are no longer loaded (deleted meanwhile) drop out. */
export function orderSelected<T extends Pick<ChatMessage, "id">>(messages: readonly T[], selected: readonly string[]): T[] {
  if (selected.length === 0) return [];
  const set = new Set(selected);
  return messages.filter((m) => set.has(m.id));
}

/** Text to put on the clipboard: the text messages only, oldest first,
 * separated by a blank line. Empty string when nothing is copyable. */
export function selectionCopyText(messages: readonly Pick<ChatMessage, "type" | "content">[]): string {
  return messages
    .filter((m) => m.type === "text" && typeof m.content === "string" && m.content.trim() !== "")
    .map((m) => m.content)
    .join("\n\n");
}

/** Bulk delete is offered only when every selected message passes the same
 * check as the single-delete button. False for an empty selection. */
export function canDeleteAll<T>(messages: readonly T[], canDelete: (m: T) => boolean): boolean {
  return messages.length > 0 && messages.every(canDelete);
}

/** Who may delete a message - mirrors firestore.rules: the author, the site
 * admin / moderators anywhere, and a group/channel's admins in their chat. */
export function canDeleteMessage(
  m: { sender: { id: string } },
  ctx: { myUid: string | undefined; isStaff: boolean; isGroup: boolean; isChatAdmin: boolean }
): boolean {
  if (!ctx.myUid) return false;
  return m.sender.id === ctx.myUid || ctx.isStaff || (ctx.isGroup && ctx.isChatAdmin);
}

/**
 * What the chat-list preview should become after deleting `deletedIds`:
 * - `undefined`: leave it alone (the newest message survives, or we can't
 *   tell what came before because older history isn't loaded);
 * - `null`: the chat is now empty;
 * - a message: the newest one left.
 * `messages` is the loaded window, oldest first; `hasOlder` means there is
 * unloaded history before it.
 */
export function previewAfterDelete<T extends Pick<ChatMessage, "id">>(
  messages: readonly T[],
  deletedIds: readonly string[],
  hasOlder: boolean
): T | null | undefined {
  const last = messages[messages.length - 1];
  if (!last) return undefined;
  const gone = new Set(deletedIds);
  if (!gone.has(last.id)) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (!gone.has(messages[i].id)) return messages[i];
  }
  return hasOlder ? undefined : null;
}

/** Splits a list into consecutive pieces of at most `size` items. */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  if (size < 1) throw new RangeError("chunk size must be >= 1");
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Ukrainian noun form after a count: 1, 21... повідомлення; 2-4, 22...
 * повідомлення; 0, 5-20, 25... повідомлень. */
export function messagesWord(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 >= 1 && mod10 <= 4 && !(mod100 >= 11 && mod100 <= 14)) return "повідомлення";
  return "повідомлень";
}
