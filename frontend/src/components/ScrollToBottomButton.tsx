import { ChevronDown } from "lucide-react";

interface Props {
  /** new messages that arrived while scrolled up; 0 hides the badge */
  count: number;
  onClick: () => void;
}

export default function ScrollToBottomButton({ count, onClick }: Props) {
  const label = count > 0 ? `До нових повідомлень (${count})` : "До останнього повідомлення";
  return (
    <button type="button" className="scroll-bottom-btn" onClick={onClick} aria-label={label} title={label}>
      <ChevronDown size={24} />
      {count > 0 && <span className="scroll-bottom-badge">{count > 99 ? "99+" : count}</span>}
    </button>
  );
}
