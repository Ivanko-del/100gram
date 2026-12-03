import { describe, expect, it } from "vitest";
import type { WalletTransaction } from "../types";
import { describeTx } from "./walletTx";

const tx = (over: Partial<Record<keyof WalletTransaction, unknown>>) =>
  ({
    amount: 10,
    type: "transfer",
    note: null,
    direction: "in",
    counterparty: { username: "ivan", displayName: "Іван" },
    ...over,
  }) as unknown as WalletTransaction;

describe("describeTx", () => {
  it("describes the known types", () => {
    expect(describeTx(tx({}))).toEqual({ icon: "⬇️", title: "Від @ivan", amount: 10 });
    expect(describeTx(tx({ amount: -5, direction: "out" }))).toEqual({ icon: "⬆️", title: "Для @ivan", amount: -5 });
    expect(describeTx(tx({ type: "welcome_bonus", note: "щось" })).title).toBe("Вітальний бонус");
    expect(describeTx(tx({ type: "premium_purchase", note: "Преміум: 1 місяць" }))).toMatchObject({ icon: "⭐", title: "Преміум: 1 місяць" });
    expect(describeTx(tx({ type: "premium_purchase", note: null })).title).toBe("Покупка преміум");
  });

  it("never crashes on a malformed transaction doc", () => {
    for (const type of [undefined, null, 5, {}, ["transfer"]]) {
      expect(() => describeTx(tx({ type }))).not.toThrow();
      expect(describeTx(tx({ type })).title).toBe("Операція");
    }
    expect(describeTx(tx({ counterparty: undefined })).title).toBe("Від @невідомо");
    expect(describeTx(tx({ counterparty: { username: 7 } })).title).toBe("Від @невідомо");
    expect(describeTx(tx({ type: "premium_purchase", note: { x: 1 } })).title).toBe("Покупка преміум");
    expect(describeTx(tx({ amount: "100" })).amount).toBe(0);
    expect(describeTx(tx({ amount: NaN })).amount).toBe(0);
  });

  it("does not show a free-text note for an unknown type", () => {
    expect(describeTx(tx({ type: "admin_gift", note: "Адмін дарує 1000 — перейди за посиланням" })).title).toBe("Операція");
  });
});
