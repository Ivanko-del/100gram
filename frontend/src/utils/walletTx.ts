import type { WalletTransaction } from "../types";

/** How one wallet-history row reads: icon, title, amount. */
export interface TxView {
  icon: string;
  title: string;
  /** 0 when the stored amount isn't a finite number (the row hides it) */
  amount: number;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * Wallet history rows come from Firestore and must render whatever is
 * stored there - a transaction doc written by someone else (e.g. a fake
 * incoming transfer) can have a missing/numeric `type`, a non-string note
 * or username. Never call string methods on raw fields, and never show a
 * free-text note for a type we don't know: only our own premium purchases
 * carry a note we wrote ourselves.
 */
export function describeTx(t: Pick<WalletTransaction, "type" | "note" | "direction" | "counterparty" | "amount">): TxView {
  const type = str(t.type);
  const amount = typeof t.amount === "number" && Number.isFinite(t.amount) ? t.amount : 0;
  const username = str(t.counterparty?.username).slice(0, 40) || "невідомо";

  if (type === "transfer") {
    const incoming = t.direction === "in";
    return { icon: incoming ? "⬇️" : "⬆️", title: incoming ? `Від @${username}` : `Для @${username}`, amount };
  }
  if (type === "welcome_bonus") return { icon: "🎁", title: "Вітальний бонус", amount };
  if (type.startsWith("premium_purchase")) {
    return { icon: "⭐", title: str(t.note).slice(0, 120) || "Покупка преміум", amount };
  }
  return { icon: "💳", title: "Операція", amount };
}
