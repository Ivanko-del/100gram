import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearAllDrafts,
  clearDraft,
  draftKeyFor,
  DRAFT_SAVE_DELAY_MS,
  flushAllDrafts,
  flushDraft,
  getDraft,
  hasDraft,
  MAX_DRAFT_LENGTH,
  scheduleDraftSave,
  setDraft,
} from "./drafts";

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (k) => data.get(k) ?? null,
    key: (i) => [...data.keys()][i] ?? null,
    removeItem: (k) => void data.delete(k),
    setItem: (k, v) => void data.set(k, String(v)),
  };
}

let store: Storage;

beforeEach(() => {
  store = memoryStorage();
  vi.stubGlobal("localStorage", store);
  vi.useFakeTimers();
});

afterEach(() => {
  flushAllDrafts();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("drafts", () => {
  it("stores and reads drafts per chat", () => {
    setDraft("a", "привіт");
    setDraft("b", "інший чат");
    expect(getDraft("a")).toBe("привіт");
    expect(getDraft("b")).toBe("інший чат");
    expect(getDraft("c")).toBe("");
    expect(hasDraft("a")).toBe(true);
    expect(hasDraft("c")).toBe(false);
  });

  it("removes the draft for empty / whitespace text and on clear", () => {
    setDraft("a", "текст");
    setDraft("a", "   \n ");
    expect(store.length).toBe(0);
    expect(hasDraft("a")).toBe(false);

    setDraft("a", "текст");
    clearDraft("a");
    expect(getDraft("a")).toBe("");
    expect(store.length).toBe(0);
  });

  it("caps the stored size", () => {
    setDraft("a", "x".repeat(MAX_DRAFT_LENGTH + 500));
    expect(getDraft("a")).toHaveLength(MAX_DRAFT_LENGTH);
  });

  it("debounces writes, keeping only the latest text", () => {
    const spy = vi.spyOn(store, "setItem");
    scheduleDraftSave("a", "п");
    scheduleDraftSave("a", "пр");
    scheduleDraftSave("a", "при");
    // Pending text is visible before it hits storage.
    expect(getDraft("a")).toBe("при");
    expect(spy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(store.getItem("stogram_draft:a")).toBe("при");
  });

  it("flushes pending writes on demand", () => {
    scheduleDraftSave("a", "один");
    scheduleDraftSave("b", "два");
    flushDraft("a");
    expect(store.getItem("stogram_draft:a")).toBe("один");
    expect(store.getItem("stogram_draft:b")).toBeNull();
    flushAllDrafts();
    expect(store.getItem("stogram_draft:b")).toBe("два");
  });

  it("clearDraft cancels a pending debounced write", () => {
    scheduleDraftSave("a", "буде надіслано");
    clearDraft("a");
    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS * 2);
    expect(getDraft("a")).toBe("");
    expect(store.length).toBe(0);
  });

  it("survives a throwing or missing localStorage", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    });
    expect(() => setDraft("a", "текст")).not.toThrow();
    expect(getDraft("a")).toBe("");
    expect(() => clearDraft("a")).not.toThrow();

    vi.stubGlobal("localStorage", undefined);
    expect(() => setDraft("a", "текст")).not.toThrow();
    expect(getDraft("a")).toBe("");
  });

  it("ignores an empty chat id", () => {
    setDraft("", "текст");
    scheduleDraftSave("", "текст");
    expect(getDraft("")).toBe("");
    expect(store.length).toBe(0);
  });
});

describe("per-account drafts", () => {
  it("keeps two accounts' drafts for the same chat apart", () => {
    setDraft(draftKeyFor("alice", "chat1"), "від Аліси");
    expect(getDraft(draftKeyFor("bob", "chat1"))).toBe("");
    expect(getDraft(draftKeyFor("alice", "chat1"))).toBe("від Аліси");
  });

  it("does not read old drafts saved under the bare chat id", () => {
    store.setItem("stogram_draft:chat1", "старий");
    expect(getDraft(draftKeyFor("bob", "chat1"))).toBe("");
  });

  it("clearAllDrafts wipes saved, legacy and pending drafts but nothing else", () => {
    setDraft(draftKeyFor("alice", "c1"), "раз");
    store.setItem("stogram_draft:c2", "легасі");
    store.setItem("stogram_theme", "dark");
    scheduleDraftSave(draftKeyFor("alice", "c3"), "ще не збережено");
    clearAllDrafts();
    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS * 2);
    expect(getDraft(draftKeyFor("alice", "c1"))).toBe("");
    expect(getDraft(draftKeyFor("alice", "c3"))).toBe("");
    expect(store.getItem("stogram_draft:c2")).toBeNull();
    expect(store.getItem("stogram_theme")).toBe("dark");
  });

  it("clearAllDrafts never throws without storage", () => {
    vi.stubGlobal("localStorage", undefined);
    expect(() => clearAllDrafts()).not.toThrow();
  });
});
