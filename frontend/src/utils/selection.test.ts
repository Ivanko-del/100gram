import { describe, expect, it } from "vitest";
import {
  canDeleteAll,
  canDeleteMessage,
  chunk,
  messagesWord,
  orderSelected,
  previewAfterDelete,
  selectionCopyText,
  toggleSelected,
} from "./selection";

const m = (id: string, sender = "me", type: "text" | "image" | "poll" | "voice" = "text", content = id) => ({
  id,
  type,
  content,
  sender: { id: sender },
});

describe("toggleSelected", () => {
  it("adds and removes without mutating", () => {
    const a = ["x"];
    expect(toggleSelected(a, "y")).toEqual(["x", "y"]);
    expect(toggleSelected(a, "x")).toEqual([]);
    expect(a).toEqual(["x"]);
  });
});

describe("orderSelected", () => {
  it("returns chat order, not tap order, and drops unknown ids", () => {
    const list = [m("1"), m("2"), m("3"), m("4")];
    expect(orderSelected(list, ["3", "1", "gone"]).map((x) => x.id)).toEqual(["1", "3"]);
    expect(orderSelected(list, [])).toEqual([]);
  });
});

describe("selectionCopyText", () => {
  it("joins text messages with a blank line and skips media/polls/empty", () => {
    const list = [m("a", "me", "text", "привіт"), m("b", "me", "image", "data:image/png;base64,AA"), m("c", "x", "voice", "data:audio/webm;base64,AA"), m("d", "me", "poll", "Q?"), m("e", "me", "text", "  "), m("f", "x", "text", "рядок 1\nрядок 2")];
    expect(selectionCopyText(list)).toBe("привіт\n\nрядок 1\nрядок 2");
    expect(selectionCopyText([m("b", "me", "image")])).toBe("");
  });
});

describe("canDeleteMessage / canDeleteAll", () => {
  const ctx = { myUid: "me", isStaff: false, isGroup: false, isChatAdmin: false };
  it("mirrors the single-delete rule", () => {
    expect(canDeleteMessage(m("1", "me"), ctx)).toBe(true);
    expect(canDeleteMessage(m("1", "other"), ctx)).toBe(false);
    expect(canDeleteMessage(m("1", "other"), { ...ctx, isStaff: true })).toBe(true);
    expect(canDeleteMessage(m("1", "other"), { ...ctx, isGroup: true, isChatAdmin: true })).toBe(true);
    // a DM has no admins - the flag alone does not help
    expect(canDeleteMessage(m("1", "other"), { ...ctx, isChatAdmin: true })).toBe(false);
    expect(canDeleteMessage(m("1", "me"), { ...ctx, myUid: undefined })).toBe(false);
  });
  it("requires every selected message to be deletable", () => {
    const can = (x: { sender: { id: string } }) => canDeleteMessage(x, ctx);
    expect(canDeleteAll([m("1"), m("2")], can)).toBe(true);
    expect(canDeleteAll([m("1"), m("2", "other")], can)).toBe(false);
    expect(canDeleteAll([], can)).toBe(false);
  });
});

describe("previewAfterDelete", () => {
  const list = [m("1"), m("2"), m("3"), m("4")];
  it("leaves the preview alone while the newest message survives", () => {
    expect(previewAfterDelete(list, ["2", "3"], false)).toBeUndefined();
  });
  it("rolls back to the newest message left", () => {
    expect(previewAfterDelete(list, ["4"], true)?.id).toBe("3");
    expect(previewAfterDelete(list, ["3", "4"], true)?.id).toBe("2");
    expect(previewAfterDelete(list, ["2", "4"], false)?.id).toBe("3");
  });
  it("everything loaded deleted: empty chat, or unknown with older history", () => {
    expect(previewAfterDelete(list, ["1", "2", "3", "4"], false)).toBeNull();
    expect(previewAfterDelete(list, ["1", "2", "3", "4"], true)).toBeUndefined();
  });
  it("matches the old single-delete behaviour", () => {
    expect(previewAfterDelete([m("1")], ["1"], false)).toBeNull();
    expect(previewAfterDelete([m("1")], ["1"], true)).toBeUndefined();
    expect(previewAfterDelete([], ["1"], false)).toBeUndefined();
  });
});

describe("chunk", () => {
  it("splits into batches of at most n", () => {
    const ids = Array.from({ length: 1000 }, (_, i) => String(i));
    const parts = chunk(ids, 450);
    expect(parts.map((p) => p.length)).toEqual([450, 450, 100]);
    expect(parts.flat()).toEqual(ids);
    expect(chunk([], 450)).toEqual([]);
    expect(() => chunk([1], 0)).toThrow(RangeError);
  });
});

describe("messagesWord", () => {
  it("picks the Ukrainian plural form", () => {
    expect([1, 2, 4, 5, 11, 12, 14, 21, 22, 25, 101, 111].map((n) => `${n} ${messagesWord(n)}`)).toEqual([
      "1 повідомлення",
      "2 повідомлення",
      "4 повідомлення",
      "5 повідомлень",
      "11 повідомлень",
      "12 повідомлень",
      "14 повідомлень",
      "21 повідомлення",
      "22 повідомлення",
      "25 повідомлень",
      "101 повідомлення",
      "111 повідомлень",
    ]);
  });
});

describe("selectionCopyText - untrusted content", () => {
  it("skips text messages whose content isn't a string", () => {
    expect(
      selectionCopyText([
        { type: "text", content: 5 as unknown as string },
        { type: "text", content: "ok" },
      ])
    ).toBe("ok");
  });
});
