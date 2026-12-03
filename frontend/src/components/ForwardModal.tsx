import { ChatSummary } from "../types";
import Avatar from "./Avatar";
import { messagesWord } from "../utils/selection";

interface Props {
  chats: ChatSummary[];
  onPick: (chat: ChatSummary) => void;
  onClose: () => void;
  /** how many messages are being forwarded (title only) */
  count?: number;
}

/** "Forward to…" - pick a chat to send a copy of one or more messages to. */
export default function ForwardModal({ chats, onPick, onClose, count = 1 }: Props) {
  const title = count > 1 ? `Переслати ${count} ${messagesWord(count)}` : "Переслати повідомлення";
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-card" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>{count > 1 ? `Переслати ${count} ${messagesWord(count)} в…` : "Переслати в…"}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Закрити">
            ✕
          </button>
        </div>
        {chats.length === 0 && <p className="settings-hint">Немає чатів, куди можна переслати.</p>}
        <div className="search-results modal-results" style={{ maxHeight: 340 }}>
          {chats.map((c) => (
            <button type="button" className="chat-list-item" key={c.id} onClick={() => onPick(c)}>
              <Avatar name={c.name} color={c.avatarColor} photoUrl={c.avatarUrl} size={40} icon={c.isSaved ? "🔖" : undefined} />
              <div className="chat-list-item-body">
                <div className="chat-list-item-top">
                  <span className="chat-name">{c.isChannel ? "📢 " : c.isGroup ? "👥 " : ""}{c.name}</span>
                </div>
              </div>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
