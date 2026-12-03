import { describe, expect, it } from "vitest";
import { MAX_PHOTO_DATA_URL_CHARS, PHOTO_SOFT_BUDGET_CHARS, chooseEncoding, isWebpDataUrl, messagePhotoPlan, scaledSize } from "./image";

describe("scaledSize", () => {
  it("fits the longer side and never upscales", () => {
    expect(scaledSize(4000, 3000, 1280)).toEqual({ w: 1280, h: 960 });
    expect(scaledSize(3000, 4000, 1280)).toEqual({ w: 960, h: 1280 });
    expect(scaledSize(800, 600, 1280)).toEqual({ w: 800, h: 600 });
    expect(scaledSize(5000, 2, 100)).toEqual({ w: 100, h: 1 });
  });
});

describe("messagePhotoPlan", () => {
  it("starts big for WebP and a bit smaller (higher quality) for JPEG, then steps down", () => {
    for (const webp of [true, false]) {
      const plan = messagePhotoPlan(webp);
      expect(plan.length).toBeGreaterThan(1);
      for (let i = 1; i < plan.length; i++) {
        expect(plan[i].maxDim).toBeLessThanOrEqual(plan[i - 1].maxDim);
        expect(plan[i].quality).toBeLessThan(plan[i - 1].quality);
      }
      for (const a of plan) {
        expect(a.quality).toBeGreaterThanOrEqual(0.4);
        expect(a.quality).toBeLessThanOrEqual(0.8);
      }
    }
    expect(messagePhotoPlan(true)[0]).toEqual({ maxDim: 1280, quality: 0.6 });
    expect(messagePhotoPlan(false)[0].maxDim).toBeLessThan(messagePhotoPlan(true)[0].maxDim);
  });
  it("soft budget is well under the hard guard", () => {
    expect(PHOTO_SOFT_BUDGET_CHARS).toBeLessThan(MAX_PHOTO_DATA_URL_CHARS);
  });
});

describe("chooseEncoding", () => {
  const plan = [
    { maxDim: 1280, quality: 0.6 },
    { maxDim: 1080, quality: 0.5 },
    { maxDim: 900, quality: 0.4 },
  ];
  it("stops at the first attempt within budget", () => {
    const tried: number[] = [];
    const url = chooseEncoding(plan, (a) => (tried.push(a.maxDim), "x".repeat(a.maxDim)), 1100);
    expect(url).toHaveLength(1080);
    expect(tried).toEqual([1280, 1080]);
  });
  it("falls back to the smallest result when nothing fits", () => {
    const sizes = [5000, 3000, 4000];
    let i = 0;
    expect(chooseEncoding(plan, () => "x".repeat(sizes[i++]), 100)).toHaveLength(3000);
  });
  it("throws on an empty plan", () => {
    expect(() => chooseEncoding([], () => "", 1)).toThrow();
  });
});

describe("isWebpDataUrl", () => {
  it("detects when the canvas really produced WebP (Safari returns PNG)", () => {
    expect(isWebpDataUrl("data:image/webp;base64,UklG")).toBe(true);
    expect(isWebpDataUrl("data:image/png;base64,iVBO")).toBe(false);
  });
});
