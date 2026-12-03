/* Firestore documents are untrusted input: any member of a chat (or the owner
 * of a profile) can write odd values into fields the rules don't type-check,
 * and older documents may predate the checks. Everything read from Firestore
 * goes through these helpers so that a `name: {}` or `content: 5` can never
 * reach React as a non-string and crash the whole app. */

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The value if it is a string, else `def`. */
export function str(v: unknown, def = ""): string {
  return typeof v === "string" ? v : def;
}

/** The value if it is a string, else null. */
export function strOrNull(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

/** A finite number, else `def`. */
export function num(v: unknown, def = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : def;
}

/** Only the string entries of an array (anything else -> []). */
export function strArr(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** key -> string[] maps (reactions, poll votes); bad entries are dropped. */
export function strListMap(v: unknown): Record<string, string[]> {
  if (!isRecord(v)) return {};
  const out: Record<string, string[]> = {};
  for (const [k, list] of Object.entries(v)) {
    if (Array.isArray(list)) out[k] = strArr(list);
  }
  return out;
}

/** key -> string maps (hiddenChats); non-string values are dropped. */
export function strMap(v: unknown): Record<string, string> {
  if (!isRecord(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, s] of Object.entries(v)) {
    if (typeof s === "string") out[k] = s;
  }
  return out;
}
