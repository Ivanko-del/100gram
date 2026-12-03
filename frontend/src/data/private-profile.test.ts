import { describe, expect, it } from "vitest";
import { mergeOwnData, planMigration, publicBirthDate } from "./private-profile";

describe("mergeOwnData", () => {
  it("private values win, legacy public values fill the gaps", () => {
    const pub = { displayName: "A", phone: "380111", pinnedChats: ["x"], blockedUids: ["b"] };
    const priv = { pinnedChats: [], birthDate: "2000-01-01" };
    expect(mergeOwnData(pub, priv)).toEqual({ displayName: "A", phone: "380111", pinnedChats: [], blockedUids: ["b"], birthDate: "2000-01-01" });
  });
  it("public-only keys are never taken from the private doc", () => {
    expect(mergeOwnData({ displayName: "A" }, { displayName: "B", grams: 5 })).toEqual({ displayName: "A" });
  });
});

describe("planMigration", () => {
  it("copies what the private doc lacks and removes every legacy public copy", () => {
    const pub = { displayName: "A", phone: "380111", pinnedChats: ["x"], mutedChats: [], hiddenChats: { c: "t" }, birthDate: "2000-01-01" };
    const priv = { pinnedChats: ["y"] };
    const plan = planMigration(pub, priv)!;
    expect(plan.copy).toEqual({ phone: "380111", mutedChats: [], hiddenChats: { c: "t" }, birthDate: "2000-01-01" });
    expect(plan.remove.sort()).toEqual(["hiddenChats", "mutedChats", "phone", "pinnedChats"]);
  });
  it("a hidden birth date / last-seen time leaves the public doc too", () => {
    const plan = planMigration({ birthDate: "2000-01-01", hideBirthDate: true, lastSeenAt: 1, hideLastSeen: true }, {})!;
    expect(plan.copy).toEqual({ birthDate: "2000-01-01" });
    expect(plan.remove.sort()).toEqual(["birthDate", "lastSeenAt"]);
  });
  it("a shown birth date stays public", () => {
    const plan = planMigration({ birthDate: "2000-01-01" }, { birthDate: "2000-01-01" });
    expect(plan).toBeNull();
  });
  it("is idempotent: nothing to do once migrated", () => {
    const pub = { phone: "380111", pinnedChats: ["x"] };
    const plan = planMigration(pub, {})!;
    const after = Object.fromEntries(Object.entries(pub).filter(([k]) => !plan.remove.includes(k)));
    expect(planMigration(after, plan.copy)).toBeNull();
  });
});

describe("publicBirthDate", () => {
  it("only while shown", () => {
    expect(publicBirthDate("2000-01-01", false)).toBe("2000-01-01");
    expect(publicBirthDate("2000-01-01", true)).toBeNull();
    expect(publicBirthDate(null, false)).toBeNull();
  });
});
