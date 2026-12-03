import { TIER_META, parseTier } from "../constants";
import type { PremiumTier } from "../types";

interface AvatarProps {
  name: string;
  color: string;
  photoUrl?: string | null;
  size?: number;
  isPremium?: boolean;
  /** Subscription level - "max" gets a diamond badge and a cyan ring */
  tier?: PremiumTier | null;
  /** Show an emoji instead of initials/photo (e.g. 🔖 for Saved messages) */
  icon?: string;
}

export default function Avatar({ name, color, photoUrl, size = 44, isPremium, tier: rawTier, icon }: AvatarProps) {
  // memberProfiles copies stored in chats can still carry a removed tier name
  const tier = rawTier ? parseTier(rawTier) : null;
  // chat/profile names come from Firestore: never assume a string
  const safeName = typeof name === "string" ? name : "";
  const initials = safeName
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? "")
    .join("");

  const ringPad = isPremium ? Math.max(2, Math.round(size * 0.06)) : 0;

  return (
    <div
      className={`avatar-wrap ${isPremium ? "avatar-wrap-premium" : ""} ${isPremium && tier && tier !== "premium" ? `avatar-wrap-${tier}` : ""}`}
      style={{ width: size + ringPad * 2, height: size + ringPad * 2, padding: ringPad }}
    >
      {icon ? (
        <div className="avatar" style={{ backgroundColor: color, width: size, height: size, fontSize: size * 0.48 }}>
          {icon}
        </div>
      ) : photoUrl ? (
        <img className="avatar avatar-photo" src={photoUrl} alt={safeName} style={{ width: size, height: size }} />
      ) : (
        <div className="avatar" style={{ backgroundColor: color, width: size, height: size, fontSize: size * 0.4 }}>
          {initials || "?"}
        </div>
      )}
      {isPremium && <span className="avatar-premium-badge">{tier ? TIER_META[tier].icon : "⭐"}</span>}
    </div>
  );
}
