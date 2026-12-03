/**
 * Pure helpers for the chat message list: splitting messages into calendar
 * days (in the viewer's local timezone), the Telegram-style day label, and
 * locating the first unread message. "now" is always passed in explicitly so
 * the logic is deterministic under test.
 */

/** Local-calendar key of a moment, e.g. "2026-03-12". */
export function dayKey(value: string | Date): string {
  const d = typeof value === "string" ? new Date(value) : value;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Whole local calendar days from `a` to `b` (positive when b is later).
 * Computed from the calendar dates, not from milliseconds, so DST shifts
 * (23/25-hour days) don't throw it off. */
function calendarDayDiff(a: Date, b: Date): number {
  const ua = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
  const ub = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((ub - ua) / 86_400_000);
}

const dayMonthFormat = new Intl.DateTimeFormat("uk-UA", { day: "numeric", month: "long" });

/**
 * "Сьогодні", "Вчора", "12 березня" (this year) or "12 березня 2025".
 * Intl's own "uk" year format appends " р." ("2025 р."), which Telegram
 * doesn't show, so the year is appended by hand.
 */
export function formatDayLabel(value: string | Date, now: Date): string {
  const d = typeof value === "string" ? new Date(value) : value;
  const diff = calendarDayDiff(d, now);
  if (diff === 0) return "Сьогодні";
  if (diff === 1) return "Вчора";
  const dayMonth = dayMonthFormat.format(d);
  return d.getFullYear() === now.getFullYear() ? dayMonth : `${dayMonth} ${d.getFullYear()}`;
}

export interface DayGroup<T> {
  /** local-calendar key, stable across renders - usable as a React key */
  key: string;
  /** createdAt of the group's first item, for formatting the label */
  date: string;
  items: T[];
}

/** Split chronologically ordered items into consecutive local-calendar days. */
export function groupByDay<T extends { createdAt: string }>(items: T[]): DayGroup<T>[] {
  const groups: DayGroup<T>[] = [];
  for (const item of items) {
    const key = dayKey(item.createdAt);
    const current = groups[groups.length - 1];
    if (current && current.key === key) {
      current.items.push(item);
    } else {
      groups.push({ key, date: item.createdAt, items: [item] });
    }
  }
  return groups;
}

/**
 * Index of the first message someone else sent after `readAt` (the reader's
 * read marker), or -1 when there is none. My own messages never count as
 * unread, but they don't hide an unread message that comes after them.
 */
export function findFirstUnreadIndex(
  messages: { createdAt: string; sender: { id: string } }[],
  readAt: string | null | undefined,
  myUid: string | undefined
): number {
  if (!readAt || !myUid) return -1;
  const readMs = new Date(readAt).getTime();
  if (Number.isNaN(readMs)) return -1;
  return messages.findIndex((m) => m.sender.id !== myUid && new Date(m.createdAt).getTime() > readMs);
}
