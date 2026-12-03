import { describe, expect, it, vi } from "vitest";
import { createExclusivePlayback } from "./exclusivePlayback";

describe("createExclusivePlayback", () => {
  it("starting one player pauses the previous one", () => {
    const reg = createExclusivePlayback<{ pause: () => void }>();
    const a = { pause: vi.fn() };
    const b = { pause: vi.fn() };
    reg.claim(a);
    reg.claim(a);
    expect(a.pause).not.toHaveBeenCalled();
    reg.claim(b);
    expect(a.pause).toHaveBeenCalledTimes(1);
    expect(b.pause).not.toHaveBeenCalled();
    expect(reg.current()).toBe(b);
  });
  it("release forgets only the current player", () => {
    const reg = createExclusivePlayback<{ pause: () => void }>();
    const a = { pause: vi.fn() };
    const b = { pause: vi.fn() };
    reg.claim(a);
    reg.release(b);
    expect(reg.current()).toBe(a);
    reg.release(a);
    expect(reg.current()).toBeNull();
    reg.claim(b);
    expect(a.pause).not.toHaveBeenCalled();
  });
});
