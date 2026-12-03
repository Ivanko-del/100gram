import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const fs = vi.hoisted(() => ({
  getDoc: vi.fn(),
  setDoc: vi.fn(),
  updateDoc: vi.fn(),
  runTransaction: vi.fn(),
  writeBatch: vi.fn(),
  onSnapshot: vi.fn(),
  getDocs: vi.fn(),
  // a plain function: vi.resetAllMocks() must not wipe its return value
  deleteField: () => "DELETE_FIELD",
}));

vi.mock("firebase/auth", () => ({
  EmailAuthProvider: {},
  createUserWithEmailAndPassword: vi.fn(),
  deleteUser: vi.fn(),
  onAuthStateChanged: vi.fn(),
  reauthenticateWithCredential: vi.fn(),
  sendPasswordResetEmail: vi.fn(),
  signInWithEmailAndPassword: vi.fn(),
  signOut: vi.fn(),
  updatePassword: vi.fn(),
}));

vi.mock("firebase/firestore", () => ({
  FieldPath: class {},
  Timestamp: class {},
  arrayRemove: vi.fn(),
  arrayUnion: vi.fn(),
  collection: (...a: unknown[]) => ({ collection: a }),
  deleteDoc: vi.fn(),
  deleteField: fs.deleteField,
  doc: (...a: unknown[]) => ({ doc: a }),
  endAt: vi.fn(),
  getDoc: fs.getDoc,
  getCountFromServer: vi.fn(),
  getDocs: fs.getDocs,
  limit: vi.fn(),
  onSnapshot: fs.onSnapshot,
  orderBy: vi.fn(),
  query: vi.fn(),
  runTransaction: fs.runTransaction,
  serverTimestamp: () => "SERVER_TS",
  setDoc: fs.setDoc,
  startAt: vi.fn(),
  updateDoc: fs.updateDoc,
  where: vi.fn(),
  writeBatch: fs.writeBatch,
}));

vi.mock("../firebase", () => ({ auth: {}, db: {} }));

import {
  DELETE_BATCH_SIZE, DataError, ReportError, deleteMessages, markChatDelivered, sendMessage, submitReport, transferGrams, buyPremium,
  ensurePrivateProfileMigrated, setChatPinned, setChatPublic, subscribeChats, subscribeMessages, subscribeTransactions, touchLastSeen, updateProfile,
} from "./firestore-api";
import type { ChatMessage, ChatSummary, User, WalletTransaction } from "../types";
import { reportDocId } from "../utils/reports";
import { auth } from "../firebase";

function stubStorage() {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  });
  return store;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("navigator", { onLine: true });
  stubStorage();
});
afterEach(() => vi.unstubAllGlobals());

/** Runs the transaction callback against fake user docs. */
function fakeTransaction(users: Record<string, { grams: number; username?: string }>) {
  const tx = {
    get: vi.fn(async (ref: { doc: unknown[] }) => {
      const u = users[ref.doc[2] as string];
      return { exists: () => !!u, data: () => u };
    }),
    update: vi.fn(),
    set: vi.fn(),
  };
  fs.runTransaction.mockImplementation(async (_db: unknown, fn: (t: typeof tx) => Promise<void>) => fn(tx));
  return tx;
}

describe("transferGrams validation", () => {
  it.each([[1.5], [0], [-5], [1_000_001], [NaN]])("rejects amount %s", async (amount) => {
    await expect(transferGrams("me", "me", "bob", amount, null)).rejects.toThrow("Вкажи цілу суму від 1 до 1 000 000 ГРАМ");
    expect(fs.getDoc).not.toHaveBeenCalled();
  });

  it("accepts the boundary amounts 1 and 1_000_000", async () => {
    fs.getDoc.mockResolvedValue({ exists: () => true, data: () => ({ uid: "bob" }) });
    fakeTransaction({ me: { grams: 2_000_000 }, bob: { grams: 0, username: "bob" } });
    await expect(transferGrams("me", "me", "bob", 1, null)).resolves.toBeUndefined();
    await expect(transferGrams("me", "me", "bob", 1_000_000, null)).resolves.toBeUndefined();
  });

  it("fails when the recipient username does not exist", async () => {
    fs.getDoc.mockResolvedValue({ exists: () => false });
    await expect(transferGrams("me", "me", "@ghost", 10, null)).rejects.toThrow("Отримувача не знайдено");
    expect(fs.runTransaction).not.toHaveBeenCalled();
  });

  it("refuses a transfer to yourself", async () => {
    fs.getDoc.mockResolvedValue({ exists: () => true, data: () => ({ uid: "me" }) });
    await expect(transferGrams("me", "me", "me", 10, null)).rejects.toThrow("Не можна переказати собі");
    expect(fs.runTransaction).not.toHaveBeenCalled();
  });

  it("fails with insufficient funds and writes nothing", async () => {
    fs.getDoc.mockResolvedValue({ exists: () => true, data: () => ({ uid: "bob" }) });
    const tx = fakeTransaction({ me: { grams: 5 }, bob: { grams: 0, username: "bob" } });
    await expect(transferGrams("me", "me", "bob", 10, null)).rejects.toThrow("Недостатньо ГРАМів");
    expect(tx.update).not.toHaveBeenCalled();
  });

  it("moves grams between both wallets on success", async () => {
    fs.getDoc.mockResolvedValue({ exists: () => true, data: () => ({ uid: "bob" }) });
    const tx = fakeTransaction({ me: { grams: 100 }, bob: { grams: 7, username: "bob" } });
    await transferGrams("me", "me", "bob", 30, "дякую");
    expect(tx.update).toHaveBeenCalledWith(expect.anything(), { grams: 70 });
    expect(tx.update).toHaveBeenCalledWith(expect.anything(), { grams: 37 });
  });

  it("turns a network failure inside the transaction into the offline message", async () => {
    fs.getDoc.mockResolvedValue({ exists: () => true, data: () => ({ uid: "bob" }) });
    fs.runTransaction.mockRejectedValue(Object.assign(new Error("x"), { code: "unavailable" }));
    await expect(transferGrams("me", "me", "bob", 10, null)).rejects.toThrow("Потрібен інтернет");
  });
});

describe("offline guard", () => {
  beforeEach(() => vi.stubGlobal("navigator", { onLine: false }));

  it("transferGrams throws DataError before touching Firestore", async () => {
    const p = transferGrams("me", "me", "bob", 10, null);
    await expect(p).rejects.toBeInstanceOf(DataError);
    await expect(p).rejects.toThrow("Потрібен інтернет");
    expect(fs.getDoc).not.toHaveBeenCalled();
  });

  it("buyPremium throws 'Потрібен інтернет'", async () => {
    await expect(buyPremium("me", { id: "m", label: "Місяць", days: 30, price: 10 } as never)).rejects.toThrow("Потрібен інтернет");
    expect(fs.runTransaction).not.toHaveBeenCalled();
  });

});

describe("submitReport", () => {
  const base = { reporterUid: "a", targetUid: "b", reason: "spam" as const };

  it("rejects an unknown reason", async () => {
    await expect(submitReport({ ...base, reason: "nope" as never })).rejects.toThrow("Обери причину скарги");
    expect(fs.setDoc).not.toHaveBeenCalled();
  });

  it("throws ReportError 'already' when remembered in localStorage", async () => {
    const store = stubStorage();
    store.set("stogram_reported_a", JSON.stringify([reportDocId("a", "b", null)]));
    const err = await submitReport(base).catch((e) => e);
    expect(err).toBeInstanceOf(ReportError);
    expect(err.kind).toBe("already");
    expect(fs.setDoc).not.toHaveBeenCalled();
  });

  it("maps permission-denied to ReportError 'unavailable'", async () => {
    fs.setDoc.mockRejectedValue(Object.assign(new Error("denied"), { code: "permission-denied" }));
    const err = await submitReport(base).catch((e) => e);
    expect(err).toBeInstanceOf(ReportError);
    expect(err.kind).toBe("unavailable");
  });

  it("does not remember the report when it failed", async () => {
    const store = stubStorage();
    fs.setDoc.mockRejectedValue(Object.assign(new Error("denied"), { code: "permission-denied" }));
    await submitReport(base).catch(() => {});
    expect(store.size).toBe(0);
  });

  it("on success writes the report and remembers its id (second attempt is 'already')", async () => {
    fs.setDoc.mockResolvedValue(undefined);
    await submitReport({ ...base, messageId: "m1", comment: "  hi  " });
    expect(fs.setDoc).toHaveBeenCalledTimes(1);
    expect(fs.setDoc.mock.calls[0][1]).toMatchObject({ reporterUid: "a", targetUid: "b", comment: "hi", status: "open", messageId: "m1" });
    const err = await submitReport({ ...base, messageId: "m1" }).catch((e) => e);
    expect(err).toBeInstanceOf(ReportError);
    expect(err.kind).toBe("already");
  });
});

describe("markChatDelivered", () => {
  it("swallows a rules denial", async () => {
    fs.updateDoc.mockRejectedValue(Object.assign(new Error("denied"), { code: "permission-denied" }));
    await expect(markChatDelivered("c", "u")).resolves.toBeUndefined();
  });
  it("calls updateDoc once on success", async () => {
    fs.updateDoc.mockResolvedValue(undefined);
    await markChatDelivered("c", "u");
    expect(fs.updateDoc).toHaveBeenCalledTimes(1);
  });
});

/** A fake writeBatch that records what each batch did. */
function fakeBatches() {
  const batches: { set: unknown[][]; update: unknown[][]; delete: unknown[][]; committed: boolean }[] = [];
  fs.writeBatch.mockImplementation(() => {
    const b = { set: [] as unknown[][], update: [] as unknown[][], delete: [] as unknown[][], committed: false };
    batches.push(b);
    return {
      set: (...a: unknown[]) => void b.set.push(a),
      update: (...a: unknown[]) => void b.update.push(a),
      delete: (...a: unknown[]) => void b.delete.push(a),
      commit: async () => {
        b.committed = true;
      },
    };
  });
  return batches;
}

const sender = { id: "me", username: "me", displayName: "Me", avatarColor: "#fff", isPremium: false } as User;

describe("sendMessage: voice", () => {
  it("stores the duration (clamped to 0..60) and a voice preview, never the audio", async () => {
    const batches = fakeBatches();
    await sendMessage("c1", sender, "data:audio/webm;base64,AAAA", "voice", { duration: 75.4 });
    const [msgRef, msg] = batches[0].set[0] as [unknown, Record<string, unknown>];
    void msgRef;
    expect(msg).toMatchObject({ type: "voice", content: "data:audio/webm;base64,AAAA", duration: 60 });
    const chatPatch = batches[0].update[0][1] as { lastMessage: { content: string } };
    expect(chatPatch.lastMessage.content).toBe("🎤 Голосове повідомлення");
  });
  it("a voice message without a duration still gets a number (rules require one)", async () => {
    const batches = fakeBatches();
    await sendMessage("c1", sender, "data:audio/webm;base64,AAAA", "voice");
    expect((batches[0].set[0][1] as Record<string, unknown>).duration).toBe(0);
  });
  it("other types carry no duration", async () => {
    const batches = fakeBatches();
    await sendMessage("c1", sender, "hi", "text", { duration: 5 });
    expect("duration" in (batches[0].set[0][1] as Record<string, unknown>)).toBe(false);
  });
});

describe("deleteMessages", () => {
  it("deletes in batches of at most DELETE_BATCH_SIZE", async () => {
    const batches = fakeBatches();
    const ids = Array.from({ length: 1000 }, (_, i) => "m" + i);
    await deleteMessages("c1", ids);
    expect(DELETE_BATCH_SIZE).toBeLessThanOrEqual(500);
    expect(batches.map((b) => b.delete.length)).toEqual([450, 450, 100]);
    expect(batches.every((b) => b.committed)).toBe(true);
    expect(fs.updateDoc).not.toHaveBeenCalled();
  });
  it("clears the chat preview when told the chat is now empty", async () => {
    fakeBatches();
    fs.updateDoc.mockResolvedValue(undefined);
    await deleteMessages("c1", ["a", "b"], null);
    expect(fs.updateDoc).toHaveBeenCalledWith(expect.anything(), { lastMessage: null });
  });
});

/** Feeds one fake snapshot of `docs` to the listener a subscribe* call registered. */
function emitDocs(docs: { id: string; data: Record<string, unknown> }[]) {
  const onNext = fs.onSnapshot.mock.calls[0].find((a: unknown) => typeof a === "function") as (snap: unknown) => void;
  onNext({
    docs: docs.map((d) => ({ id: d.id, data: () => d.data, metadata: { hasPendingWrites: false } })),
  });
}

describe("#4 defensive mapping of untrusted documents", () => {
  it("a chat with junk fields maps to safe strings/arrays", () => {
    let out: ChatSummary[] = [];
    subscribeChats("me", (c) => (out = c));
    emitDocs([
      {
        id: "grp_1",
        data: {
          isGroup: true, name: {}, description: 5, avatarUrl: [], memberUids: ["me", 7, "x"], adminUids: "me", mutedUids: [null],
          memberProfiles: { me: { displayName: { a: 1 }, username: "me" }, x: 5 }, lastMessage: { content: 5, senderUid: {} },
          readBy: "x", inviteCode: 1, pinnedMessageId: {},
        },
      },
      { id: "dm_me_y", data: { memberUids: ["me", "y"], memberProfiles: { y: { displayName: ["evil"], avatarColor: 3 } }, lastMessage: "x" } },
    ]);
    const [dm, g] = out.sort((a, b) => a.id.localeCompare(b.id));
    expect(dm.name).toBe("y");
    expect(dm.avatarColor).toBe("#999");
    expect(dm.lastMessage).toBeNull();
    expect(g.name).toBe("Група");
    expect(g.description).toBeNull();
    expect(g.avatarUrl).toBeNull();
    expect(g.members.map((m) => m.id)).toEqual(["me", "x"]);
    expect(g.members[0].displayName).toBe("me");
    expect(g.members[1].displayName).toBe("x");
    expect(g.adminUids).toEqual([]);
    expect(g.mutedUids).toEqual([]);
    expect(g.lastMessage).toEqual({ content: "", senderId: "", createdAt: expect.any(String) });
    expect(g.readBy).toEqual({});
    expect(g.inviteCode).toBeNull();
    expect(g.pinnedMessageId).toBeNull();
  });

  it("a message with junk fields maps to safe values", () => {
    let out: ChatMessage[] = [];
    subscribeMessages("c", (m) => (out = m));
    emitDocs([
      {
        id: "m1",
        data: {
          content: 5, type: "html", senderUid: {}, senderDisplayName: null, senderUsername: "bob",
          reactions: { "👍": null, "❤️": ["u", 1] }, replyTo: { id: 1, name: {}, text: "t", type: "x" }, forwardedFrom: {},
          poll: { question: 5, options: ["a", 2], votes: { "0": 5, "1": ["u"] } }, duration: "9",
        },
      },
    ]);
    const m = out[0];
    expect(m.content).toBe("");
    expect(m.type).toBe("text");
    expect(m.sender).toMatchObject({ id: "", username: "bob", displayName: "bob", avatarColor: "#999" });
    expect(m.reactions).toEqual({ "❤️": ["u"] });
    expect(m.replyTo).toEqual({ id: "", name: "", text: "t", type: "text" });
    expect(m.forwardedFrom).toBeNull();
    expect(m.poll).toEqual({ question: "", options: ["a"], votes: { "1": ["u"] } });
    expect(m.duration).toBeNull();
  });

  it("a wallet entry with a non-string type reads as 'unknown'", () => {
    let out: WalletTransaction[] = [];
    subscribeTransactions("me", (t) => (out = t));
    emitDocs([{ id: "t1", data: { amount: "5", type: { x: 1 }, note: 3, counterpartUsername: 9 } }]);
    expect(out[0]).toMatchObject({ amount: 0, type: "unknown", note: null, counterparty: { username: "100gram" } });
  });
});

describe("#14 setChatPublic", () => {
  const chat = { id: "grp_1", inviteCode: "old" } as ChatSummary;
  it("going public drops the invite code", async () => {
    fs.updateDoc.mockResolvedValue(undefined);
    await setChatPublic(chat, true);
    expect(fs.updateDoc).toHaveBeenCalledWith(expect.anything(), { isPublic: true, inviteCode: null });
  });
  it("going private always issues a fresh code", async () => {
    fs.updateDoc.mockResolvedValue(undefined);
    vi.stubGlobal("crypto", { randomUUID: () => "11111111-2222-3333-4444-555555555555" });
    await setChatPublic(chat, false);
    expect(fs.updateDoc).toHaveBeenCalledWith(expect.anything(), { isPublic: false, inviteCode: "11111111222233334444555555555555" });
  });
});

describe("#3 last seen / profile privacy", () => {
  it("touchLastSeen does nothing while last-seen is hidden", async () => {
    await touchLastSeen("me", true);
    expect(fs.updateDoc).not.toHaveBeenCalled();
    fs.updateDoc.mockResolvedValue(undefined);
    await touchLastSeen("me");
    expect(fs.updateDoc).toHaveBeenCalledTimes(1);
  });
  it("hiding last-seen deletes the public timestamp in the same write", async () => {
    const batches = fakeBatches();
    await updateProfile("me", { hideLastSeen: true });
    expect(batches[0].update[0][1]).toEqual({ hideLastSeen: true, lastSeenAt: "DELETE_FIELD" });
  });
  it("hiding the birth date keeps it only in the private profile", async () => {
    const batches = fakeBatches();
    fs.getDoc.mockImplementation(async (ref: { doc: unknown[] }) => ({
      exists: () => true,
      data: () => (ref.doc.length > 3 ? { birthDate: "2000-01-31" } : { displayName: "Me" }),
    }));
    await updateProfile("me", { hideBirthDate: true });
    expect(batches[0].update[0][1]).toEqual({ hideBirthDate: true, birthDate: "DELETE_FIELD" });
    expect(batches[0].set[0][1]).toEqual({ birthDate: "2000-01-31" });
  });
  it("a new birth date is mirrored publicly only while shown", async () => {
    const batches = fakeBatches();
    fs.getDoc.mockResolvedValue({ exists: () => true, data: () => ({ hideBirthDate: false }) });
    await updateProfile("me", { displayName: "Me", birthDate: "1999-12-31" });
    expect(batches[0].update[0][1]).toEqual({ displayName: "Me", birthDate: "1999-12-31" });
    expect(batches[0].set[0][1]).toEqual({ birthDate: "1999-12-31" });
  });
});

describe("#3 migration of legacy private fields", () => {
  afterEach(() => {
    (auth as { currentUser?: unknown }).currentUser = undefined;
  });
  it("copies legacy fields into the private doc and deletes them publicly, once per session", async () => {
    (auth as { currentUser?: unknown }).currentUser = { uid: "mig1" };
    const batches = fakeBatches();
    fs.getDoc.mockImplementation(async (ref: { doc: unknown[] }) =>
      ref.doc.length > 3
        ? { exists: () => false, data: () => undefined }
        : { exists: () => true, data: () => ({ displayName: "Me", phone: "380111", pinnedChats: ["c"], hideLastSeen: true, lastSeenAt: 1 }) }
    );
    await ensurePrivateProfileMigrated("mig1");
    expect(batches).toHaveLength(1);
    expect(batches[0].set[0][1]).toEqual({ phone: "380111", pinnedChats: ["c"] });
    expect(batches[0].set[0][2]).toEqual({ merge: true });
    expect(batches[0].update[0][1]).toEqual({ phone: "DELETE_FIELD", pinnedChats: "DELETE_FIELD", lastSeenAt: "DELETE_FIELD" });
    expect(batches[0].committed).toBe(true);
    await ensurePrivateProfileMigrated("mig1");
    expect(fs.getDoc).toHaveBeenCalledTimes(2);
  });
  it("never touches another user's documents", async () => {
    (auth as { currentUser?: unknown }).currentUser = { uid: "me2" };
    await ensurePrivateProfileMigrated("someone-else");
    expect(fs.getDoc).not.toHaveBeenCalled();
  });
  it("chat-list prefs go to the private profile, not the public doc", async () => {
    fs.setDoc.mockResolvedValue(undefined);
    await setChatPinned("me", "c1", true);
    expect(fs.updateDoc).not.toHaveBeenCalled();
    const [ref, , opts] = fs.setDoc.mock.calls[0];
    expect((ref as { doc: unknown[] }).doc.slice(1)).toEqual(["users", "me", "private", "profile"]);
    expect(opts).toEqual({ merge: true });
  });
});
