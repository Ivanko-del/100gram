import { describe, expect, it } from "vitest";
import { dayKey, findFirstUnreadIndex, formatDayLabel, groupByDay } from "./dateGroups";

// All dates are built with the local-time Date constructor, so the tests
// hold whatever timezone the machine running them is in.
const local = (y: number, mo: number, d: number, h = 12, mi = 0) => new Date(y, mo - 1, d, h, mi);
const iso = (y: number, mo: number, d: number, h = 12, mi = 0) => local(y, mo, d, h, mi).toISOString();

describe("dayKey", () => {
  it("uses the local calendar date", () => {
    expect(dayKey(local(2026, 3, 5, 0, 0))).toBe("2026-03-05");
    expect(dayKey(local(2026, 3, 5, 23, 59))).toBe("2026-03-05");
    expect(dayKey(iso(2026, 12, 31, 23, 59))).toBe("2026-12-31");
  });
});

describe("formatDayLabel", () => {
  const now = local(2026, 12, 3, 9, 30);

  it("says Сьогодні for any time today", () => {
    expect(formatDayLabel(iso(2026, 12, 3, 0, 1), now)).toBe("Сьогодні");
    expect(formatDayLabel(iso(2026, 12, 3, 23, 59), now)).toBe("Сьогодні");
  });

  it("says Вчора for the previous calendar day, even minutes ago", () => {
    expect(formatDayLabel(iso(2026, 12, 2, 23, 59), local(2026, 12, 3, 0, 5))).toBe("Вчора");
    expect(formatDayLabel(iso(2026, 12, 2, 0, 0), now)).toBe("Вчора");
  });

  it("handles yesterday across a month and a year boundary", () => {
    expect(formatDayLabel(iso(2026, 11, 30), local(2026, 12, 1))).toBe("Вчора");
    expect(formatDayLabel(iso(2025, 12, 31), local(2026, 1, 1))).toBe("Вчора");
  });

  it("shows day + month (genitive) within the current year", () => {
    expect(formatDayLabel(iso(2026, 3, 12), now)).toBe("12 березня");
    expect(formatDayLabel(iso(2026, 12, 1), now)).toBe("1 грудня");
  });

  it("adds the year (without ' р.') for other years", () => {
    expect(formatDayLabel(iso(2025, 3, 12), now)).toBe("12 березня 2025");
    expect(formatDayLabel(iso(2025, 12, 31), local(2026, 1, 2))).toBe("31 грудня 2025");
  });

  it("is not thrown off by DST transitions", () => {
    // last Sunday of March / October - DST switches in most of Europe
    expect(formatDayLabel(iso(2026, 3, 28, 23, 30), local(2026, 3, 29, 23, 30))).toBe("Вчора");
    expect(formatDayLabel(iso(2026, 10, 24, 0, 30), local(2026, 10, 25, 23, 30))).toBe("Вчора");
  });
});

describe("groupByDay", () => {
  it("returns no groups for no messages", () => {
    expect(groupByDay([])).toEqual([]);
  });

  it("splits consecutive messages by local calendar day", () => {
    const msgs = [
      { id: "a", createdAt: iso(2026, 3, 11, 23, 58) },
      { id: "b", createdAt: iso(2026, 3, 12, 0, 1) },
      { id: "c", createdAt: iso(2026, 3, 12, 18, 0) },
      { id: "d", createdAt: iso(2026, 3, 14, 9, 0) },
    ];
    const groups = groupByDay(msgs);
    expect(groups.map((g) => g.key)).toEqual(["2026-03-11", "2026-03-12", "2026-03-14"]);
    expect(groups.map((g) => g.items.map((m) => m.id))).toEqual([["a"], ["b", "c"], ["d"]]);
    expect(groups[1].date).toBe(msgs[1].createdAt);
  });
});

describe("findFirstUnreadIndex", () => {
  const me = "me";
  const msgs = [
    { createdAt: iso(2026, 3, 12, 10, 0), sender: { id: "bob" } },
    { createdAt: iso(2026, 3, 12, 11, 0), sender: { id: me } },
    { createdAt: iso(2026, 3, 12, 12, 0), sender: { id: "bob" } },
    { createdAt: iso(2026, 3, 12, 13, 0), sender: { id: "ann" } },
  ];

  it("finds the first message from someone else after the read marker", () => {
    expect(findFirstUnreadIndex(msgs, iso(2026, 3, 12, 10, 30), me)).toBe(2);
    expect(findFirstUnreadIndex(msgs, iso(2026, 3, 12, 9, 0), me)).toBe(0);
  });

  it("skips my own messages", () => {
    expect(findFirstUnreadIndex(msgs, iso(2026, 3, 12, 10, 0), me)).toBe(2);
  });

  it("returns -1 when everything is read or there is no marker", () => {
    expect(findFirstUnreadIndex(msgs, iso(2026, 3, 12, 13, 0), me)).toBe(-1);
    expect(findFirstUnreadIndex(msgs, null, me)).toBe(-1);
    expect(findFirstUnreadIndex(msgs, iso(2026, 3, 12, 9, 0), undefined)).toBe(-1);
    expect(findFirstUnreadIndex(msgs, "not a date", me)).toBe(-1);
  });
});
