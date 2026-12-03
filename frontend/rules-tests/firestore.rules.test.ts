// Firestore rules tests. NOT part of `npm run test` (needs the Firestore
// emulator + Java); run with `npm run test:rules`, see HANDOFF.md.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import {
  arrayRemove, arrayUnion, collection, deleteDoc, deleteField, doc, getDoc, getDocs, limit, orderBy, query,
  serverTimestamp, setDoc, updateDoc, writeBatch, Timestamp, FieldPath,
} from "firebase/firestore";

let env: RulesTestEnvironment;

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: "rules-test",
    firestore: { rules: readFileSync(resolve(__dirname, "../../firestore.rules"), "utf8") },
  });
});
afterAll(async () => env?.cleanup());

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    for (const [uid, name, extra] of [
      ["alice", "Alice", { grams: 100 }],
      ["bob", "Bob", { grams: 100 }],
      ["carol", "Carol", { grams: 100 }],
      ["admin", "theivankoo", { grams: 0 }],
      ["mod", "Mod", { grams: 0, siteRole: "moderator" }],
      ["mod2", "Mod2", { grams: 0, siteRole: "moderator" }],
    ] as const) {
      await setDoc(doc(db, `users/${uid}`), { uid, ...profileOf(uid, name), usernameLower: name.toLowerCase(), ...extra });
    }
    await setDoc(doc(db, "chats/dm"), { memberUids: ["alice", "bob"], adminUids: [], isGroup: false, readBy: {} });
  });
});

const as = (uid: string) => env.authenticatedContext(uid).firestore();

/** Public profile fields of the fixture users (what sendMessage copies). */
function profileOf(uid: string, name = uid[0].toUpperCase() + uid.slice(1)) {
  return { username: name, displayName: name, avatarColor: "#fff" };
}
/** A message exactly as sendMessage() writes it. */
function msgOf(uid: string, over: Record<string, unknown> = {}) {
  const p = profileOf(uid);
  return {
    senderUid: uid, senderUsername: p.username, senderDisplayName: p.displayName, senderAvatarColor: p.avatarColor,
    content: "hi", type: "text", createdAt: serverTimestamp(), ...over,
  };
}
/** memberProfiles entry as toMemberProfile() writes it. */
function memberProfile(uid: string) {
  return { ...profileOf(uid), avatarUrl: null };
}

describe("chats.deliveredTo", () => {
  it("member can write own deliveredTo", async () => {
    await assertSucceeds(updateDoc(doc(as("bob"), "chats/dm"), new FieldPath("deliveredTo", "bob"), serverTimestamp()));
  });
  it("member cannot write someone else's deliveredTo", async () => {
    await assertFails(updateDoc(doc(as("bob"), "chats/dm"), new FieldPath("deliveredTo", "alice"), serverTimestamp()));
  });
  it("non-member cannot write deliveredTo", async () => {
    await assertFails(updateDoc(doc(as("eve"), "chats/dm"), new FieldPath("deliveredTo", "eve"), serverTimestamp()));
  });
  it("deliveredTo cannot ride along with other keys", async () => {
    await assertFails(updateDoc(doc(as("bob"), "chats/dm"), { name: "x", deliveredTo: { bob: serverTimestamp() } }));
  });
  it("readBy still works", async () => {
    await assertSucceeds(updateDoc(doc(as("bob"), "chats/dm"), new FieldPath("readBy", "bob"), serverTimestamp()));
    await assertFails(updateDoc(doc(as("bob"), "chats/dm"), new FieldPath("readBy", "alice"), serverTimestamp()));
  });
});

describe("reports", () => {
  const base = () => ({
    reporterUid: "alice",
    targetUid: "bob",
    reason: "spam",
    createdAt: serverTimestamp(),
    status: "open",
  });

  it("signed-in user can report someone", async () => {
    await assertSucceeds(setDoc(doc(as("alice"), "reports/alice_bob_user"), base()));
  });
  it("with message context and comment", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "chats/dm/messages/m1"), { senderUid: "bob", content: "rude", type: "text", createdAt: Timestamp.now() });
    });
    await assertSucceeds(
      setDoc(doc(as("alice"), "reports/alice_bob_m1"), { ...base(), chatId: "dm", messageId: "m1", messageText: "hi", comment: "rude" })
    );
  });
  it("anonymous cannot report", async () => {
    await assertFails(setDoc(doc(env.unauthenticatedContext().firestore(), "reports/alice_bob_user"), base()));
  });
  it("cannot report as someone else", async () => {
    await assertFails(setDoc(doc(as("bob"), "reports/alice_bob_user"), base()));
  });
  it("cannot report yourself", async () => {
    await assertFails(setDoc(doc(as("alice"), "reports/alice_alice_user"), { ...base(), targetUid: "alice" }));
  });
  it("rejects unknown reason, extra keys, wrong status, long text, client createdAt", async () => {
    const db = as("alice");
    await assertFails(setDoc(doc(db, "reports/alice_bob_user"), { ...base(), reason: "boring" }));
    await assertFails(setDoc(doc(db, "reports/alice_bob_user"), { ...base(), extra: 1 }));
    await assertFails(setDoc(doc(db, "reports/alice_bob_user"), { ...base(), status: "closed" }));
    await assertFails(setDoc(doc(db, "reports/alice_bob_m1"), { ...base(), messageId: "m1", messageText: "x".repeat(501) }));
    await assertFails(setDoc(doc(db, "reports/alice_bob_user"), { ...base(), comment: "x".repeat(501) }));
    await assertFails(setDoc(doc(db, "reports/alice_bob_user"), { ...base(), createdAt: new Date() }));
  });
  it("enforces the deterministic document id", async () => {
    const db = as("alice");
    await assertFails(setDoc(doc(db, "reports/random1"), base()));
    await assertFails(setDoc(doc(db, "reports/alice_bob_user"), { ...base(), messageId: "m1" }));
  });
  it("a repeat report (update) is denied to the reporter", async () => {
    const db = as("alice");
    await assertSucceeds(setDoc(doc(db, "reports/alice_bob_user"), base()));
    await assertFails(setDoc(doc(db, "reports/alice_bob_user"), base()));
  });
  it("reporter cannot read, update or delete", async () => {
    const db = as("alice");
    await assertSucceeds(setDoc(doc(db, "reports/alice_bob_user"), base()));
    await assertFails(getDoc(doc(db, "reports/alice_bob_user")));
    await assertFails(updateDoc(doc(db, "reports/alice_bob_user"), { status: "closed" }));
  });
  it("site admin can read and close", async () => {
    await assertSucceeds(setDoc(doc(as("alice"), "reports/alice_bob_user"), base()));
    const admin = as("admin");
    await assertSucceeds(getDoc(doc(admin, "reports/alice_bob_user")));
    await assertSucceeds(updateDoc(doc(admin, "reports/alice_bob_user"), { status: "closed" }));
  });
  it("other users cannot read reports", async () => {
    await assertSucceeds(setDoc(doc(as("alice"), "reports/alice_bob_user"), base()));
    await assertFails(getDoc(doc(as("bob"), "reports/alice_bob_user")));
  });
});

describe("chats/messages create", () => {
  const msg = (over: Record<string, unknown> = {}) => msgOf("alice", over);
  const put = (data: Record<string, unknown>, uid = "alice") => setDoc(doc(as(uid), "chats/dm/messages/m1"), data);

  it("accepts text, reply, forward, poll and image", async () => {
    await assertSucceeds(put(msg()));
    await assertSucceeds(setDoc(doc(as("alice"), "chats/dm/messages/m2"), msg({ replyTo: { id: "m1", name: "A", text: "hi", type: "text" }, forwardedFrom: "bob" })));
    await assertSucceeds(setDoc(doc(as("alice"), "chats/dm/messages/m3"), msg({ type: "poll", content: "Q?", poll: { question: "Q?", options: ["a", "b"], votes: {} } })));
    await assertSucceeds(setDoc(doc(as("alice"), "chats/dm/messages/m4"), msg({ type: "image", content: "data:image/jpeg;base64," + "A".repeat(700_000) })));
  });
  it("text up to 4000 chars ok, 4001 rejected", async () => {
    await assertSucceeds(put(msg({ content: "x".repeat(4000) })));
    await assertFails(setDoc(doc(as("alice"), "chats/dm/messages/m2"), msg({ content: "x".repeat(4001) })));
    await assertFails(setDoc(doc(as("alice"), "chats/dm/messages/m3"), msg({ type: "poll", content: "x".repeat(4001) })));
  });
  it("rejects oversized image, bad type, non-string content", async () => {
    await assertFails(put(msg({ type: "image", content: "A".repeat(900_001) })));
    await assertFails(put(msg({ type: "video" })));
    await assertFails(put(msg({ content: 5 })));
    const { content: _c, ...noContent } = msg();
    void _c;
    await assertFails(put(noContent));
  });
  it("createdAt must be the server time", async () => {
    await assertFails(put(msg({ createdAt: new Date() })));
    await assertFails(put(msg({ createdAt: Timestamp.fromDate(new Date("2000-01-01")) })));
  });
  it("still requires own senderUid and membership", async () => {
    await assertFails(put(msg({ senderUid: "bob" })));
    await assertFails(put(msg({ senderUid: "eve" }), "eve"));
  });

  const voice = (over: Record<string, unknown> = {}) =>
    msg({ type: "voice", content: "data:audio/webm;codecs=opus;base64,GkXfo0AgQoaBAUL3gQFC8oEEQvOBCEKC", duration: 7, ...over });
  it("accepts a voice message (webm/opus, mp4, ogg) with a duration of 0..61 s", async () => {
    await assertSucceeds(put(voice()));
    await assertSucceeds(setDoc(doc(as("alice"), "chats/dm/messages/m2"), voice({ content: "data:audio/mp4;base64,AAAAHGZ0eXBNNEEg", duration: 60 })));
    await assertSucceeds(setDoc(doc(as("alice"), "chats/dm/messages/m3"), voice({ content: "data:audio/ogg;codecs=opus;base64,T2dnUw==", duration: 0 })));
    await assertSucceeds(setDoc(doc(as("alice"), "chats/dm/messages/m4"), voice({ duration: 61, replyTo: { id: "m1", name: "A", text: "", type: "voice" } })));
    await assertSucceeds(setDoc(doc(as("alice"), "chats/dm/messages/m5"), voice({ content: "data:audio/webm;base64," + "A".repeat(600_000), duration: 59.5 })));
  });
  it("rejects a voice message that is not inline base64 audio", async () => {
    await assertFails(put(voice({ content: "data:image/jpeg;base64,AAAA" })));
    await assertFails(put(voice({ content: "https://example.com/a.webm" })));
    await assertFails(put(voice({ content: "data:audio/webm,rawbytes" })));
    await assertFails(put(voice({ content: "data:audio/webm;base64,AAAA<script>" })));
    await assertFails(put(voice({ content: "data:audio/webm;base64," + "A".repeat(700_001) })));
  });
  it("rejects a voice message without a sane duration", async () => {
    const { duration: _d, ...noDuration } = voice();
    void _d;
    await assertFails(put(noDuration));
    await assertFails(put(voice({ duration: "7" })));
    await assertFails(put(voice({ duration: -1 })));
    await assertFails(put(voice({ duration: 62 })));
  });
  it("muted members cannot send voice either", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(doc(ctx.firestore(), "chats/dm"), { mutedUids: ["alice"] });
    });
    await assertFails(put(voice()));
  });
});

describe("multi-select: batched message delete", () => {
  beforeEach(async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, "chats/grp"), { memberUids: ["alice", "bob"], adminUids: ["alice"], isGroup: true, readBy: {} });
      const old = Timestamp.fromDate(new Date("2024-01-01"));
      for (const [chat, id, sender] of [
        ["dm", "a1", "alice"], ["dm", "a2", "alice"], ["dm", "b1", "bob"],
        ["grp", "a1", "alice"], ["grp", "b1", "bob"], ["grp", "b2", "bob"],
      ]) {
        await setDoc(doc(db, `chats/${chat}/messages/${id}`), { senderUid: sender, content: "x", type: "text", createdAt: old });
      }
    });
  });
  const del = (uid: string, chat: string, ids: string[]) => {
    const db = as(uid);
    const b = writeBatch(db);
    for (const id of ids) b.delete(doc(db, `chats/${chat}/messages/${id}`));
    return b.commit();
  };

  it("own messages go in one batch", async () => {
    await assertSucceeds(del("alice", "dm", ["a1", "a2"]));
  });
  it("one foreign message fails the whole batch (nothing is deleted)", async () => {
    await assertFails(del("alice", "dm", ["a1", "b1"]));
    await env.withSecurityRulesDisabled(async (ctx) => {
      const snap = await getDoc(doc(ctx.firestore(), "chats/dm/messages/a1"));
      if (!snap.exists()) throw new Error("a1 was deleted by a failed batch");
    });
  });
  it("a group admin may batch-delete members' messages; a plain member may not", async () => {
    await assertFails(del("bob", "grp", ["a1", "b1"]));
    await assertSucceeds(del("alice", "grp", ["a1", "b1", "b2"]));
  });
  it("a moderator may batch-delete anywhere", async () => {
    await assertSucceeds(del("mod", "dm", ["a1", "b1"]));
  });
});

describe("chats update: sendMessage batch, lastMessage, updatedAt", () => {
  const send = (uid: string, over: { lastMessage?: Record<string, unknown> | null; updatedAt?: unknown } = {}) => {
    const db = as(uid);
    const t = serverTimestamp();
    const b = writeBatch(db);
    b.set(doc(db, "chats/dm/messages/m1"), msgOf(uid, { createdAt: t }));
    b.update(doc(db, "chats/dm"), {
      updatedAt: "updatedAt" in over ? over.updatedAt : t,
      lastMessage: "lastMessage" in over ? over.lastMessage : { content: "hi", senderUid: uid, createdAt: t },
      [`readBy.${uid}`]: t,
    });
    return b.commit();
  };

  it("legit sendMessage batch passes", async () => {
    await assertSucceeds(send("alice"));
  });
  it("lastMessage cannot impersonate another sender", async () => {
    await assertFails(send("alice", { lastMessage: { content: "hi", senderUid: "bob", createdAt: serverTimestamp() } }));
  });
  it("lastMessage.createdAt / updatedAt must be server time", async () => {
    await assertFails(send("alice", { lastMessage: { content: "hi", senderUid: "alice", createdAt: new Date() } }));
    await assertFails(send("alice", { updatedAt: new Date("2099-01-01") }));
  });
  it("lastMessage rejects extra keys and huge content", async () => {
    await assertFails(send("alice", { lastMessage: { content: "hi", senderUid: "alice", createdAt: serverTimestamp(), x: 1 } }));
    await assertFails(send("alice", { lastMessage: { content: "x".repeat(5000), senderUid: "alice", createdAt: serverTimestamp() } }));
  });
  it("editMessage / deleteMessage preview repair (lastMessage alone, old time) passes", async () => {
    const old = Timestamp.fromDate(new Date("2024-01-01"));
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "chats/dm/messages/b1"), { senderUid: "bob", content: "prev", type: "text", createdAt: old });
    });
    const db = as("alice");
    await assertSucceeds(updateDoc(doc(db, "chats/dm"), { lastMessage: { id: "a1", content: "edited", senderUid: "alice", createdAt: old } }));
    await assertSucceeds(updateDoc(doc(db, "chats/dm"), { lastMessage: { content: "edited", senderUid: "alice", createdAt: old } }));
    // someone else's message: must reference it (deleteMessage -> repairPreview)
    await assertSucceeds(updateDoc(doc(db, "chats/dm"), { lastMessage: { id: "b1", content: "prev", senderUid: "bob", createdAt: old } }));
    await assertSucceeds(updateDoc(doc(db, "chats/dm"), { lastMessage: null }));
  });
  it("#11 preview cannot attribute made-up text to another member", async () => {
    const old = Timestamp.fromDate(new Date("2024-01-01"));
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "chats/dm/messages/a1"), { senderUid: "alice", content: "x", type: "text", createdAt: old });
      await setDoc(doc(ctx.firestore(), "chats/dm/messages/b1"), { senderUid: "bob", content: "x", type: "text", createdAt: old });
    });
    const db = as("alice");
    // no id / missing message / wrong author / wrong time
    await assertFails(updateDoc(doc(db, "chats/dm"), { lastMessage: { content: "I owe you", senderUid: "bob", createdAt: old } }));
    await assertFails(updateDoc(doc(db, "chats/dm"), { lastMessage: { id: "nope", content: "I owe you", senderUid: "bob", createdAt: old } }));
    await assertFails(updateDoc(doc(db, "chats/dm"), { lastMessage: { id: "a1", content: "I owe you", senderUid: "bob", createdAt: old } }));
    await assertFails(updateDoc(doc(db, "chats/dm"), { lastMessage: { id: "b1", content: "x", senderUid: "bob", createdAt: Timestamp.fromDate(new Date("2023-01-01")) } }));
  });
  it("#11 channel subscribers cannot touch the preview or bump updatedAt", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "chats/ch"), { memberUids: ["alice", "bob"], adminUids: ["alice"], isGroup: true, isChannel: true, readBy: {} });
    });
    await assertFails(updateDoc(doc(as("bob"), "chats/ch"), { lastMessage: null }));
    await assertFails(updateDoc(doc(as("bob"), "chats/ch"), { updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(doc(as("bob"), "chats/ch"), new FieldPath("readBy", "bob"), serverTimestamp()));
    await assertSucceeds(updateDoc(doc(as("alice"), "chats/ch"), { updatedAt: serverTimestamp() }));
  });
  it("lastMessage repair cannot be in the future", async () => {
    await assertFails(updateDoc(doc(as("alice"), "chats/dm"), { lastMessage: { content: "x", senderUid: "bob", createdAt: Timestamp.fromDate(new Date("2099-01-01")) } }));
  });
  it("non-member cannot touch lastMessage", async () => {
    await assertFails(updateDoc(doc(as("eve"), "chats/dm"), { lastMessage: null }));
  });
  it("updatedAt alone must be server time", async () => {
    await assertSucceeds(updateDoc(doc(as("alice"), "chats/dm"), { updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(doc(as("alice"), "chats/dm"), { updatedAt: new Date() }));
  });
});

describe("readBy / deliveredTo must be server time", () => {
  it("own entry with a client date is rejected", async () => {
    await assertFails(updateDoc(doc(as("bob"), "chats/dm"), new FieldPath("readBy", "bob"), new Date()));
    await assertFails(updateDoc(doc(as("bob"), "chats/dm"), new FieldPath("deliveredTo", "bob"), Timestamp.fromDate(new Date("2099-01-01"))));
  });
  it("own entry with serverTimestamp is accepted", async () => {
    await assertSucceeds(updateDoc(doc(as("bob"), "chats/dm"), new FieldPath("readBy", "bob"), serverTimestamp()));
    await assertSucceeds(updateDoc(doc(as("bob"), "chats/dm"), new FieldPath("deliveredTo", "bob"), serverTimestamp()));
  });
});

/** transferGrams() as one batch: both balances, both history entries. */
function transfer(from: string, to: string, amount: number, over: { fromGrams?: number; toGrams?: number; toTx?: Record<string, unknown> | null } = {}) {
  const db = as(from);
  const b = writeBatch(db);
  b.update(doc(db, `users/${from}`), { grams: over.fromGrams ?? 100 - amount });
  b.update(doc(db, `users/${to}`), { grams: over.toGrams ?? 100 + amount });
  b.set(doc(collection(db, `users/${from}/transactions`)), { amount: -amount, type: "transfer", note: null, counterpart: to, counterpartUsername: profileOf(to).username, createdAt: serverTimestamp() });
  if (over.toTx !== null) {
    b.set(doc(collection(db, `users/${to}/transactions`)), { amount, type: "transfer", note: null, counterpart: from, counterpartUsername: profileOf(from).username, createdAt: serverTimestamp(), ...over.toTx });
  }
  return b.commit();
}

describe("users.grams raise by a non-owner", () => {
  it("a full transfer (sender pays the same amount in the same batch) passes", async () => {
    await assertSucceeds(transfer("alice", "bob", 30));
    await assertSucceeds(transfer("alice", "bob", 70, { fromGrams: 0, toGrams: 200 }));
  });
  it("#10 raising someone's balance without paying for it is rejected", async () => {
    await assertFails(updateDoc(doc(as("alice"), "users/bob"), { grams: 100 + 1_000_000 }));
    await assertFails(transfer("alice", "bob", 30, { fromGrams: 100 }));
    await assertFails(transfer("alice", "bob", 30, { fromGrams: 90 }));
  });
  it("more than 1 000 000 at once is rejected", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(doc(ctx.firestore(), "users/alice"), { grams: 5_000_000 });
    });
    await assertFails(transfer("alice", "bob", 1_000_001, { fromGrams: 5_000_000 - 1_000_001 }));
    await assertSucceeds(transfer("alice", "bob", 1_000_000, { fromGrams: 4_000_000 }));
  });
  it("lowering or other fields are rejected", async () => {
    await assertFails(updateDoc(doc(as("alice"), "users/bob"), { grams: 1 }));
    await assertFails(updateDoc(doc(as("alice"), "users/bob"), { grams: 101, isPremium: true }));
  });
  it("owner is unaffected by the cap", async () => {
    await assertSucceeds(updateDoc(doc(as("alice"), "users/alice"), { grams: 5_000_000 }));
  });
});

describe("users/{uid}/transactions create", () => {
  const incoming = (over: Record<string, unknown> = {}) => ({
    amount: 50, type: "transfer", note: null, counterpart: "alice", counterpartUsername: "Alice", createdAt: serverTimestamp(), ...over,
  });
  const putTx = (data: Record<string, unknown>, by = "alice") => setDoc(doc(as(by), "users/bob/transactions/t1"), data);

  it("counterpart can write a normal incoming transfer (inside the transfer)", async () => {
    await assertSucceeds(transfer("alice", "bob", 50));
    await assertSucceeds(transfer("alice", "bob", 20, { fromGrams: 30, toGrams: 170, toTx: { note: "pizza" } }));
  });
  it("#10 a fake incoming transfer without a matching balance raise is rejected", async () => {
    await assertFails(putTx(incoming()));
    await assertFails(transfer("alice", "bob", 50, { toTx: { counterpartUsername: "theivankoo" } }));
    await assertFails(transfer("alice", "bob", 50, { toTx: { amount: 500 } }));
    await assertFails(transfer("alice", "bob", 50, { toTx: { counterpartUsername: null } }));
  });
  it("counterpart cannot write other types, bad amounts, extra keys, client time", async () => {
    await assertFails(transfer("alice", "bob", 50, { toTx: { type: "fake_topup" } }));
    await assertFails(transfer("alice", "bob", 50, { toTx: { type: "premium_purchase" } }));
    await assertFails(transfer("alice", "bob", 50, { toTx: { amount: -5 } }));
    await assertFails(transfer("alice", "bob", 50, { toTx: { amount: 0 } }));
    await assertFails(transfer("alice", "bob", 50, { toTx: { amount: 1_000_001 } }));
    await assertFails(transfer("alice", "bob", 50, { toTx: { amount: "50" } }));
    await assertFails(transfer("alice", "bob", 50, { toTx: { extra: 1 } }));
    await assertFails(transfer("alice", "bob", 50, { toTx: { createdAt: new Date() } }));
    await assertFails(transfer("alice", "bob", 50, { toTx: { note: "x".repeat(501) } }));
  });
  it("cannot claim a different counterpart; owner stays flexible", async () => {
    await assertFails(transfer("alice", "bob", 50, { toTx: { counterpart: "carol" } }));
    await assertSucceeds(setDoc(doc(as("bob"), "users/bob/transactions/t3"), { amount: -10, type: "premium_purchase", note: "n", counterpart: null, counterpartUsername: null, createdAt: serverTimestamp() }));
    await assertSucceeds(setDoc(doc(as("bob"), "users/bob/transactions/t4"), { amount: -50, type: "transfer", note: null, counterpart: "alice", counterpartUsername: "Alice", createdAt: serverTimestamp() }));
  });
  it("transactions are immutable", async () => {
    await assertSucceeds(setDoc(doc(as("bob"), "users/bob/transactions/t1"), incoming({ counterpart: null, type: "welcome_bonus" })));
    await assertFails(updateDoc(doc(as("bob"), "users/bob/transactions/t1"), { amount: 9 }));
  });
});

describe("moderator role and admin-managed subscriptions", () => {
  it("a user cannot grant themselves the moderator role", async () => {
    await assertFails(updateDoc(doc(as("alice"), "users/alice"), { siteRole: "moderator" }));
  });
  it("a moderator cannot hand the role to someone else or to themselves", async () => {
    await assertFails(updateDoc(doc(as("mod"), "users/alice"), { siteRole: "moderator" }));
    await assertFails(updateDoc(doc(as("mod"), "users/mod"), { siteRole: null }));
  });
  it("the owner can still edit their profile while keeping the role", async () => {
    await assertSucceeds(updateDoc(doc(as("mod"), "users/mod"), { bio: "hi" }));
    await assertSucceeds(updateDoc(doc(as("alice"), "users/alice"), { bio: "hi" }));
  });
  it("the admin appoints and dismisses moderators", async () => {
    await assertSucceeds(updateDoc(doc(as("admin"), "users/alice"), { siteRole: "moderator" }));
    await assertSucceeds(updateDoc(doc(as("admin"), "users/mod"), { siteRole: null }));
  });
  it("the admin grants and revokes a subscription, but cannot touch other fields", async () => {
    const until = Timestamp.fromDate(new Date(Date.now() + 86400000));
    await assertSucceeds(updateDoc(doc(as("admin"), "users/alice"), { isPremium: true, premiumTier: "max", premiumUntil: until }));
    await assertSucceeds(updateDoc(doc(as("admin"), "users/alice"), { isPremium: false, premiumTier: null, premiumUntil: null }));
    await assertFails(updateDoc(doc(as("admin"), "users/alice"), { isPremium: true, bio: "x" }));
  });
  it("a moderator can mute a regular user but not the admin or another moderator", async () => {
    await assertSucceeds(updateDoc(doc(as("mod"), "users/alice"), { mutedGlobally: true }));
    await assertFails(updateDoc(doc(as("mod"), "users/admin"), { mutedGlobally: true }));
    await assertFails(updateDoc(doc(as("mod"), "users/mod2"), { mutedGlobally: true }));
  });
  it("a moderator cannot grant subscriptions or badges", async () => {
    await assertFails(updateDoc(doc(as("mod"), "users/alice"), { isPremium: true, premiumTier: "max" }));
    await assertFails(updateDoc(doc(as("mod"), "users/alice"), { badge: { text: "x", color: "#fff" } }));
  });
  it("a regular user cannot mute others", async () => {
    await assertFails(updateDoc(doc(as("alice"), "users/bob"), { mutedGlobally: true }));
  });
  it("moderator reads and closes reports but cannot delete them", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "reports/alice_bob_user"), { reporterUid: "alice", targetUid: "bob", reason: "spam", createdAt: Timestamp.now(), status: "open" });
    });
    await assertSucceeds(getDoc(doc(as("mod"), "reports/alice_bob_user")));
    await assertSucceeds(updateDoc(doc(as("mod"), "reports/alice_bob_user"), { status: "closed" }));
    await assertFails(updateDoc(doc(as("mod"), "reports/alice_bob_user"), { reason: "other" }));
    await assertFails(deleteDoc(doc(as("mod"), "reports/alice_bob_user")));
    await assertFails(getDoc(doc(as("alice"), "reports/alice_bob_user")));
  });
});

/* ------------------------------------------------------------------ */
/* Security audit fixes                                                */
/* ------------------------------------------------------------------ */

const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const INVITE = "a".repeat(32);

/** ensureSavedChat() */
function savedChat(uid: string, over: Record<string, unknown> = {}) {
  return {
    isGroup: false, isChannel: false, name: null, memberUids: [uid], memberProfiles: { [uid]: memberProfile(uid) },
    adminUids: [], lastMessage: null, createdAt: serverTimestamp(), updatedAt: serverTimestamp(), ...over,
  };
}
/** startDirectChat() */
function directChat(a: string, b: string, over: Record<string, unknown> = {}) {
  const uids = [a, b].sort();
  return {
    isGroup: false, isChannel: false, name: null, memberUids: uids,
    memberProfiles: Object.fromEntries(uids.map((u) => [u, memberProfile(u)])),
    adminUids: [], lastMessage: null, createdAt: serverTimestamp(), updatedAt: serverTimestamp(), ...over,
  };
}
/** createGroupChat() */
function groupChat(creator: string, members: string[], isChannel: boolean, isPublic: boolean, over: Record<string, unknown> = {}) {
  const uids = [creator, ...members];
  return {
    isGroup: true, isChannel, name: "Друзі 🥃", memberUids: uids,
    memberProfiles: Object.fromEntries(uids.map((u) => [u, memberProfile(u)])),
    adminUids: [creator], isPublic, inviteCode: isPublic ? null : INVITE,
    lastMessage: null, createdAt: serverTimestamp(), updatedAt: serverTimestamp(), ...over,
  };
}

describe("#1 chat creation is pinned down per kind", () => {
  it("legit Saved / direct / group / channel creation passes", async () => {
    await assertSucceeds(setDoc(doc(as("alice"), "chats/saved_alice"), savedChat("alice")));
    await assertSucceeds(setDoc(doc(as("alice"), "chats/dm_alice_bob"), directChat("alice", "bob")));
    await assertSucceeds(setDoc(doc(as("bob"), "chats/dm_bob_carol"), directChat("bob", "carol")));
    await assertSucceeds(setDoc(doc(as("alice"), `chats/grp_${UUID}`), groupChat("alice", ["bob"], false, false)));
    await assertSucceeds(setDoc(doc(as("alice"), `chats/ch_${UUID}`), groupChat("alice", [], true, true)));
  });
  it("a third person cannot pre-create someone else's DM", async () => {
    await assertFails(setDoc(doc(as("carol"), "chats/dm_alice_bob"), directChat("alice", "bob", { memberUids: ["alice", "bob", "carol"] })));
    await assertFails(setDoc(doc(as("carol"), "chats/dm_alice_bob"), directChat("alice", "bob")));
  });
  it("a DM cannot be created as a channel/group, with admins, a wrong id or a fake member", async () => {
    const db = as("alice");
    await assertFails(setDoc(doc(db, "chats/dm_alice_bob"), directChat("alice", "bob", { isChannel: true })));
    await assertFails(setDoc(doc(db, "chats/dm_alice_bob"), directChat("alice", "bob", { isGroup: true })));
    await assertFails(setDoc(doc(db, "chats/dm_alice_bob"), directChat("alice", "bob", { adminUids: ["alice"] })));
    await assertFails(setDoc(doc(db, "chats/dm_alice_bob"), directChat("alice", "bob", { mutedUids: ["bob"] })));
    await assertFails(setDoc(doc(db, "chats/dm_bob_alice"), directChat("alice", "bob", { memberUids: ["bob", "alice"] })));
    await assertFails(setDoc(doc(db, "chats/dm_alice_ghost"), directChat("alice", "ghost")));
    await assertFails(setDoc(doc(db, "chats/dm_alice_bob"), directChat("alice", "bob", { lastMessage: { content: "x", senderUid: "bob", createdAt: serverTimestamp() } })));
  });
  it("nobody can create someone else's Saved chat or join their own", async () => {
    await assertFails(setDoc(doc(as("carol"), "chats/saved_alice"), savedChat("carol")));
    await assertFails(setDoc(doc(as("carol"), "chats/saved_alice"), savedChat("alice", { memberUids: ["alice", "carol"], memberProfiles: { alice: memberProfile("alice"), carol: memberProfile("carol") } })));
    await assertFails(setDoc(doc(as("alice"), "chats/saved_alice"), savedChat("alice", { isChannel: true })));
  });
  it("a group must have a random id, its creator as the only admin and a sane shape", async () => {
    const db = as("alice");
    await assertFails(setDoc(doc(db, "chats/grp_mine"), groupChat("alice", [], false, true)));
    await assertFails(setDoc(doc(db, `chats/grp_${UUID}`), groupChat("alice", ["bob"], false, true, { adminUids: ["alice", "bob"] })));
    await assertFails(setDoc(doc(db, `chats/grp_${UUID}`), groupChat("alice", [], true, true)));
    await assertFails(setDoc(doc(db, `chats/ch_${UUID}`), groupChat("alice", [], false, true)));
    await assertFails(setDoc(doc(db, `chats/grp_${UUID}`), groupChat("alice", [], false, true, { name: {} })));
    await assertFails(setDoc(doc(db, `chats/grp_${UUID}`), groupChat("alice", [], false, true, { inviteCode: INVITE })));
    await assertFails(setDoc(doc(db, `chats/grp_${UUID}`), groupChat("alice", [], false, false, { inviteCode: null })));
    await assertFails(setDoc(doc(db, `chats/grp_${UUID}`), groupChat("alice", ["bob"], false, true, { memberProfiles: { alice: memberProfile("alice") } })));
    await assertFails(setDoc(doc(db, `chats/grp_${UUID}`), groupChat("alice", [], false, true, { memberProfiles: { alice: { ...memberProfile("alice"), displayName: 5 } } })));
    await assertFails(setDoc(doc(db, `chats/grp_${UUID}`), groupChat("alice", [], false, true, { mutedUids: [] })));
  });
});

describe("#2 leaving a group", () => {
  beforeEach(async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "chats/grp"), {
        isGroup: true, isChannel: false, isPublic: true, inviteCode: null, name: "G",
        memberUids: ["alice", "bob", "carol"], adminUids: ["alice"],
        memberProfiles: { alice: memberProfile("alice"), bob: memberProfile("bob"), carol: memberProfile("carol") },
      });
    });
  });
  it("leaveChat (removeChatMember on yourself) passes, also for an admin", async () => {
    const leave = (uid: string) =>
      updateDoc(doc(as(uid), "chats/grp"), { memberUids: arrayRemove(uid), adminUids: arrayRemove(uid), [`memberProfiles.${uid}`]: deleteField() });
    await assertSucceeds(leave("bob"));
    await assertSucceeds(leave("alice"));
  });
  it("cannot make yourself admin, or strip the admins, on the way out", async () => {
    const db = as("bob");
    await assertFails(updateDoc(doc(db, "chats/grp"), { memberUids: arrayRemove("bob"), adminUids: arrayUnion("bob"), "memberProfiles.bob": deleteField() }));
    await assertFails(updateDoc(doc(db, "chats/grp"), { memberUids: arrayRemove("bob"), adminUids: [], "memberProfiles.bob": deleteField() }));
    await assertFails(updateDoc(doc(db, "chats/grp"), { memberUids: arrayRemove("bob"), "memberProfiles.alice": deleteField() }));
    await assertFails(updateDoc(doc(db, "chats/grp"), { memberUids: arrayRemove("bob", "carol") }));
  });
});

describe("#9 inviting and self-joining", () => {
  beforeEach(async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      const base = { isGroup: true, isChannel: false, name: "G", memberUids: ["alice", "bob"], adminUids: ["alice"], memberProfiles: { alice: memberProfile("alice"), bob: memberProfile("bob") } };
      await setDoc(doc(db, "chats/grp"), { ...base, isPublic: false, inviteCode: INVITE });
      await setDoc(doc(db, "chats/pub"), { ...base, isPublic: true, inviteCode: null });
      await setDoc(doc(db, "chats/chan"), { ...base, isChannel: true, isPublic: true, inviteCode: null });
    });
  });
  const join = (uid: string, chat: string, profile: Record<string, unknown>) =>
    updateDoc(doc(as(uid), `chats/${chat}`), { memberUids: arrayUnion(uid), [`memberProfiles.${uid}`]: profile });

  it("addChatMembers by a plain member passes", async () => {
    await assertSucceeds(updateDoc(doc(as("bob"), "chats/grp"), { memberUids: arrayUnion("carol"), "memberProfiles.carol": memberProfile("carol") }));
  });
  it("an invite cannot rewrite existing members' profiles, admins, or a DM", async () => {
    const db = as("bob");
    await assertFails(updateDoc(doc(db, "chats/grp"), { memberUids: arrayUnion("carol"), "memberProfiles.carol": memberProfile("carol"), "memberProfiles.alice": { ...memberProfile("alice"), displayName: "Scam" } }));
    await assertFails(updateDoc(doc(db, "chats/grp"), { "memberProfiles.alice": { ...memberProfile("alice"), displayName: "Scam" } }));
    await assertFails(updateDoc(doc(db, "chats/grp"), { memberUids: arrayUnion("carol"), "memberProfiles.carol": memberProfile("carol"), adminUids: arrayUnion("bob") }));
    await assertFails(updateDoc(doc(db, "chats/dm"), { memberUids: arrayUnion("carol"), "memberProfiles.carol": memberProfile("carol") }));
    await assertFails(updateDoc(doc(db, "chats/chan"), { memberUids: arrayUnion("carol"), "memberProfiles.carol": memberProfile("carol") }));
  });
  it("joinChat: public, or private with the invite code", async () => {
    await assertSucceeds(join("carol", "pub", memberProfile("carol")));
    await assertSucceeds(join("carol", "grp", { ...memberProfile("carol"), joinCode: INVITE }));
  });
  it("joining needs the right code and your real name; no junk in the profile", async () => {
    await assertFails(join("carol", "grp", { ...memberProfile("carol"), joinCode: "b".repeat(32) }));
    await assertFails(join("carol", "pub", { ...memberProfile("carol"), username: "theivankoo" }));
    await assertFails(join("carol", "pub", { ...memberProfile("carol"), displayName: "Alice" }));
    await assertFails(join("carol", "pub", { ...memberProfile("carol"), avatarUrl: "x".repeat(300_001) }));
    await assertFails(join("carol", "pub", { ...memberProfile("carol"), junk: "x" }));
  });
});

describe("chat admin updates", () => {
  beforeEach(async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "chats/grp"), {
        isGroup: true, isChannel: false, name: "G", isPublic: false, inviteCode: INVITE,
        memberUids: ["alice", "bob"], adminUids: ["alice"], memberProfiles: { alice: memberProfile("alice"), bob: memberProfile("bob") },
      });
    });
  });
  it("rename, description, photo, kick, promote, mute, public toggle pass", async () => {
    const db = as("alice");
    await assertSucceeds(updateDoc(doc(db, "chats/grp"), { name: "New" }));
    await assertSucceeds(updateDoc(doc(db, "chats/grp"), { description: "about", avatarUrl: "data:image/webp;base64,AAAA" }));
    await assertSucceeds(updateDoc(doc(db, "chats/grp"), { mutedUids: arrayUnion("bob") }));
    await assertSucceeds(updateDoc(doc(db, "chats/grp"), { adminUids: arrayUnion("bob") }));
    // setChatPublic (#14): a public chat keeps no invite code, going private issues a new one
    await assertSucceeds(updateDoc(doc(db, "chats/grp"), { isPublic: true, inviteCode: null }));
    await assertSucceeds(updateDoc(doc(db, "chats/grp"), { isPublic: false, inviteCode: "c".repeat(32) }));
    await assertSucceeds(updateDoc(doc(db, "chats/grp"), { memberUids: arrayRemove("bob"), adminUids: arrayRemove("bob"), "memberProfiles.bob": deleteField() }));
  });
  it("#4 junk types and unknown keys are rejected; non-admins can't rename", async () => {
    const db = as("alice");
    await assertFails(updateDoc(doc(db, "chats/grp"), { name: {} }));
    await assertFails(updateDoc(doc(db, "chats/grp"), { name: "" }));
    await assertFails(updateDoc(doc(db, "chats/grp"), { description: 5 }));
    await assertFails(updateDoc(doc(db, "chats/grp"), { isChannel: true }));
    await assertFails(updateDoc(doc(db, "chats/grp"), { isGroup: false }));
    await assertFails(updateDoc(doc(db, "chats/grp"), { junk: 1 }));
    await assertFails(updateDoc(doc(as("bob"), "chats/grp"), { name: "Mine" }));
  });
});

describe("#5 profile creation and staff fields", () => {
  /** finishRegistration() as a batch (rules see the same writes). */
  function register(uid: string, username: string, over: Record<string, unknown> = {}, phone = "380671234567") {
    const db = as(uid);
    const lower = username.toLowerCase();
    const b = writeBatch(db);
    b.set(doc(db, `usernames/${lower}`), { uid });
    b.set(doc(db, `phones/${phone}`), { uid });
    b.set(doc(db, `users/${uid}/private/profile`), { phone, birthDate: "2000-01-31" });
    b.set(doc(db, `users/${uid}`), {
      uid, username, usernameLower: lower, displayName: "New", birthDate: "2000-01-31", bio: "Привіт! Я користуюсь 100 ГРАМ 🥃",
      avatarColor: "#6ab2f2", isPremium: false, premiumUntil: null, grams: 500, createdAt: serverTimestamp(), ...over,
    });
    b.set(doc(collection(db, `users/${uid}/transactions`)), { amount: 500, type: "welcome_bonus", note: "Вітальний бонус", counterpart: null, counterpartUsername: null, createdAt: serverTimestamp() });
    return b.commit();
  }
  it("legit registration passes", async () => {
    await assertSucceeds(register("dave", "Dave_99"));
  });
  it("cannot claim the admin's lowercase name with another display username", async () => {
    await assertFails(register("dave", "dave", { usernameLower: "theivankoo" }));
    await assertFails(register("dave", "Dave", { usernameLower: "dave2" }));
  });
  it("bad usernames, staff fields and private fields are rejected at creation", async () => {
    await assertFails(register("dave", "da"));
    await assertFails(register("dave", "dave!x"));
    await assertFails(register("dave", "dave", { badge: { text: "Модератор", color: "#f00" } }));
    await assertFails(register("dave", "dave", { siteRole: "moderator" }));
    await assertFails(register("dave", "dave", { mutedGlobally: false }));
    await assertFails(register("dave", "dave", { showAdminBadge: true }));
    await assertFails(register("dave", "dave", { phone: "380671234567" }));
    await assertFails(register("dave", "dave", { isPremium: true }));
    await assertFails(register("dave", "dave", { displayName: {} }));
  });
  it("the owner cannot give themselves a badge or lift a global mute", async () => {
    const db = as("alice");
    await assertFails(updateDoc(doc(db, "users/alice"), { badge: { text: "Модератор", color: "#f00" } }));
    await assertFails(updateDoc(doc(db, "users/alice"), { mutedGlobally: false }));
    await assertFails(updateDoc(doc(db, "users/alice"), { username: "theivankoo" }));
    await assertFails(updateDoc(doc(db, "users/alice"), { usernameLower: "theivankoo" }));
    await assertFails(updateDoc(doc(db, "users/alice"), { displayName: {} }));
    await assertSucceeds(updateDoc(doc(db, "users/alice"), { displayName: "Alice B", showAdminBadge: false }));
  });
});

describe("#7 global mute", () => {
  beforeEach(async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await updateDoc(doc(db, "users/alice"), { mutedGlobally: true });
      await setDoc(doc(db, "chats/dm/messages/a1"), { ...msgOf("alice"), createdAt: Timestamp.now(), reactions: {} });
    });
  });
  it("a muted user cannot unmute themselves, delete their profile, edit, react or send", async () => {
    const db = as("alice");
    await assertFails(updateDoc(doc(db, "users/alice"), { mutedGlobally: false }));
    await assertFails(updateDoc(doc(db, "users/alice"), { mutedGlobally: deleteField() }));
    await assertFails(deleteDoc(doc(db, "users/alice")));
    await assertFails(updateDoc(doc(db, "chats/dm/messages/a1"), { content: "edited", editedAt: serverTimestamp() }));
    await assertFails(updateDoc(doc(db, "chats/dm/messages/a1"), new FieldPath("reactions", "👍"), arrayUnion("alice")));
    await assertFails(setDoc(doc(db, "chats/dm/messages/a2"), msgOf("alice")));
  });
  it("an unmuted user may delete their own profile", async () => {
    await assertSucceeds(deleteDoc(doc(as("bob"), "users/bob")));
  });
});

describe("#6 #13 message sender and shape", () => {
  const put = (data: Record<string, unknown>, id = "m1") => setDoc(doc(as("alice"), `chats/dm/messages/${id}`), data);
  it("cannot post under someone else's name/username/colour", async () => {
    await assertFails(put(msgOf("alice", { senderUsername: "theivankoo" })));
    await assertFails(put(msgOf("alice", { senderDisplayName: "Bob" })));
    await assertFails(put(msgOf("alice", { senderAvatarColor: "#000" })));
    await assertFails(put(msgOf("alice", { senderNameColor: "#ff7eb3" })));
    await assertFails(put(msgOf("alice", { senderEmojiStatus: "👑" })));
  });
  it("premium cosmetics pass when they are the sender's own", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(doc(ctx.firestore(), "users/alice"), { emojiStatus: "👑", nameColor: "#ff7eb3", isPremium: true });
    });
    await assertSucceeds(put(msgOf("alice", { senderEmojiStatus: "👑", senderNameColor: "#ff7eb3" })));
  });
  it("unknown keys, junk payloads and inconsistent extras are rejected", async () => {
    await assertFails(put(msgOf("alice", { junk: "x".repeat(10_000) })));
    await assertFails(put(msgOf("alice", { reactions: { "👍": ["bob"] } })));
    await assertFails(put(msgOf("alice", { duration: 5 })));
    await assertFails(put(msgOf("alice", { poll: { question: "q", options: ["a", "b"], votes: {} } })));
    await assertFails(put(msgOf("alice", { type: "poll", content: "q" })));
    await assertFails(put(msgOf("alice", { type: "poll", content: "q", poll: { question: "q", options: ["a", "b"], votes: { "0": ["bob"] } } })));
    await assertFails(put(msgOf("alice", { type: "poll", content: "q", poll: { question: "q", options: Array(11).fill("o"), votes: {} } })));
    await assertFails(put(msgOf("alice", { type: "poll", content: "q", poll: { question: "q", options: ["a", 5], votes: {} } })));
    await assertFails(put(msgOf("alice", { replyTo: { id: "m0", name: "Bob", text: "x".repeat(1001), type: "text" } })));
    await assertFails(put(msgOf("alice", { replyTo: { id: "m0", name: {}, text: "", type: "text" } })));
    await assertFails(put(msgOf("alice", { forwardedFrom: "x".repeat(201) })));
    await assertFails(put(msgOf("alice", { forwardedFrom: 5 })));
  });
  it("a forwarded poll and a full-size poll pass", async () => {
    await assertSucceeds(put(msgOf("alice", { type: "poll", content: "q", forwardedFrom: "Bob", poll: { question: "q", options: Array(10).fill("o"), votes: {} } })));
  });
});

describe("#7 #8 message updates: edit, reactions, votes", () => {
  beforeEach(async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      const t = Timestamp.now();
      await setDoc(doc(db, "chats/dm/messages/a1"), { ...msgOf("alice"), createdAt: t, reactions: { "👍": ["bob"] } });
      await setDoc(doc(db, "chats/dm/messages/img"), { ...msgOf("alice"), type: "image", content: "data:image/webp;base64,AA", createdAt: t });
      await setDoc(doc(db, "chats/dm/messages/p1"), { ...msgOf("alice"), type: "poll", content: "q", createdAt: t, poll: { question: "q", options: ["a", "b", "c"], votes: { "0": ["bob"] } } });
    });
  });
  const msg = (uid: string, id: string) => doc(as(uid), `chats/dm/messages/${id}`);

  it("editMessage by the author passes", async () => {
    await assertSucceeds(updateDoc(msg("alice", "a1"), { content: "edited", editedAt: serverTimestamp() }));
  });
  it("edits: not someone else's, not media, no extra keys, sane size, server time", async () => {
    await assertFails(updateDoc(msg("bob", "a1"), { content: "edited", editedAt: serverTimestamp() }));
    await assertFails(updateDoc(msg("alice", "img"), { content: "data:image/webp;base64," + "A".repeat(10), editedAt: serverTimestamp() }));
    await assertFails(updateDoc(msg("alice", "a1"), { content: "x".repeat(4001), editedAt: serverTimestamp() }));
    await assertFails(updateDoc(msg("alice", "a1"), { content: 5, editedAt: serverTimestamp() }));
    await assertFails(updateDoc(msg("alice", "a1"), { content: "x", editedAt: serverTimestamp(), senderDisplayName: "Bob" }));
    await assertFails(updateDoc(msg("alice", "a1"), { content: "x", editedAt: new Date() }));
  });
  it("toggleReaction: add, remove, swap (2 keys) pass", async () => {
    await assertSucceeds(updateDoc(msg("alice", "a1"), new FieldPath("reactions", "👍"), arrayUnion("alice")));
    await assertSucceeds(updateDoc(msg("alice", "a1"), new FieldPath("reactions", "❤️"), arrayUnion("alice"), new FieldPath("reactions", "👍"), arrayRemove("alice")));
    await assertSucceeds(updateDoc(msg("alice", "a1"), new FieldPath("reactions", "❤️"), arrayRemove("alice")));
    await assertSucceeds(updateDoc(msg("bob", "a1"), new FieldPath("reactions", "🥃"), arrayUnion("bob")));
  });
  it("reactions: no one else's uid, no map rewrite, no unknown emoji, at most 2 keys", async () => {
    await assertFails(updateDoc(msg("alice", "a1"), new FieldPath("reactions", "👍"), arrayRemove("bob")));
    await assertFails(updateDoc(msg("alice", "a1"), new FieldPath("reactions", "🔥"), arrayUnion("bob")));
    await assertFails(updateDoc(msg("alice", "a1"), { reactions: {} }));
    await assertFails(updateDoc(msg("alice", "a1"), { reactions: { "👍": null } }));
    await assertFails(updateDoc(msg("alice", "a1"), new FieldPath("reactions", "x".repeat(50)), arrayUnion("alice")));
    await assertFails(updateDoc(msg("alice", "a1"), new FieldPath("reactions", "❤️"), arrayUnion("alice"), new FieldPath("reactions", "😂"), arrayUnion("alice"), new FieldPath("reactions", "😮"), arrayUnion("alice")));
  });
  it("votePoll: vote, move, retract pass", async () => {
    const v = (k: string) => new FieldPath("poll", "votes", k);
    await assertSucceeds(updateDoc(msg("alice", "p1"), v("1"), arrayUnion("alice")));
    await assertSucceeds(updateDoc(msg("alice", "p1"), v("2"), arrayUnion("alice"), v("1"), arrayRemove("alice")));
    await assertSucceeds(updateDoc(msg("alice", "p1"), v("2"), arrayRemove("alice")));
  });
  it("votes: not for others, not out of range, one vote only, poll text and votes map stay", async () => {
    const v = (k: string) => new FieldPath("poll", "votes", k);
    await assertFails(updateDoc(msg("alice", "p1"), v("0"), arrayRemove("bob")));
    await assertFails(updateDoc(msg("alice", "p1"), v("1"), arrayUnion("carol")));
    await assertFails(updateDoc(msg("alice", "p1"), v("3"), arrayUnion("alice")));
    await assertFails(updateDoc(msg("alice", "p1"), v("0"), 5));
    await assertSucceeds(updateDoc(msg("alice", "p1"), v("1"), arrayUnion("alice")));
    await assertFails(updateDoc(msg("alice", "p1"), v("2"), arrayUnion("alice")));
    await assertFails(updateDoc(msg("alice", "p1"), new FieldPath("poll", "question"), "rigged"));
    await assertFails(updateDoc(msg("alice", "p1"), { poll: deleteField() }));
    await assertFails(updateDoc(msg("alice", "p1"), new FieldPath("poll", "votes"), {}));
  });
});

describe("#3 private profile fields", () => {
  const priv = (uid: string) => `users/${uid}/private/profile`;
  it("the owner reads/writes their private profile; nobody else can", async () => {
    await assertSucceeds(setDoc(doc(as("alice"), priv("alice")), { pinnedChats: arrayUnion("dm"), hiddenChats: { dm: "2024-01-01T00:00:00.000Z" } }, { merge: true }));
    await assertSucceeds(getDoc(doc(as("alice"), priv("alice"))));
    await assertFails(getDoc(doc(as("bob"), priv("alice"))));
    await assertFails(setDoc(doc(as("bob"), priv("alice")), { phone: "1" }));
  });
  it("private fields can no longer be written into the public profile", async () => {
    const db = as("alice");
    for (const patch of [
      { phone: "380671234567" }, { pinnedChats: ["dm"] }, { mutedChats: ["dm"] }, { blockedUids: ["bob"] },
      { archivedChats: ["dm"] }, { hiddenChats: { dm: "x" } }, { chatFolders: [] }, { junk: 1 },
    ]) {
      await assertFails(updateDoc(doc(db, "users/alice"), patch));
    }
  });
  it("the login migration (copy to private + delete public copies) passes", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(doc(ctx.firestore(), "users/alice"), {
        phone: "380671234567", pinnedChats: ["dm"], blockedUids: ["bob"], hiddenChats: {}, chatFolders: [],
        birthDate: "2000-01-31", hideBirthDate: true, hideLastSeen: true, lastSeenAt: Timestamp.now(),
      });
    });
    const db = as("alice");
    const b = writeBatch(db);
    b.set(doc(db, priv("alice")), { phone: "380671234567", pinnedChats: ["dm"], blockedUids: ["bob"], hiddenChats: {}, chatFolders: [], birthDate: "2000-01-31" }, { merge: true });
    b.update(doc(db, "users/alice"), {
      phone: deleteField(), pinnedChats: deleteField(), blockedUids: deleteField(), hiddenChats: deleteField(),
      chatFolders: deleteField(), birthDate: deleteField(), lastSeenAt: deleteField(),
    });
    await assertSucceeds(b.commit());
  });
  it("hidden last-seen / birth date are never stored publicly", async () => {
    const db = as("alice");
    await assertSucceeds(updateDoc(doc(db, "users/alice"), { lastSeenAt: serverTimestamp() }));
    await assertFails(updateDoc(doc(db, "users/alice"), { lastSeenAt: Timestamp.fromDate(new Date("2099-01-01")) }));
    // updateProfile({ hideLastSeen: true }) drops the timestamp in the same write
    await assertFails(updateDoc(doc(db, "users/alice"), { hideLastSeen: true }));
    await assertSucceeds(updateDoc(doc(db, "users/alice"), { hideLastSeen: true, lastSeenAt: deleteField() }));
    await assertFails(updateDoc(doc(db, "users/alice"), { lastSeenAt: serverTimestamp() }));
    // updateProfile({ hideBirthDate: true }) / birth date while hidden
    const b = writeBatch(db);
    b.set(doc(db, priv("alice")), { birthDate: "2000-01-31" }, { merge: true });
    b.update(doc(db, "users/alice"), { hideBirthDate: true, birthDate: deleteField() });
    await assertSucceeds(b.commit());
    await assertFails(updateDoc(doc(db, "users/alice"), { birthDate: "2000-01-31" }));
    await assertSucceeds(updateDoc(doc(db, "users/alice"), { hideBirthDate: false, birthDate: "2000-01-31" }));
    await assertFails(updateDoc(doc(db, "users/alice"), { birthDate: "31.01.2000" }));
  });
  it("profiles stay readable one by one; listing only in small pages", async () => {
    const db = as("bob");
    await assertSucceeds(getDoc(doc(db, "users/alice")));
    await assertSucceeds(getDocs(query(collection(db, "users"), orderBy("usernameLower"), limit(20))));
    await assertFails(getDocs(collection(db, "users")));
    await assertFails(getDocs(query(collection(db, "users"), limit(500))));
  });
});

describe("#12 username / phone squatting", () => {
  it("a username cannot be reserved outside registration", async () => {
    await assertFails(setDoc(doc(as("alice"), "usernames/xevil"), { uid: "alice" }));
    await assertFails(setDoc(doc(as("carol"), "usernames/theivankoo"), { uid: "carol" }));
  });
  it("a phone can only be reserved together with your own private profile (setMyPhone)", async () => {
    await assertFails(setDoc(doc(as("alice"), "phones/380501112233"), { uid: "alice" }));
    const db = as("alice");
    const b = writeBatch(db);
    b.set(doc(db, "phones/380501112233"), { uid: "alice" });
    b.set(doc(db, "users/alice/private/profile"), { phone: "380501112233" }, { merge: true });
    await assertSucceeds(b.commit());
    const bad = writeBatch(db);
    bad.set(doc(db, "phones/380509999999"), { uid: "alice" });
    bad.set(doc(db, "users/alice/private/profile"), { phone: "380501112233" }, { merge: true });
    await assertFails(bad.commit());
    const fmt = writeBatch(db);
    fmt.set(doc(db, "phones/12ab"), { uid: "alice" });
    fmt.set(doc(db, "users/alice/private/profile"), { phone: "12ab" }, { merge: true });
    await assertFails(fmt.commit());
  });
});

describe("#15 reports must point at a real message", () => {
  beforeEach(async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, "chats/dm/messages/b1"), { ...msgOf("bob"), createdAt: Timestamp.now() });
      await setDoc(doc(db, "chats/other"), { memberUids: ["bob", "carol"], adminUids: [], isGroup: false });
      await setDoc(doc(db, "chats/other/messages/c1"), { ...msgOf("carol"), createdAt: Timestamp.now() });
    });
  });
  const report = (target: string, chatId: string | null, messageId: string) =>
    setDoc(doc(as("alice"), `reports/alice_${target}_${messageId}`), {
      reporterUid: "alice", targetUid: target, ...(chatId ? { chatId } : {}), messageId, messageText: "x",
      reason: "spam", createdAt: serverTimestamp(), status: "open",
    });
  it("reporting a real message of the target in your chat passes", async () => {
    await assertSucceeds(report("bob", "dm", "b1"));
  });
  it("fabricated, misattributed, foreign-chat or chat-less message reports fail", async () => {
    await assertFails(report("bob", "dm", "nope"));
    await assertFails(report("carol", "dm", "b1"));
    await assertFails(report("carol", "other", "c1"));
    await assertFails(report("bob", null, "b1"));
  });
});

describe("typing marks", () => {
  it("only under your own display name, with server time", async () => {
    const db = as("alice");
    await assertSucceeds(setDoc(doc(db, "chats/dm/typing/alice"), { username: "Alice", updatedAt: serverTimestamp() }));
    await assertFails(setDoc(doc(db, "chats/dm/typing/alice"), { username: "Bob", updatedAt: serverTimestamp() }));
    await assertFails(setDoc(doc(db, "chats/dm/typing/bob"), { username: "Bob", updatedAt: serverTimestamp() }));
    await assertSucceeds(deleteDoc(doc(db, "chats/dm/typing/alice")));
  });
});

describe("other legit client writes still pass", () => {
  it("editMessage batch (text + preview of your own last message)", async () => {
    const old = Timestamp.fromDate(new Date("2024-01-01"));
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "chats/dm/messages/a1"), { ...msgOf("alice"), createdAt: old });
    });
    const db = as("alice");
    const b = writeBatch(db);
    b.update(doc(db, "chats/dm/messages/a1"), { content: "edited", editedAt: serverTimestamp() });
    b.update(doc(db, "chats/dm"), { lastMessage: { content: "edited", senderUid: "alice", createdAt: old } });
    await assertSucceeds(b.commit());
  });
  it("buyPremium transaction", async () => {
    const db = as("alice");
    const b = writeBatch(db);
    b.update(doc(db, "users/alice"), { grams: 50, isPremium: true, premiumUntil: Timestamp.fromDate(new Date(Date.now() + 30 * 864e5)), premiumTier: "premium" });
    b.set(doc(collection(db, "users/alice/transactions")), { amount: -50, type: "premium_purchase", note: "Преміум: 1 місяць", counterpart: null, counterpartUsername: null, createdAt: serverTimestamp() });
    await assertSucceeds(b.commit());
  });
  it("updateProfile from Settings (public fields + private birth date)", async () => {
    const db = as("alice");
    const b = writeBatch(db);
    b.set(doc(db, "users/alice/private/profile"), { birthDate: "1999-12-31" }, { merge: true });
    b.update(doc(db, "users/alice"), {
      displayName: "Alice", bio: "hi", avatarColor: "#e17076", birthDate: "1999-12-31",
      emojiStatus: "🔥", statusText: "тут", nameColor: "#ff7eb3", profileBanner: "sunset",
    });
    await assertSucceeds(b.commit());
    await assertSucceeds(updateDoc(doc(db, "users/alice"), { avatarUrl: "data:image/webp;base64," + "A".repeat(250_000) }));
    await assertSucceeds(updateDoc(doc(db, "users/alice"), { avatarUrl: null, showAdminBadge: true }));
  });
  it("pinMessage: any member in a DM, only admins in a group", async () => {
    await assertSucceeds(updateDoc(doc(as("bob"), "chats/dm"), { pinnedMessageId: "m1" }));
    await assertSucceeds(updateDoc(doc(as("bob"), "chats/dm"), { pinnedMessageId: null }));
    await assertFails(updateDoc(doc(as("bob"), "chats/dm"), { pinnedMessageId: {} }));
  });
  it("account deletion (phones, private docs, username, profile)", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, "phones/380671234567"), { uid: "alice" });
      await setDoc(doc(db, "usernames/alice"), { uid: "alice" });
      await setDoc(doc(db, "users/alice/private/profile"), { phone: "380671234567" });
    });
    const db = as("alice");
    await assertSucceeds(deleteDoc(doc(db, "phones/380671234567")));
    await assertSucceeds(deleteDoc(doc(db, "users/alice/private/chatlock")));
    await assertSucceeds(deleteDoc(doc(db, "users/alice/private/profile")));
    await assertSucceeds(deleteDoc(doc(db, "usernames/alice")));
    await assertSucceeds(deleteDoc(doc(db, "users/alice")));
  });
});
