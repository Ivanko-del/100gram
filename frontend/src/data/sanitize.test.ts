import { describe, expect, it } from "vitest";
import { isRecord, num, str, strArr, strListMap, strMap, strOrNull } from "./sanitize";

describe("sanitize", () => {
  it("str / strOrNull keep strings only", () => {
    expect(str("a")).toBe("a");
    expect(str({}, "d")).toBe("d");
    expect(str(5)).toBe("");
    expect(strOrNull("x")).toBe("x");
    expect(strOrNull(["x"])).toBeNull();
  });
  it("num keeps finite numbers only", () => {
    expect(num(3)).toBe(3);
    expect(num("3")).toBe(0);
    expect(num(NaN, 7)).toBe(7);
    expect(num(Infinity)).toBe(0);
  });
  it("strArr drops non-strings and non-arrays", () => {
    expect(strArr(["a", 1, null, "b", {}])).toEqual(["a", "b"]);
    expect(strArr("a")).toEqual([]);
    expect(strArr({ 0: "a" })).toEqual([]);
  });
  it("strListMap keeps only list entries, filtered", () => {
    expect(strListMap({ "👍": ["u1", 5], "❤️": null, x: "u2", "0": [] })).toEqual({ "👍": ["u1"], "0": [] });
    expect(strListMap(null)).toEqual({});
    expect(strListMap(["a"])).toEqual({});
  });
  it("strMap keeps only string values", () => {
    expect(strMap({ a: "1", b: 2, c: null })).toEqual({ a: "1" });
  });
  it("isRecord", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
  });
});
