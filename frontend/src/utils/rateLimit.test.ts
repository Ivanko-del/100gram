import { describe, expect, it } from "vitest";
import { SEND_RATE_MAX, SEND_RATE_WINDOW_MS, takeSendSlot } from "./rateLimit";

describe("takeSendSlot", () => {
  it("allows up to SEND_RATE_MAX sends in the window, then refuses", () => {
    let sent: number[] = [];
    for (let i = 0; i < SEND_RATE_MAX; i++) {
      const next = takeSendSlot(sent, 1000 + i);
      expect(next).not.toBeNull();
      sent = next!;
    }
    expect(takeSendSlot(sent, 1000 + SEND_RATE_MAX)).toBeNull();
  });

  it("does not record a refused send", () => {
    const sent = Array.from({ length: SEND_RATE_MAX }, (_, i) => i);
    expect(takeSendSlot(sent, 100)).toBeNull();
    expect(sent).toHaveLength(SEND_RATE_MAX);
  });

  it("frees slots once they fall out of the window", () => {
    const sent = Array.from({ length: SEND_RATE_MAX }, () => 0);
    expect(takeSendSlot(sent, SEND_RATE_WINDOW_MS - 1)).toBeNull();
    expect(takeSendSlot(sent, SEND_RATE_WINDOW_MS)).toEqual([SEND_RATE_WINDOW_MS]);
  });

  it("does not mutate its input", () => {
    const sent = [1, 2];
    takeSendSlot(sent, 3);
    expect(sent).toEqual([1, 2]);
  });
});
