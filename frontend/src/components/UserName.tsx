interface Props {
  name: string;
  /** premium emoji status shown after the name */
  emoji?: string | null;
  /** premium name color */
  color?: string | null;
  className?: string;
}

/** A display name with its optional premium cosmetics (color + emoji). */
export default function UserName({ name, emoji, color, className }: Props) {
  // these come from Firestore profiles / chat docs: render only real strings
  // (an object as a React child would crash the whole subtree)
  const safeName = typeof name === "string" ? name : "";
  const safeEmoji = typeof emoji === "string" ? emoji : null;
  const safeColor = typeof color === "string" ? color : null;
  return (
    <span className={className} style={safeColor ? { color: safeColor } : undefined}>
      {safeName}
      {safeEmoji && <span className="status-emoji">{safeEmoji}</span>}
    </span>
  );
}
