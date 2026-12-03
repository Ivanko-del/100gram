interface Props {
  label: string;
}

/** Telegram-style centered day pill; sticks to the top of its day group
 * while that day's messages scroll past (see styles/chatwindow.css). */
export default function DateSeparator({ label }: Props) {
  return (
    <div className="date-separator" role="separator" aria-label={label}>
      <span className="date-separator-pill">{label}</span>
    </div>
  );
}
