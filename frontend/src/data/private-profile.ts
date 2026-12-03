/* Private part of a user's profile.
 *
 * users/{uid} is readable by every signed-in user (profiles, search), so it
 * must only hold public data. Phone, birth date, blocked users and the
 * chat-list prefs live in users/{uid}/private/profile, which only the owner
 * can read or write (see firestore.rules).
 *
 * Older accounts still have these fields in the public document. On login the
 * client copies them into the private doc and deletes them from the public
 * one (`planMigration`); until that has happened, reads fall back to the
 * legacy public values (`mergeOwnData`), so nothing is lost if the migration
 * fails midway or runs late. Pure helpers - the Firestore calls are in
 * firestore-api.ts. */

/** Keys stored in users/{uid}/private/profile. */
export const PRIVATE_PROFILE_KEYS = [
  "phone",
  "birthDate",
  "mutedChats",
  "blockedUids",
  "pinnedChats",
  "archivedChats",
  "hiddenChats",
  "chatFolders",
] as const;

/** Legacy keys that must disappear from the public doc (firestore.rules
 * forbids writing them there again). `birthDate` is not one of them: it is
 * mirrored publicly while the user does not hide it. */
export const LEGACY_PUBLIC_PRIVATE_KEYS = [
  "phone",
  "mutedChats",
  "blockedUids",
  "pinnedChats",
  "archivedChats",
  "hiddenChats",
  "chatFolders",
] as const;

type Data = Record<string, unknown>;

/** The signed-in user's own view: the private doc wins for every key it
 * has, the legacy public value is used otherwise. */
export function mergeOwnData(pub: Data, priv: Data): Data {
  const out: Data = { ...pub };
  for (const k of PRIVATE_PROFILE_KEYS) {
    if (k in priv && priv[k] !== undefined) out[k] = priv[k];
  }
  return out;
}

export interface MigrationPlan {
  /** to merge into users/{uid}/private/profile (only keys it lacks) */
  copy: Data;
  /** to delete from the public users/{uid} */
  remove: string[];
}

/** What migrating one account takes, or null when there is nothing to do.
 * Idempotent: values already in the private doc are never overwritten, so
 * running it again (or after a partial run) is harmless. */
export function planMigration(pub: Data, priv: Data): MigrationPlan | null {
  const copy: Data = {};
  for (const k of PRIVATE_PROFILE_KEYS) {
    if (k in pub && pub[k] !== undefined && !(k in priv)) copy[k] = pub[k];
  }
  const remove: string[] = LEGACY_PUBLIC_PRIVATE_KEYS.filter((k) => k in pub);
  if (pub.hideBirthDate === true && pub.birthDate != null) remove.push("birthDate");
  if (pub.hideLastSeen === true && "lastSeenAt" in pub) remove.push("lastSeenAt");
  if (Object.keys(copy).length === 0 && remove.length === 0) return null;
  return { copy, remove };
}

/** What the public doc should hold for the birth date: the date itself only
 * while it is not hidden, otherwise nothing (`null` = delete the field). */
export function publicBirthDate(birthDate: string | null, hidden: boolean): string | null {
  return hidden || !birthDate ? null : birthDate;
}
