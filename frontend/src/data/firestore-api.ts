import {
  EmailAuthProvider,
  createUserWithEmailAndPassword,
  deleteUser,
  onAuthStateChanged,
  reauthenticateWithCredential,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signOut,
  updatePassword,
  type User as FirebaseAuthUser,
} from "firebase/auth";
import {
  FieldPath,
  Timestamp,
  arrayRemove,
  arrayUnion,
  collection,
  deleteDoc,
  deleteField,
  doc,
  endAt,
  getDoc,
  getCountFromServer,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  startAt,
  updateDoc,
  where,
  writeBatch,
} from "firebase/firestore";
import { auth, db } from "../firebase";
import { AVATAR_COLORS, TIER_META, TIER_RANK, WELCOME_BONUS, parseTier } from "../constants";
import { clearChatLock } from "./chat-lock";
import { OFFLINE_MESSAGE, isOfflineError, isOnline } from "../utils/offline";
import { ChatFolder, ChatMessage, ChatSummary, MessageType, PremiumPlan, PremiumTier, PublicUser, SiteRole, Report, User, UserBadge, WalletTransaction } from "../types";
import { lastMessagePreview } from "../utils/messagePreview";
import { chunk } from "../utils/selection";
import { isRecord, num, str, strArr, strListMap, strMap, strOrNull } from "./sanitize";
import { mergeOwnData, planMigration, publicBirthDate } from "./private-profile";
import { ReportReason, clipReportText, getReportedIds, isReportReason, reportDocId, rememberReported } from "../utils/reports";

export class DataError extends Error {}

/** Throws a readable "Потрібен інтернет" up front when offline - and also
 * when the browser claims to be online but the server is unreachable. Use
 * around transactions and payments, which cannot be queued offline. */
export function assertOnline(): void {
  if (!isOnline()) throw new DataError(OFFLINE_MESSAGE);
}
async function onlineOnly<T>(fn: () => Promise<T>): Promise<T> {
  assertOnline();
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof DataError) && isOfflineError(err)) throw new DataError(OFFLINE_MESSAGE);
    throw err;
  }
}

/** Accepts "@olha" or "olha" alike - usernames are stored without the "@". */
export function normalizeUsername(raw: string): string {
  return raw.trim().toLowerCase().replace(/^@/, "");
}

function tsToIso(ts: unknown): string {
  if (ts instanceof Timestamp) return ts.toDate().toISOString();
  return new Date().toISOString();
}
function randomColor(): string {
  return AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];
}

/* ---------------- auth ---------------- */

export function watchAuth(cb: (fbUser: FirebaseAuthUser | null) => void) {
  return onAuthStateChanged(auth, cb);
}

/** Firebase Auth keeps the email locally for the signed-in user - it is
 * never stored in the Firestore user doc, so read it from here. */
export function getCurrentEmail(): string | null {
  return auth.currentUser?.email ?? null;
}

/** Step 1 of sign-up: the email/password account. The profile document is
 * only written by `finishRegistration`, after the phone is SMS-verified. */
export async function createAuthAccount(email: string, password: string): Promise<void> {
  await createUserWithEmailAndPassword(auth, email, password);
}

/** Drops a half-finished sign-up (auth account without a profile). */
export async function discardUnfinishedAccount(): Promise<void> {
  const fbUser = auth.currentUser;
  if (!fbUser) return;
  try {
    await deleteUser(fbUser);
  } catch {
    await signOut(auth).catch(() => {});
  }
}

/** Step 2 of sign-up, once the phone is verified and linked: reserves the
 * username + phone and creates the profile in one transaction. */
export async function finishRegistration(
  username: string,
  displayName: string,
  birthDate: string | null,
  phone: string
): Promise<string> {
  const fbUser = auth.currentUser;
  if (!fbUser) throw new DataError("Сесію реєстрації втрачено — почни спочатку");
  const uid = fbUser.uid;
  const usernameLower = username.trim().toLowerCase();
  try {
    await runTransaction(db, async (tx) => {
      const usernameRef = doc(db, "usernames", usernameLower);
      if ((await tx.get(usernameRef)).exists()) throw new DataError("Це ім'я користувача вже зайняте");

      const phoneRef = doc(db, "phones", phone);
      if ((await tx.get(phoneRef)).exists()) throw new DataError("Цей номер телефону вже зареєстровано");

      const userRef = doc(db, "users", uid);
      tx.set(usernameRef, { uid });
      tx.set(phoneRef, { uid });
      // phone + birth date are private (owner-only doc); the public profile
      // mirrors the birth date while it is not hidden (it isn't by default)
      tx.set(privateProfileRef(uid), { phone, birthDate });
      tx.set(userRef, {
        uid,
        username,
        usernameLower,
        displayName,
        birthDate,
        bio: "Привіт! Я користуюсь 100 ГРАМ 🥃",
        avatarColor: randomColor(),
        isPremium: false,
        premiumUntil: null,
        grams: WELCOME_BONUS,
        createdAt: serverTimestamp(),
      });
      const txRef = doc(collection(userRef, "transactions"));
      tx.set(txRef, {
        amount: WELCOME_BONUS,
        type: "welcome_bonus",
        note: "Вітальний бонус",
        counterpart: null,
        counterpartUsername: null,
        createdAt: serverTimestamp(),
      });
    });
  } catch (err) {
    await deleteUser(fbUser).catch(() => signOut(auth).catch(() => {}));
    if (err instanceof DataError) throw err;
    throw new DataError("Не вдалося завершити реєстрацію");
  }
  return uid;
}

export async function loginUser(email: string, password: string): Promise<void> {
  assertOnline();
  try {
    await signInWithEmailAndPassword(auth, email.trim(), password);
  } catch (err) {
    if (isOfflineError(err)) throw new DataError(OFFLINE_MESSAGE);
    throw err;
  }
}

/** After a phone sign-in: a number that was never registered makes Firebase
 * create a bare account with no profile - remove it and say so. */
export async function requireProfileAfterPhoneLogin(): Promise<void> {
  const fbUser = auth.currentUser;
  if (!fbUser) return;
  const has = await getDoc(doc(db, "users", fbUser.uid)).then((s) => s.exists()).catch(() => false);
  if (!has) {
    await deleteUser(fbUser).catch(() => signOut(auth).catch(() => {}));
    throw new DataError("Акаунта з таким номером немає. Спочатку зареєструйся.");
  }
}

/** Finds a user by phone number (exact match), for the "new chat" search. */
export async function searchUserByPhone(phone: string, excludeUid: string): Promise<PublicUser | null> {
  const snap = await getDoc(doc(db, "phones", phone)).catch(() => null);
  if (!snap?.exists()) return null;
  const uid = (snap.data() as { uid: string }).uid;
  if (uid === excludeUid) return null;
  const u = await getUserProfile(uid);
  if (!u) return null;
  return {
    id: u.id,
    username: u.username,
    displayName: u.displayName,
    bio: u.bio,
    avatarColor: u.avatarColor,
    avatarUrl: u.avatarUrl,
    isPremium: u.isPremium,
    premiumTier: u.premiumTier ?? null,
  };
}

/** Sets, changes or clears the phone on the signed-in account, keeping the
 * unique `phones/{digits}` reservation in step with it. */
export async function setMyPhone(uid: string, oldPhone: string | null, newPhone: string | null): Promise<void> {
  return onlineOnly(async () => {
    if (oldPhone === newPhone) return;
    await ensurePrivateProfileMigrated(uid);
    await runTransaction(db, async (tx) => {
      if (newPhone) {
        const ref = doc(db, "phones", newPhone);
        const snap = await tx.get(ref);
        if (snap.exists() && (snap.data() as { uid: string }).uid !== uid) {
          throw new DataError("Цей номер телефону вже використовується");
        }
        // already reserved by this account (rules allow no update) - keep it
        if (!snap.exists()) tx.set(ref, { uid });
      }
      if (oldPhone) tx.delete(doc(db, "phones", oldPhone));
      // the number lives in the owner-only private profile (firestore.rules
      // ties the phones/{digits} reservation to it)
      tx.set(privateProfileRef(uid), { phone: newPhone }, { merge: true });
    });
  });
}

export async function logoutUser(): Promise<void> {
  await signOut(auth);
}

async function reauthenticate(currentPassword: string): Promise<void> {
  const fbUser = auth.currentUser;
  if (!fbUser || !fbUser.email) throw new DataError("Ви не увійшли в акаунт");
  try {
    await reauthenticateWithCredential(fbUser, EmailAuthProvider.credential(fbUser.email, currentPassword));
  } catch {
    throw new DataError("Невірний поточний пароль");
  }
}

export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  await reauthenticate(currentPassword);
  try {
    await updatePassword(auth.currentUser!, newPassword);
  } catch {
    throw new DataError("Не вдалося змінити пароль");
  }
}

/** Deletes the account's own profile data and Firebase Auth user. Chats
 * and messages the account took part in are left in place - removing
 * them everywhere they're referenced is out of scope here - but the
 * username is freed up and the account itself is gone. */
/** "Forgot the chat password": prove it's you with the account password,
 * then wipe the chat lock (password + every locked/hidden flag). */
export async function resetChatLockWithAccountPassword(currentPassword: string, uid: string): Promise<void> {
  await reauthenticate(currentPassword);
  await clearChatLock(uid);
}

export async function deleteAccount(currentPassword: string, uid: string, usernameLower: string, phone?: string | null): Promise<void> {
  await reauthenticate(currentPassword);
  if (phone) await deleteDoc(doc(db, "phones", phone)).catch(() => {});
  await clearChatLock(uid).catch(() => {});
  await deleteDoc(privateProfileRef(uid)).catch(() => {});
  await deleteDoc(doc(db, "usernames", usernameLower)).catch(() => {});
  await deleteDoc(doc(db, "users", uid)).catch(() => {});
  await deleteUser(auth.currentUser!);
}

/* ---------------- users ---------------- */

/** users/{uid}/private/profile: phone, birth date, blocked users and the
 * chat-list prefs - owner-only (see data/private-profile.ts). */
function privateProfileRef(uid: string) {
  return doc(db, "users", uid, "private", "profile");
}

/** Premium lapses when its end date passes - the stored flag is never reset. */
function isPremiumActive(d: Record<string, unknown>): boolean {
  if (!d.isPremium) return false;
  const until = d.premiumUntil;
  return until instanceof Timestamp ? until.toDate() > new Date() : true;
}

function mapBadge(v: unknown): UserBadge | null {
  return isRecord(v) && typeof v.text === "string" && typeof v.color === "string" ? { text: v.text, color: v.color } : null;
}

function mapFolders(v: unknown): ChatFolder[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter(isRecord)
    .filter((f) => typeof f.id === "string")
    .map((f) => ({ id: f.id as string, name: str(f.name), chatIds: strArr(f.chatIds) }));
}

/** Maps a profile document. `own` = the signed-in user's merged public +
 * private data; for anyone else only the public part is exposed, and hidden
 * birth date / last-seen are dropped even if an old document still has them. */
function mapUserData(id: string, d: Record<string, unknown>, own: boolean): User {
  const premium = isPremiumActive(d);
  const hideBirthDate = d.hideBirthDate === true;
  const hideLastSeen = d.hideLastSeen === true;
  return {
    id,
    username: str(d.username),
    displayName: str(d.displayName),
    bio: str(d.bio),
    avatarColor: str(d.avatarColor, "#999"),
    avatarUrl: strOrNull(d.avatarUrl),
    isPremium: premium,
    premiumTier: premium ? parseTier(d.premiumTier) : null,
    premiumUntil: d.premiumUntil ? tsToIso(d.premiumUntil) : null,
    siteRole: d.siteRole === "moderator" ? "moderator" : null,
    grams: num(d.grams),
    mutedGlobally: d.mutedGlobally === true,
    birthDate: own || !hideBirthDate ? strOrNull(d.birthDate) : null,
    emojiStatus: strOrNull(d.emojiStatus),
    statusText: strOrNull(d.statusText),
    nameColor: strOrNull(d.nameColor),
    profileBanner: strOrNull(d.profileBanner),
    phone: own ? strOrNull(d.phone) : null,
    hideBirthDate,
    lastSeenAt: !hideLastSeen && d.lastSeenAt instanceof Timestamp ? d.lastSeenAt.toDate().toISOString() : null,
    hideLastSeen,
    mutedChats: own ? strArr(d.mutedChats) : [],
    blockedUids: own ? strArr(d.blockedUids) : [],
    pinnedChats: own ? strArr(d.pinnedChats) : [],
    archivedChats: own ? strArr(d.archivedChats) : [],
    hiddenChats: own ? strMap(d.hiddenChats) : {},
    chatFolders: own ? mapFolders(d.chatFolders) : [],
    badge: mapBadge(d.badge),
    showAdminBadge: d.showAdminBadge === true,
  };
}

/** Someone's public profile. */
function mapUser(snap: { id: string; data: () => Record<string, unknown> | undefined }): User {
  return mapUserData(snap.id, snap.data() ?? {}, false);
}

function isMe(uid: string): boolean {
  return auth.currentUser?.uid === uid;
}

/* --- migration of legacy private fields out of the public profile --- */

const migrated = new Map<string, Promise<void>>();

/** Moves the signed-in user's legacy private fields (phone, prefs, blocked
 * users, a hidden birth date / last-seen) out of the world-readable profile
 * into users/{uid}/private/profile, in one atomic batch: copy what the
 * private doc lacks, delete the public copies. Idempotent, and safe to
 * interrupt - until it lands, reads merge in the legacy values. Runs once per
 * session (again after a failure). The batch is only queued here, not awaited
 * to the server, so it also works offline. */
export function ensurePrivateProfileMigrated(uid: string): Promise<void> {
  if (!isMe(uid)) return Promise.resolve();
  const running = migrated.get(uid);
  if (running) return running;
  const p = (async () => {
    const pubRef = doc(db, "users", uid);
    const [pubSnap, privSnap] = await Promise.all([getDoc(pubRef), getDoc(privateProfileRef(uid))]);
    if (!pubSnap.exists()) return;
    const plan = planMigration(pubSnap.data(), privSnap.exists() ? privSnap.data() : {});
    if (!plan) return;
    const batch = writeBatch(db);
    batch.set(privateProfileRef(uid), plan.copy, { merge: true });
    if (plan.remove.length) {
      batch.update(pubRef, Object.fromEntries(plan.remove.map((k) => [k, deleteField()])));
    }
    // queued locally at once; a rejection (rules, network) allows a retry
    batch.commit().catch(() => migrated.delete(uid));
  })().catch(() => {
    migrated.delete(uid);
  });
  migrated.set(uid, p);
  return p;
}

/** The signed-in user's own profile, live: public doc + private doc merged
 * (legacy public values fill in whatever the private doc doesn't have yet). */
export function subscribeUser(uid: string, cb: (user: User | null) => void) {
  let pub: Record<string, unknown> | null | undefined;
  let priv: Record<string, unknown> | undefined;
  const emit = () => {
    if (pub === null) return cb(null);
    if (pub === undefined || priv === undefined) return;
    cb(mapUserData(uid, mergeOwnData(pub, priv), true));
  };
  const unsubPub = onSnapshot(
    doc(db, "users", uid),
    (snap) => {
      pub = snap.exists() ? snap.data() : null;
      emit();
    },
    // a denied/failed listener must not leave the app on its loading screen
    () => {
      pub = null;
      emit();
    }
  );
  const unsubPriv = onSnapshot(
    privateProfileRef(uid),
    (snap) => {
      priv = snap.exists() ? snap.data() : {};
      emit();
    },
    () => {
      priv = {};
      emit();
    }
  );
  return () => {
    unsubPub();
    unsubPriv();
  };
}

export async function updateProfile(
  uid: string,
  patch: { displayName?: string; bio?: string; avatarColor?: string; avatarUrl?: string | null; showAdminBadge?: boolean; birthDate?: string | null; hideBirthDate?: boolean; hideLastSeen?: boolean; emojiStatus?: string | null; statusText?: string | null; nameColor?: string | null; profileBanner?: string | null }
) {
  const { birthDate, hideBirthDate, hideLastSeen, ...rest } = patch;
  const pubPatch: Record<string, unknown> = { ...rest };
  const batch = writeBatch(db);
  if (hideLastSeen !== undefined) {
    pubPatch.hideLastSeen = hideLastSeen;
    // a hidden "last seen" is not kept anywhere others can read it
    if (hideLastSeen) pubPatch.lastSeenAt = deleteField();
  }
  if (birthDate !== undefined || hideBirthDate !== undefined) {
    await ensurePrivateProfileMigrated(uid);
    let current: { birthDate: string | null; hidden: boolean } = { birthDate: null, hidden: false };
    if (birthDate === undefined || hideBirthDate === undefined) {
      const [pubSnap, privSnap] = await Promise.all([getDoc(doc(db, "users", uid)), getDoc(privateProfileRef(uid))]);
      const merged = mapUserData(uid, mergeOwnData(pubSnap.data() ?? {}, privSnap.data() ?? {}), true);
      current = { birthDate: merged.birthDate ?? null, hidden: !!merged.hideBirthDate };
    }
    const nextBirth = birthDate !== undefined ? birthDate : current.birthDate;
    const nextHidden = hideBirthDate !== undefined ? hideBirthDate : current.hidden;
    if (hideBirthDate !== undefined) pubPatch.hideBirthDate = hideBirthDate;
    // the private doc always has the date; the public one only while shown
    pubPatch.birthDate = publicBirthDate(nextBirth, nextHidden) ?? deleteField();
    batch.set(privateProfileRef(uid), { birthDate: nextBirth }, { merge: true });
  }
  batch.update(doc(db, "users", uid), pubPatch);
  await batch.commit();
}

/** Writes owner-only prefs (merged into users/{uid}/private/profile). */
async function updatePrivateProfile(uid: string, data: Record<string, unknown>): Promise<void> {
  await ensurePrivateProfileMigrated(uid);
  await setDoc(privateProfileRef(uid), data, { merge: true });
}

/** Site-admin only: grants or clears a custom badge on someone else's
 * profile. Firestore rules restrict this write to the hardcoded
 * SITE_ADMIN_USERNAME and to only this one field. */
export async function setUserBadge(uid: string, badge: UserBadge | null): Promise<void> {
  await updateDoc(doc(db, "users", uid), { badge });
}

/** Site-admin only: mutes/unmutes a user across every chat. */
export async function setGlobalMute(uid: string, muted: boolean): Promise<void> {
  await updateDoc(doc(db, "users", uid), { mutedGlobally: muted });
}

/** Site-admin only: gives someone a subscription (stacks on remaining time,
 * and may overwrite a different tier - the admin is not bound by the
 * no-downgrade rule of purchases). */
export async function grantSubscription(uid: string, tier: PremiumTier, days: number): Promise<void> {
  await runTransaction(db, async (tx) => {
    const ref = doc(db, "users", uid);
    const snap = await tx.get(ref);
    if (!snap.exists()) throw new DataError("Користувача не знайдено");
    const until = snap.data().premiumUntil as Timestamp | null;
    const now = new Date();
    const base = until && until.toDate() > now ? until.toDate() : now;
    tx.update(ref, {
      isPremium: true,
      premiumTier: tier,
      premiumUntil: Timestamp.fromDate(new Date(base.getTime() + days * 24 * 60 * 60 * 1000)),
    });
  });
}

/** Site-admin only: ends someone's subscription immediately. */
export async function revokeSubscription(uid: string): Promise<void> {
  await updateDoc(doc(db, "users", uid), { isPremium: false, premiumTier: null, premiumUntil: null });
}

/** Site-admin only: appoints (or with null dismisses) a moderator. */
export async function setSiteRole(uid: string, role: SiteRole | null): Promise<void> {
  await updateDoc(doc(db, "users", uid), { siteRole: role });
}

/** Fetches another user's profile to display (bio, premium status, ...).
 * The result also carries `grams`/`email` because they come off the same
 * document, but the UI must not show those for anyone but yourself. */
export async function getUserProfile(uid: string): Promise<User | null> {
  const snap = await getDoc(doc(db, "users", uid));
  if (!snap.exists()) return null;
  if (!isMe(uid)) return mapUser(snap);
  // your own profile: include the private part (e.g. a hidden birth date)
  const priv = await getDoc(privateProfileRef(uid)).catch(() => null);
  return mapUserData(uid, mergeOwnData(snap.data(), priv?.exists() ? priv.data() : {}), true);
}

export async function searchUsers(queryText: string, excludeUid: string): Promise<PublicUser[]> {
  const qLower = normalizeUsername(queryText);
  if (qLower.length < 2) return [];
  const qy = query(
    collection(db, "users"),
    orderBy("usernameLower"),
    startAt(qLower),
    endAt(qLower + ""),
    limit(20)
  );
  const snap = await getDocs(qy);
  return snap.docs
    .filter((d) => d.id !== excludeUid)
    .map((d) => {
      const u = mapUser(d);
      return {
        id: u.id,
        username: u.username,
        displayName: u.displayName,
        bio: u.bio,
        avatarColor: u.avatarColor,
        avatarUrl: u.avatarUrl,
        isPremium: u.isPremium,
        premiumTier: u.premiumTier ?? null,
      };
    });
}

/* ---------------- chats ---------------- */

interface MemberProfile {
  username: string;
  displayName: string;
  avatarColor: string;
  avatarUrl?: string | null;
}

function toMemberProfile(u: { username: string; displayName: string; avatarColor: string; avatarUrl?: string | null }): MemberProfile {
  return { username: u.username, displayName: u.displayName, avatarColor: u.avatarColor, avatarUrl: u.avatarUrl ?? null };
}

/** memberProfiles entries, keeping only well-formed ones. */
function mapMemberProfiles(v: unknown): Record<string, MemberProfile> {
  if (!isRecord(v)) return {};
  const out: Record<string, MemberProfile> = {};
  for (const [uid, p] of Object.entries(v)) {
    if (!isRecord(p)) continue;
    out[uid] = {
      username: str(p.username, uid),
      displayName: str(p.displayName, str(p.username, uid)),
      avatarColor: str(p.avatarColor, "#999"),
      avatarUrl: strOrNull(p.avatarUrl),
    };
  }
  return out;
}

function mapTimeMap(v: unknown): Record<string, string> {
  if (!isRecord(v)) return {};
  return Object.fromEntries(Object.entries(v).map(([uid, ts]) => [uid, tsToIso(ts)]));
}

function mapChat(snap: { id: string; data: () => Record<string, unknown> }, myUid: string): ChatSummary {
  const d = snap.data();
  const memberUids = strArr(d.memberUids);
  const profiles = mapMemberProfiles(d.memberProfiles);
  const isGroup = d.isGroup === true;
  const isChannel = d.isChannel === true;
  const otherUid = memberUids.find((u) => u !== myUid);
  const isSaved = !isGroup && snap.id === savedChatId(myUid);
  const name = isSaved
    ? "Збережене"
    : isGroup
    ? str(d.name) || (isChannel ? "Канал" : "Група")
    : otherUid
      ? profiles[otherUid]?.displayName ?? "Чат"
      : "Чат";
  const avatarColor = isSaved ? "#8b6cf0" : isGroup ? (isChannel ? "#3d8fdb" : "#8774e1") : otherUid ? profiles[otherUid]?.avatarColor ?? "#999" : "#999";
  const avatarUrl = isGroup ? strOrNull(d.avatarUrl) : otherUid ? profiles[otherUid]?.avatarUrl ?? null : null;
  const rawLastMessage = d.lastMessage;
  const lastMessage = isRecord(rawLastMessage)
    ? {
        content: str(rawLastMessage.content),
        senderId: str(rawLastMessage.senderUid),
        createdAt: tsToIso(rawLastMessage.createdAt),
      }
    : null;
  return {
    id: snap.id,
    isGroup,
    isChannel,
    isSaved,
    description: strOrNull(d.description),
    name,
    avatarColor,
    avatarUrl,
    members: memberUids.map((u) => ({
      id: u,
      username: profiles[u]?.username ?? u,
      displayName: profiles[u]?.displayName ?? u,
      avatarColor: profiles[u]?.avatarColor ?? "#999",
      avatarUrl: profiles[u]?.avatarUrl ?? null,
      bio: "",
      isPremium: false,
    })),
    adminUids: strArr(d.adminUids),
    mutedUids: strArr(d.mutedUids),
    lastMessage,
    readBy: mapTimeMap(d.readBy),
    deliveredTo: mapTimeMap(d.deliveredTo),
    updatedAt: d.updatedAt ? tsToIso(d.updatedAt) : tsToIso(d.createdAt),
    pinnedMessageId: strOrNull(d.pinnedMessageId),
    isPublic: d.isPublic === true,
    inviteCode: strOrNull(d.inviteCode),
  };
}

/* ---------------- Saved messages + chat list prefs ---------------- */

export function savedChatId(uid: string): string {
  return "saved_" + uid;
}

/** Everyone's private "Saved messages" chat: a chat whose only member is
 * its owner. Created lazily the first time it is opened. */
export async function ensureSavedChat(me: User): Promise<string> {
  const chatId = savedChatId(me.id);
  const chatRef = doc(db, "chats", chatId);
  const snap = await getDoc(chatRef);
  if (!snap.exists()) {
    await setDoc(chatRef, {
      isGroup: false,
      isChannel: false,
      name: null,
      memberUids: [me.id],
      memberProfiles: { [me.id]: toMemberProfile(me) },
      adminUids: [],
      lastMessage: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }
  return chatId;
}

export async function setChatPinned(uid: string, chatId: string, pinned: boolean): Promise<void> {
  await updatePrivateProfile(uid, { pinnedChats: pinned ? arrayUnion(chatId) : arrayRemove(chatId) });
}

/** Personal "do not disturb" for one chat (no sound), unlike the admin mute. */
/** Marks the chat as read by this user up to now (server time). */
export async function markChatRead(chatId: string, uid: string): Promise<void> {
  await updateDoc(doc(db, "chats", chatId), new FieldPath("readBy", uid), serverTimestamp()).catch(() => {});
}

/** Records that this user's client has received the chat's latest message
 * (✓✓ grey for the sender). Silently ignored when rules deny it - e.g.
 * before the updated firestore.rules are published. */
export async function markChatDelivered(chatId: string, uid: string): Promise<void> {
  await updateDoc(doc(db, "chats", chatId), new FieldPath("deliveredTo", uid), serverTimestamp()).catch(() => {});
}

/** How many messages arrived after `sinceIso` (server-side count, cheap). */
export async function countMessagesSince(chatId: string, sinceIso: string): Promise<number> {
  const qy = query(collection(db, "chats", chatId, "messages"), where("createdAt", ">", Timestamp.fromDate(new Date(sinceIso))));
  const snap = await getCountFromServer(qy);
  return snap.data().count;
}

export async function setChatMutedForMe(uid: string, chatId: string, muted: boolean): Promise<void> {
  await updatePrivateProfile(uid, { mutedChats: muted ? arrayUnion(chatId) : arrayRemove(chatId) });
}

/** Soft block: the person's chat disappears from the list and stops making
 * sounds. (Rules can't stop them from writing - it only mutes them for you.) */
export async function setUserBlocked(uid: string, otherUid: string, blocked: boolean): Promise<void> {
  await updatePrivateProfile(uid, { blockedUids: blocked ? arrayUnion(otherUid) : arrayRemove(otherUid) });
}

/** Saves the user's chat-list folders (the whole list at once, it is small). */
export async function setChatFolders(uid: string, folders: ChatFolder[]): Promise<void> {
  await updatePrivateProfile(uid, { chatFolders: folders });
}

/** Presence heartbeat - the timestamp other people's "last seen" is built
 * from. Skipped while the user hides their last-seen time (firestore.rules
 * refuse the write then anyway). */
export async function touchLastSeen(uid: string, hidden = false): Promise<void> {
  if (hidden) return;
  await updateDoc(doc(db, "users", uid), { lastSeenAt: serverTimestamp() }).catch(() => {});
}

export async function requestPasswordReset(email: string): Promise<void> {
  await sendPasswordResetEmail(auth, email.trim());
}

export async function setChatArchived(uid: string, chatId: string, archived: boolean): Promise<void> {
  await updatePrivateProfile(uid, {
    archivedChats: archived ? arrayUnion(chatId) : arrayRemove(chatId),
    // archiving an already-pinned chat unpins it, like Telegram
    ...(archived ? { pinnedChats: arrayRemove(chatId) } : {}),
  });
}

/** "Delete" a chat for this user only: it disappears from their list until
 * a newer message arrives. The other members' copy is untouched. */
export async function hideChatForMe(uid: string, chatId: string): Promise<void> {
  // setDoc(merge) merges nested maps, so this adds one hiddenChats entry
  await updatePrivateProfile(uid, {
    hiddenChats: { [chatId]: new Date().toISOString() },
    pinnedChats: arrayRemove(chatId),
    archivedChats: arrayRemove(chatId),
  });
}

/** Live profile of another user (avatar/name), so chat lists don't rely on
 * the copy frozen into `memberProfiles` when the chat was created. */
export function subscribePublicProfile(uid: string, cb: (u: User | null) => void) {
  return onSnapshot(doc(db, "users", uid), (snap) => cb(snap.exists() ? mapUser(snap) : null));
}

export function subscribeChats(myUid: string, cb: (chats: ChatSummary[]) => void) {
  const qy = query(collection(db, "chats"), where("memberUids", "array-contains", myUid));
  return onSnapshot(
    qy,
    (snap) => {
      const chats = snap.docs.map((d) => mapChat(d, myUid));
      chats.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
      cb(chats);
    },
    () => cb([])
  );
}

export async function startDirectChat(me: User, otherUsername: string): Promise<string> {
  const usernameLower = normalizeUsername(otherUsername);
  const unameSnap = await getDoc(doc(db, "usernames", usernameLower));
  if (!unameSnap.exists()) throw new DataError("Користувача не знайдено");
  const otherUid = (unameSnap.data() as { uid: string }).uid;
  if (otherUid === me.id) throw new DataError("Не можна писати самому собі");

  const chatId = "dm_" + [me.id, otherUid].sort().join("_");
  const chatRef = doc(db, "chats", chatId);
  const chatSnap = await getDoc(chatRef);
  if (!chatSnap.exists()) {
    const otherSnap = await getDoc(doc(db, "users", otherUid));
    if (!otherSnap.exists()) throw new DataError("Користувача не знайдено");
    const other = mapUser(otherSnap);
    await setDoc(chatRef, {
      isGroup: false,
      isChannel: false,
      name: null,
      memberUids: [me.id, otherUid].sort(),
      memberProfiles: {
        [me.id]: toMemberProfile(me),
        [otherUid]: toMemberProfile(other),
      },
      adminUids: [],
      lastMessage: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }
  return chatId;
}

/**
 * Creates a group (everyone can post) or a channel (only admins can post).
 * `memberUsernames` are the initial members besides the creator, who is
 * always added as a member and as the first admin.
 */
export async function createGroupChat(
  creator: User,
  name: string,
  memberUsernames: string[],
  isChannel: boolean,
  isPublic = false
): Promise<string> {
  const trimmedName = name.trim();
  if (!trimmedName) throw new DataError("Вкажи назву");

  const uniqueUsernames = Array.from(new Set(memberUsernames.map((u) => u.trim().replace(/^@/, "")).filter(Boolean)));
  const memberProfiles: Record<string, MemberProfile> = {
    [creator.id]: toMemberProfile(creator),
  };
  const memberUids = [creator.id];

  for (const username of uniqueUsernames) {
    const unameSnap = await getDoc(doc(db, "usernames", normalizeUsername(username)));
    if (!unameSnap.exists()) throw new DataError(`Користувача @${username} не знайдено`);
    const uid = (unameSnap.data() as { uid: string }).uid;
    if (uid === creator.id || memberUids.includes(uid)) continue;
    const userSnap = await getDoc(doc(db, "users", uid));
    if (!userSnap.exists()) continue;
    const u = mapUser(userSnap);
    memberUids.push(uid);
    memberProfiles[uid] = toMemberProfile(u);
  }

  const chatId = (isChannel ? "ch_" : "grp_") + crypto.randomUUID();
  const chatRef = doc(db, "chats", chatId);
  await setDoc(chatRef, {
    isGroup: true,
    isChannel,
    name: trimmedName,
    memberUids,
    memberProfiles,
    adminUids: [creator.id],
    isPublic,
    // private chats are entered only through a link carrying this code
    inviteCode: isPublic ? null : newInviteCode(),
    lastMessage: null,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  return chatId;
}

function newInviteCode(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

/** Public groups/channels whose name or description contains `queryText`.
 * Firestore has no substring search, so this pulls the public chats (a
 * single-field equality query, no composite index needed) and filters here. */
export async function searchPublicChats(queryText: string, myUid: string): Promise<ChatSummary[]> {
  const q = queryText.trim().toLowerCase().replace(/^@/, "");
  if (q.length < 2) return [];
  const snap = await getDocs(query(collection(db, "chats"), where("isPublic", "==", true), limit(200)));
  return snap.docs
    .map((d) => mapChat(d, myUid))
    .filter((c) => c.name.toLowerCase().includes(q) || (c.description ?? "").toLowerCase().includes(q))
    .sort((a, b) => b.members.length - a.members.length)
    .slice(0, 20);
}

/** What a non-member may see of a chat: only possible for public chats
 * (rules deny the read for private ones, which is reported as `null`). */
export async function getChatPreview(chatId: string, myUid: string): Promise<ChatSummary | null | "private"> {
  try {
    const snap = await getDoc(doc(db, "chats", chatId));
    return snap.exists() ? mapChat(snap, myUid) : null;
  } catch {
    return "private";
  }
}

/** Joins a group/channel yourself: allowed by the rules for public chats, and
 * for private ones only when `inviteCode` matches the chat's own code. */
export async function joinChat(me: User, chatId: string, inviteCode?: string | null): Promise<void> {
  try {
    await updateDoc(doc(db, "chats", chatId), {
      memberUids: arrayUnion(me.id),
      [`memberProfiles.${me.id}`]: { ...toMemberProfile(me), ...(inviteCode ? { joinCode: inviteCode } : {}) },
    });
  } catch {
    throw new DataError("Не вдалося приєднатися — посилання недійсне або чат закритий");
  }
  // a newcomer starts "caught up", the earlier history is not an unread pile
  await markChatRead(chatId, me.id);
}

/** Admin-only: makes a group/channel public (searchable, anyone can join) or
 * private (link only). A public chat is readable by everyone, so it keeps no
 * invite code; going private always issues a fresh one - links shared before
 * (or read while it was public) never work again. */
export async function setChatPublic(chat: ChatSummary, isPublic: boolean): Promise<void> {
  await updateDoc(doc(db, "chats", chat.id), {
    isPublic,
    inviteCode: isPublic ? null : newInviteCode(),
  });
}

/** Admin-only: replaces the invite code, so every previously shared link stops working. */
export async function resetInviteCode(chatId: string): Promise<void> {
  await updateDoc(doc(db, "chats", chatId), { inviteCode: newInviteCode() });
}

/**
 * Invites more people into an existing group/channel by @username.
 * A plain group lets any current member invite; a channel needs admin
 * rights (matched by firestore.rules - see the "member addition" clause).
 */
export async function addChatMembers(chat: ChatSummary, usernames: string[]): Promise<void> {
  const uniqueUsernames = Array.from(new Set(usernames.map((u) => u.trim().replace(/^@/, "")).filter(Boolean)));
  if (uniqueUsernames.length === 0) return;

  const newMemberUids: string[] = [];
  const newProfiles: Record<string, MemberProfile> = {};

  for (const username of uniqueUsernames) {
    const unameSnap = await getDoc(doc(db, "usernames", normalizeUsername(username)));
    if (!unameSnap.exists()) throw new DataError(`Користувача @${username} не знайдено`);
    const uid = (unameSnap.data() as { uid: string }).uid;
    if (chat.members.some((m) => m.id === uid) || newMemberUids.includes(uid)) continue;
    const userSnap = await getDoc(doc(db, "users", uid));
    if (!userSnap.exists()) continue;
    const u = mapUser(userSnap);
    newMemberUids.push(uid);
    newProfiles[uid] = toMemberProfile(u);
  }
  if (newMemberUids.length === 0) return;

  const patch: Record<string, unknown> = { memberUids: arrayUnion(...newMemberUids) };
  for (const uid of newMemberUids) patch[`memberProfiles.${uid}`] = newProfiles[uid];
  await updateDoc(doc(db, "chats", chat.id), patch);
}

/** Admin-only: kicks a member out of a group/channel entirely. */
export async function removeChatMember(chatId: string, uid: string): Promise<void> {
  await updateDoc(doc(db, "chats", chatId), {
    memberUids: arrayRemove(uid),
    adminUids: arrayRemove(uid),
    [`memberProfiles.${uid}`]: deleteField(),
  });
}

/** Admin-only: promotes or demotes a member. */
export async function setChatAdmin(chatId: string, uid: string, makeAdmin: boolean): Promise<void> {
  await updateDoc(doc(db, "chats", chatId), {
    adminUids: makeAdmin ? arrayUnion(uid) : arrayRemove(uid),
  });
}

/** Admin-only: renames a group/channel. */
/** Admin-only: the group/channel photo and description. */
export async function updateChatInfo(
  chatId: string,
  patch: { description?: string | null; avatarUrl?: string | null }
): Promise<void> {
  await updateDoc(doc(db, "chats", chatId), patch);
}

/** Leave a group or channel yourself (rules allow removing only your own uid). */
export async function leaveChat(chatId: string, uid: string): Promise<void> {
  await removeChatMember(chatId, uid);
}

export async function renameChat(chatId: string, name: string): Promise<void> {
  const trimmed = name.trim();
  if (!trimmed) throw new DataError("Вкажи назву");
  await updateDoc(doc(db, "chats", chatId), { name: trimmed });
}

/** Admin-only: mutes/unmutes a member within just this one chat. */
export async function setChatMute(chatId: string, uid: string, muted: boolean): Promise<void> {
  await updateDoc(doc(db, "chats", chatId), {
    mutedUids: muted ? arrayUnion(uid) : arrayRemove(uid),
  });
}

/** Pins (or, with `null`, unpins) a message so it shows as a banner at the
 * top of the chat. Allowed for any member in a direct chat, admins only in
 * a group/channel - enforced in firestore.rules, not just here. */
export async function pinMessage(chatId: string, messageId: string | null): Promise<void> {
  await updateDoc(doc(db, "chats", chatId), { pinnedMessageId: messageId });
}

/* ---------------- messages ---------------- */

function mapReplyTo(v: unknown): ChatMessage["replyTo"] {
  if (!isRecord(v)) return null;
  return { id: str(v.id), name: str(v.name), text: str(v.text), type: mapMessageType(v.type) };
}

function mapMessageType(v: unknown): MessageType {
  return v === "image" || v === "poll" || v === "voice" ? v : "text";
}

function mapPoll(v: unknown): ChatMessage["poll"] {
  if (!isRecord(v)) return null;
  return { question: str(v.question), options: strArr(v.options), votes: strListMap(v.votes) };
}

function mapMessage(snap: { id: string; data: () => Record<string, unknown> }, chatId: string, pending = false): ChatMessage {
  const d = snap.data();
  return {
    id: snap.id,
    chatId,
    content: str(d.content),
    type: mapMessageType(d.type),
    createdAt: tsToIso(d.createdAt),
    pending,
    sender: {
      id: str(d.senderUid),
      username: str(d.senderUsername),
      displayName: str(d.senderDisplayName, str(d.senderUsername)),
      avatarColor: str(d.senderAvatarColor, "#999"),
      emojiStatus: strOrNull(d.senderEmojiStatus),
      nameColor: strOrNull(d.senderNameColor),
    },
    reactions: strListMap(d.reactions),
    editedAt: d.editedAt instanceof Timestamp ? d.editedAt.toDate().toISOString() : null,
    replyTo: mapReplyTo(d.replyTo),
    forwardedFrom: strOrNull(d.forwardedFrom),
    poll: mapPoll(d.poll),
    duration: typeof d.duration === "number" && Number.isFinite(d.duration) ? d.duration : null,
  };
}

/** Live view of the newest `count` messages (oldest first). Raise `count`
 * to reveal older history. */
export function subscribeMessages(chatId: string, cb: (messages: ChatMessage[]) => void, count = 60) {
  const qy = query(collection(db, "chats", chatId, "messages"), orderBy("createdAt", "desc"), limit(count));
  // includeMetadataChanges: fires again when a queued write is acknowledged,
  // so ⏳ turns into ✓. "estimate" gives a pending serverTimestamp a local
  // time instead of null, so the message keeps its place in the list.
  return onSnapshot(
    qy,
    { includeMetadataChanges: true },
    (snap) => {
      cb(
        snap.docs
          .map((d) => {
            // pending = this message itself is still unacknowledged (its
            // serverTimestamp is unresolved), not just e.g. a fresh reaction on it
            const pending = d.metadata.hasPendingWrites && d.data().createdAt == null;
            return mapMessage({ id: d.id, data: () => d.data({ serverTimestamps: "estimate" }) }, chatId, pending);
          })
          .reverse()
      );
    },
    // e.g. kicked out of the chat while it is open: show it empty, not "loading" forever
    () => cb([])
  );
}

export interface SendExtras {
  replyTo?: ChatMessage["replyTo"];
  forwardedFrom?: string | null;
  /** only for type "poll" - votes always start empty, even when forwarding */
  poll?: { question: string; options: string[] };
  /** only for type "voice" - recording length in whole seconds (0..60) */
  duration?: number;
}

export async function sendMessage(
  chatId: string,
  sender: User,
  content: string,
  type: MessageType = "text",
  extras: SendExtras = {}
) {
  const chatRef = doc(db, "chats", chatId);
  const msgRef = doc(collection(chatRef, "messages"));
  const createdAt = serverTimestamp();
  const batch = writeBatch(db);
  batch.set(msgRef, {
    senderUid: sender.id,
    senderUsername: sender.username,
    senderDisplayName: sender.displayName,
    senderAvatarColor: sender.avatarColor,
    // premium cosmetics travel with the message so group chats can show them
    ...(sender.isPremium && sender.emojiStatus ? { senderEmojiStatus: sender.emojiStatus } : {}),
    ...(sender.isPremium && sender.nameColor ? { senderNameColor: sender.nameColor } : {}),
    content,
    type,
    createdAt,
    ...(extras.replyTo ? { replyTo: extras.replyTo } : {}),
    ...(extras.forwardedFrom ? { forwardedFrom: extras.forwardedFrom } : {}),
    ...(extras.poll ? { poll: { question: extras.poll.question, options: extras.poll.options, votes: {} } } : {}),
    // firestore.rules require a numeric duration on every voice message
    ...(type === "voice" ? { duration: Math.max(0, Math.min(60, Math.round(extras.duration ?? 0))) } : {}),
  });
  batch.update(chatRef, {
    updatedAt: createdAt,
    lastMessage: { content: lastMessagePreview(type, content), senderUid: sender.id, createdAt },
    // sending counts as reading up to this message (keeps unread counts right)
    [`readBy.${sender.id}`]: createdAt,
  });
  await batch.commit();
}

/** Adds/removes the user's reaction on a message. `current` is the emoji this
 * user already has on it; when they are at their per-message limit the oldest
 * one is swapped out (Telegram behaviour with a single free reaction). */
export async function toggleReaction(
  chatId: string,
  messageId: string,
  uid: string,
  emoji: string,
  mine: string[],
  limitPerMessage: number
): Promise<void> {
  const ref = doc(db, "chats", chatId, "messages", messageId);
  if (mine.includes(emoji)) {
    await updateDoc(ref, new FieldPath("reactions", emoji), arrayRemove(uid));
    return;
  }
  const args: unknown[] = [new FieldPath("reactions", emoji), arrayUnion(uid)];
  if (mine.length >= limitPerMessage) {
    args.push(new FieldPath("reactions", mine[0]), arrayRemove(uid));
  }
  await (updateDoc as (r: unknown, ...a: unknown[]) => Promise<void>)(ref, ...args);
}

/** Casts (or changes/retracts) a vote on a poll message. Single-choice:
 * picking a new option moves the vote, picking the same one again retracts
 * it. `previousIndex` is which option this user currently has, if any. */
export async function votePoll(
  chatId: string,
  messageId: string,
  uid: string,
  optionIndex: number,
  previousIndex: number | null
): Promise<void> {
  const ref = doc(db, "chats", chatId, "messages", messageId);
  if (previousIndex === optionIndex) {
    await updateDoc(ref, new FieldPath("poll", "votes", String(optionIndex)), arrayRemove(uid));
    return;
  }
  const args: unknown[] = [new FieldPath("poll", "votes", String(optionIndex)), arrayUnion(uid)];
  if (previousIndex !== null) {
    args.push(new FieldPath("poll", "votes", String(previousIndex)), arrayRemove(uid));
  }
  await (updateDoc as (r: unknown, ...a: unknown[]) => Promise<void>)(ref, ...args);
}

/** Edits the text of one of your own messages. If it is the newest message
 * of the chat, the list preview is refreshed too. */
export async function editMessage(
  chatId: string,
  message: { id: string; createdAt: string; senderId: string },
  content: string,
  isLast: boolean
): Promise<void> {
  const chatRef = doc(db, "chats", chatId);
  const batch = writeBatch(db);
  batch.update(doc(chatRef, "messages", message.id), { content, editedAt: serverTimestamp() });
  if (isLast) {
    batch.update(chatRef, {
      lastMessage: { content, senderUid: message.senderId, createdAt: Timestamp.fromDate(new Date(message.createdAt)) },
    });
  }
  await batch.commit();
}

/** Deletes a message. Firestore rules allow this for the message's own
 * sender, the chat's admins, or the site admin deleting anywhere as moderation.
 * `newLast` is what the chat list preview should show afterwards when the
 * deleted message was the newest one (`null` = the chat is now empty); leave
 * it `undefined` when the preview does not change. */
export async function deleteMessage(
  chatId: string,
  messageId: string,
  newLast?: PreviewSource | null
): Promise<void> {
  await deleteDoc(doc(db, "chats", chatId, "messages", messageId));
  await repairPreview(chatId, newLast);
}

/** The message the chat-list preview should be rebuilt from after a delete.
 * `id` lets firestore.rules check a preview that names another author; when
 * it is missing the newest message is looked up instead. */
export interface PreviewSource {
  id?: string;
  type: MessageType;
  content: string;
  senderId: string;
  createdAt: string;
}

/** Firestore allows 500 writes per batch; stay well clear of it. */
export const DELETE_BATCH_SIZE = 450;

/** Deletes several messages at once (multi-select), in batches of at most
 * DELETE_BATCH_SIZE. Same permission as a single delete, checked per message
 * by firestore.rules - one forbidden message fails its whole batch. `newLast`
 * works like in deleteMessage(). */
export async function deleteMessages(chatId: string, messageIds: string[], newLast?: PreviewSource | null): Promise<void> {
  for (const ids of chunk(messageIds, DELETE_BATCH_SIZE)) {
    const batch = writeBatch(db);
    for (const id of ids) batch.delete(doc(db, "chats", chatId, "messages", id));
    await batch.commit();
  }
  await repairPreview(chatId, newLast);
}

/** The newest remaining message of a chat as a preview source (best effort). */
async function newestMessage(chatId: string): Promise<(PreviewSource & { id: string; ts: Timestamp }) | null> {
  const snap = await getDocs(query(collection(db, "chats", chatId, "messages"), orderBy("createdAt", "desc"), limit(1)));
  const d = snap.docs[0];
  if (!d) return null;
  const data = d.data();
  if (!(data.createdAt instanceof Timestamp)) return null;
  return { id: d.id, type: mapMessageType(data.type), content: str(data.content), senderId: str(data.senderUid), createdAt: data.createdAt.toDate().toISOString(), ts: data.createdAt };
}

async function repairPreview(chatId: string, newLast: PreviewSource | null | undefined): Promise<void> {
  if (newLast === undefined) return;
  // Best effort and separate from the delete: a moderator who is not a member
  // of the chat may delete but not touch the chat document.
  try {
    let lastMessage: Record<string, unknown> | null = null;
    if (newLast) {
      let src: PreviewSource = newLast;
      let createdAt = Timestamp.fromDate(new Date(newLast.createdAt));
      // a preview naming someone else must carry that message's id (rules)
      if (!newLast.id && newLast.senderId !== auth.currentUser?.uid) {
        const newest = await newestMessage(chatId).catch(() => null);
        if (newest) {
          src = newest;
          createdAt = newest.ts;
        }
      }
      lastMessage = {
        // the id is only needed (and only sent) for someone else's message
        ...(src.id && src.senderId !== auth.currentUser?.uid ? { id: src.id } : {}),
        content: lastMessagePreview(src.type, src.content),
        senderUid: src.senderId,
        createdAt,
      };
    }
    await updateDoc(doc(db, "chats", chatId), { lastMessage });
  } catch {
    /* best effort */
  }
}

/* ---------------- typing indicator ---------------- */

const TYPING_TTL_MS = 4000;

export async function setTyping(chatId: string, uid: string, username: string, isTyping: boolean) {
  const ref = doc(db, "chats", chatId, "typing", uid);
  if (isTyping) {
    await setDoc(ref, { username, updatedAt: serverTimestamp() });
  } else {
    await deleteDoc(ref).catch(() => {});
  }
}

export function subscribeTyping(chatId: string, myUid: string, cb: (usernames: string[]) => void) {
  let entries: { username: string; at: number }[] = [];
  let last: string | null = null;

  // Re-evaluated on a timer as well as on every snapshot: someone who stops
  // typing (or drops offline) produces no new snapshot, so without this the
  // "typing…" label would stay on forever.
  const emit = () => {
    const now = Date.now();
    const names = entries.filter((e) => now - e.at < TYPING_TTL_MS).map((e) => e.username);
    const key = names.join("\n");
    if (key === last) return;
    last = key;
    cb(names);
  };

  const timer = window.setInterval(emit, 1000);
  const unsub = onSnapshot(
    collection(db, "chats", chatId, "typing"),
    (snap) => {
      entries = snap.docs
        .filter((d) => d.id !== myUid)
        .map((d) => d.data())
        .filter((t) => t.updatedAt instanceof Timestamp && typeof t.username === "string")
        .map((t) => ({ username: t.username as string, at: (t.updatedAt as Timestamp).toDate().getTime() }));
      emit();
    },
    () => {
      entries = [];
      emit();
    }
  );
  return () => {
    window.clearInterval(timer);
    unsub();
  };
}

/* ---------------- wallet ---------------- */

function mapTx(snap: { id: string; data: () => Record<string, unknown> }): WalletTransaction {
  const d = snap.data();
  const amount = num(d.amount);
  const counterpartUsername = strOrNull(d.counterpartUsername);
  return {
    id: snap.id,
    amount,
    type: typeof d.type === "string" ? d.type : "unknown",
    note: strOrNull(d.note),
    createdAt: tsToIso(d.createdAt),
    direction: amount >= 0 ? "in" : "out",
    counterparty: { username: counterpartUsername ?? "100gram", displayName: counterpartUsername ?? "100 ГРАМ" },
  };
}

export function subscribeTransactions(uid: string, cb: (txs: WalletTransaction[]) => void) {
  const qy = query(collection(db, "users", uid, "transactions"), orderBy("createdAt", "desc"), limit(50));
  return onSnapshot(qy, (snap) => cb(snap.docs.map(mapTx)), () => cb([]));
}

export async function transferGrams(fromUid: string, fromUsername: string, toUsername: string, amount: number, note: string | null) {
  return onlineOnly(async () => {
    if (!Number.isInteger(amount) || amount < 1 || amount > 1_000_000) {
      throw new DataError("Вкажи цілу суму від 1 до 1 000 000 ГРАМ");
    }
    const toUsernameLower = normalizeUsername(toUsername);
    const unameSnap = await getDoc(doc(db, "usernames", toUsernameLower));
    if (!unameSnap.exists()) throw new DataError("Отримувача не знайдено");
    const toUid = (unameSnap.data() as { uid: string }).uid;
    if (toUid === fromUid) throw new DataError("Не можна переказати собі");

    await runTransaction(db, async (tx) => {
      const fromRef = doc(db, "users", fromUid);
      const toRef = doc(db, "users", toUid);
      const fromSnap = await tx.get(fromRef);
      const toSnap = await tx.get(toRef);
      if (!fromSnap.exists() || !toSnap.exists()) throw new DataError("Помилка гаманця");
      const fromData = fromSnap.data() as { grams: number };
      const toData = toSnap.data() as { grams: number; username: string };
      if (fromData.grams < amount) throw new DataError("Недостатньо ГРАМів");

      tx.update(fromRef, { grams: fromData.grams - amount });
      tx.update(toRef, { grams: toData.grams + amount });

      const fromTxRef = doc(collection(fromRef, "transactions"));
      const toTxRef = doc(collection(toRef, "transactions"));
      tx.set(fromTxRef, { amount: -amount, type: "transfer", note, counterpart: toUid, counterpartUsername: toData.username, createdAt: serverTimestamp() });
      tx.set(toTxRef, { amount, type: "transfer", note, counterpart: fromUid, counterpartUsername: fromUsername, createdAt: serverTimestamp() });
    });
  });
}

/** New `premiumUntil` / `premiumTier` after buying `plan`. Time stacks on top
 * of what is left; buying a higher tier upgrades immediately, buying a lower
 * tier over an active higher one is refused. */
function nextPremium(data: { premiumUntil?: Timestamp | null; premiumTier?: string }, plan: PremiumPlan) {
  const now = new Date();
  const active = !!data.premiumUntil && data.premiumUntil.toDate() > now;
  const current: PremiumTier | null = active ? parseTier(data.premiumTier) : null;
  if (current && TIER_RANK[current] > TIER_RANK[plan.tier]) {
    throw new DataError(`У тебе вже активний ${TIER_META[current].label} — нижчий рівень купити не можна`);
  }
  const base = active ? data.premiumUntil!.toDate() : now;
  return {
    premiumUntil: Timestamp.fromDate(new Date(base.getTime() + plan.days * 24 * 60 * 60 * 1000)),
    premiumTier: plan.tier,
  };
}

export async function buyPremium(uid: string, plan: PremiumPlan) {
  return onlineOnly(async () => {
    await runTransaction(db, async (tx) => {
      const ref = doc(db, "users", uid);
      const snap = await tx.get(ref);
      if (!snap.exists()) throw new DataError("Помилка гаманця");
      const data = snap.data() as { grams: number; premiumUntil: Timestamp | null; premiumTier?: string };
      if (data.grams < plan.price) throw new DataError("Недостатньо ГРАМів");

      tx.update(ref, { grams: data.grams - plan.price, isPremium: true, ...nextPremium(data, plan) });
      const txRef = doc(collection(ref, "transactions"));
      tx.set(txRef, { amount: -plan.price, type: "premium_purchase", note: `${TIER_META[plan.tier].label}: ${plan.label}`, counterpart: null, counterpartUsername: null, createdAt: serverTimestamp() });
    });
  });
}

/* ---------------- reports ---------------- */

/** `already`: this exact report exists. `unavailable`: rules denied it and we
 * can't tell why (reports are unreadable for users) - most likely the
 * updated firestore.rules are not published yet. */
export class ReportError extends DataError {
  constructor(public kind: "already" | "unavailable", message: string) {
    super(message);
  }
}

export function hasReported(reporterUid: string, targetUid: string, messageId?: string | null): boolean {
  return getReportedIds(reporterUid).includes(reportDocId(reporterUid, targetUid, messageId));
}

export interface ReportInput {
  reporterUid: string;
  targetUid: string;
  reason: ReportReason;
  comment?: string;
  chatId?: string;
  messageId?: string;
  /** snapshot of the reported message text at the moment of the report */
  messageText?: string;
}

export async function submitReport(input: ReportInput): Promise<void> {
  if (!isReportReason(input.reason)) throw new DataError("Обери причину скарги");
  const id = reportDocId(input.reporterUid, input.targetUid, input.messageId);
  if (hasReported(input.reporterUid, input.targetUid, input.messageId)) {
    throw new ReportError("already", "Ви вже скаржились");
  }
  const comment = input.comment?.trim();
  const messageText = input.messageText?.trim();
  try {
    await onlineOnly(() =>
      setDoc(doc(db, "reports", id), {
        reporterUid: input.reporterUid,
        targetUid: input.targetUid,
        ...(input.chatId ? { chatId: input.chatId } : {}),
        ...(input.messageId ? { messageId: input.messageId } : {}),
        ...(messageText ? { messageText: clipReportText(messageText) } : {}),
        reason: input.reason,
        ...(comment ? { comment: clipReportText(comment) } : {}),
        createdAt: serverTimestamp(),
        status: "open",
      })
    );
  } catch (err) {
    if ((err as { code?: string })?.code === "permission-denied") {
      throw new ReportError(
        "unavailable",
        "Функція скарг ще вмикається (або ви вже скаржились на це). Спробуйте пізніше."
      );
    }
    throw err;
  }
  rememberReported(input.reporterUid, id);
}

function mapReport(snap: { id: string; data: () => Record<string, unknown> }): Report {
  const d = snap.data();
  return {
    id: snap.id,
    reporterUid: str(d.reporterUid),
    targetUid: str(d.targetUid),
    chatId: strOrNull(d.chatId),
    messageId: strOrNull(d.messageId),
    messageText: strOrNull(d.messageText),
    reason: isReportReason(d.reason) ? d.reason : "other",
    comment: strOrNull(d.comment),
    createdAt: tsToIso(d.createdAt),
    status: d.status === "closed" ? "closed" : "open",
  };
}

/** Site admin only: open reports, newest first (sorted here, so no composite index is needed). */
export async function listOpenReports(): Promise<Report[]> {
  const snap = await getDocs(query(collection(db, "reports"), where("status", "==", "open")));
  return snap.docs.map(mapReport).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function closeReport(reportId: string): Promise<void> {
  await updateDoc(doc(db, "reports", reportId), { status: "closed" });
}
