import {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  BarChart3,
  Check,
  CheckCheck,
  Clock,
  Copy,
  Image as ImageIcon,
  ListChecks,
  Mic,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Reply,
  Flag,
  Forward as ForwardIcon,
  SmilePlus,
  Trash2,
  X,
} from "lucide-react";
import { MAX_MESSAGE_LENGTH, REACTIONS_FREE, REACTIONS_PREMIUM } from "../constants";
import { ChatMessage } from "../types";
import { renderFormatted } from "../utils/format";
import "../styles/bubble.css";
import { messageStatus } from "../utils/messageStatus";
import UserName from "./UserName";
import MentionLink from "./MentionLink";
import VoicePlayer from "./VoicePlayer";
import { VOICE_LABEL, replyQuoteDisplay } from "../utils/messagePreview";

interface Props {
  message: ChatMessage;
  isOwn: boolean;
  showSender: boolean;
  canDelete: boolean;
  onDelete: (messageId: string) => void;
  myUid?: string;
  isPremium?: boolean;
  onReact?: (message: ChatMessage, emoji: string) => void;
  /** Direct chats: when the other person last read - drives ✓ / ✓✓ on my messages */
  peerReadAt?: string | null;
  /** Direct chats: when the other person's client last received a message - drives grey ✓✓ */
  peerDeliveredAt?: string | null;
  onReply?: (message: ChatMessage) => void;
  onEdit?: (message: ChatMessage, text: string) => void;
  onForward?: (message: ChatMessage) => void;
  /** scroll to a quoted message */
  onJump?: (messageId: string) => void;
  highlight?: boolean;
  onVote?: (message: ChatMessage, optionIndex: number) => void;
  /** whether the pin/unpin action is allowed here (DM: anyone, group/channel: admins) */
  canPin?: boolean;
  isPinned?: boolean;
  onPin?: (message: ChatMessage) => void;
  onUnpin?: () => void;
  /** report this (someone else's) message */
  onReport?: (message: ChatMessage) => void;
  /** a @username in the text was clicked and resolved to this user id */
  onMentionOpen?: (uid: string) => void;
  /** a @username in the text belongs to nobody */
  onMentionMissing?: (username: string) => void;
  /** multi-select is on: a tap toggles this message instead of acting on it */
  selectionMode?: boolean;
  selected?: boolean;
  onToggleSelect?: (message: ChatMessage) => void;
  /** "Вибрати" in the menu: start multi-select with this message */
  onSelect?: (message: ChatMessage) => void;
  /** visual grouping: the previous / next message is from the same sender,
   * so the bubbles stack tightly and only the last one keeps its tail */
  joinPrev?: boolean;
  joinNext?: boolean;
}

/** Swipe distance (px) that triggers reply, and the max visual pull. */
const SWIPE_THRESHOLD = 60;
const SWIPE_MAX = 110;
/** Movement (px) before we decide whether a gesture is horizontal or a scroll. */
const SWIPE_SLOP = 10;

type SwipeState = {
  pointerId: number;
  x0: number;
  y0: number;
  mode: "pending" | "swipe" | "off";
  armed: boolean;
};

/** Selectors whose double-click keeps its native meaning (no quick reaction). */
const NO_QUICK_REACT = "button, a, input, textarea, img, pre, code, .fmt-spoiler, .poll, .voice-player, .message-menu, .reaction-picker";

function formatTime(iso: string) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString("uk-UA", { hour: "2-digit", minute: "2-digit" });
}

/** Message fields come straight from Firestore and are untrusted: anything
 * that isn't a string renders as nothing instead of crashing the bubble. */
const asText = (v: unknown): string => (typeof v === "string" ? v : "");

/** emoji -> uids, keeping only well-formed, non-empty entries. */
function reactionEntries(reactions: unknown): [string, string[]][] {
  if (!reactions || typeof reactions !== "object") return [];
  return Object.entries(reactions as Record<string, unknown>).filter(
    (e): e is [string, string[]] => Array.isArray(e[1]) && e[1].length > 0
  );
}

/** Memoised: a chat re-renders on every keystroke in search, typing
 * indicator, scroll-button toggle... - ChatWindow passes stable callbacks
 * (useStableCallback) so unchanged bubbles skip re-rendering entirely. */
export default memo(MessageBubble);

function MessageBubble({
  message,
  isOwn,
  showSender,
  canDelete,
  onDelete,
  myUid,
  isPremium,
  onReact,
  peerReadAt,
  peerDeliveredAt,
  onReply,
  onEdit,
  onForward,
  onJump,
  highlight,
  onVote,
  canPin,
  isPinned,
  onPin,
  onUnpin,
  onReport,
  onMentionOpen,
  onMentionMissing,
  selectionMode = false,
  selected = false,
  onToggleSelect,
  onSelect,
  joinPrev = false,
  joinNext = false,
}: Props) {
  const [confirming, setConfirming] = useState(false);
  const [picking, setPicking] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(() => asText(message.content));
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [swipeActive, setSwipeActive] = useState(false);
  const [burst, setBurst] = useState<string | null>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const replyIconRef = useRef<HTMLDivElement>(null);
  const swipeRef = useRef<SwipeState | null>(null);
  const suppressClickRef = useRef(false);
  const lastPointerTypeRef = useRef<string>("mouse");
  const reactions = reactionEntries(message.reactions);
  const content = asText(message.content);
  const isTextLike = message.type !== "image" && message.type !== "voice" && !(message.type === "poll" && message.poll);
  // Parsing the formatting is the costly part of a bubble - only redo it
  // when the text itself (or the mention handlers) change.
  const formatted = useMemo(
    () =>
      isTextLike
        ? renderFormatted(content, (token, key) => (
            <MentionLink key={key} token={token} onOpen={onMentionOpen} onMissing={onMentionMissing} />
          ))
        : null,
    [isTextLike, content, onMentionOpen, onMentionMissing]
  );
  // swipe-to-reply and double-click reactions are off while selecting
  const canSwipe = !!onReply && !editing && !selectionMode;

  // entering multi-select closes this bubble's open menu / picker
  useEffect(() => {
    if (!selectionMode) return;
    setMenuOpen(false);
    setPicking(false);
    setConfirming(false);
  }, [selectionMode]);

  // ---- swipe-to-reply (touch only; mouse/pen keep text selection intact) ----
  function applySwipe(dx: number) {
    const pull = Math.min(0, dx);
    const dist = -pull;
    const shown = dist <= SWIPE_THRESHOLD ? dist : Math.min(SWIPE_MAX, SWIPE_THRESHOLD + (dist - SWIPE_THRESHOLD) * 0.35);
    if (bubbleRef.current) bubbleRef.current.style.transform = shown ? `translateX(${-shown}px)` : "";
    const icon = replyIconRef.current;
    if (icon) {
      const p = Math.min(1, dist / SWIPE_THRESHOLD);
      icon.style.opacity = String(p);
      icon.style.transform = `translateY(-50%) scale(${0.5 + p * 0.5})`;
      icon.classList.toggle("armed", dist >= SWIPE_THRESHOLD);
    }
  }

  function endSwipe(commit: boolean) {
    const st = swipeRef.current;
    swipeRef.current = null;
    if (!st || st.mode !== "swipe") return;
    suppressClickRef.current = true;
    const el = bubbleRef.current;
    if (el) {
      el.classList.remove("swiping");
      el.classList.add("swipe-release");
    }
    applySwipe(0);
    window.setTimeout(() => {
      el?.classList.remove("swipe-release");
      setSwipeActive(false);
      suppressClickRef.current = false;
    }, 260);
    if (commit && st.armed) onReply?.(message);
  }

  /** React events bubble through portals: the photo viewer is portalled
   * out of the bubble, yet its pointer events would still reach these
   * handlers (swiping through photos replied to the message). Only events
   * from the bubble's real DOM subtree count. */
  function fromBubble(e: { currentTarget: Element; target: EventTarget }): boolean {
    return e.target instanceof Node && e.currentTarget.contains(e.target);
  }

  function onPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (!fromBubble(e)) return;
    lastPointerTypeRef.current = e.pointerType;
    if (e.pointerType !== "touch" || !canSwipe) return;
    // code blocks keep their native horizontal scroll, the voice seek bar its drag
    if (e.target instanceof Element && e.target.closest(".fmt-pre, .voice-progress")) return;
    if (swipeRef.current) {
      // second finger: abandon the gesture (pinch etc.)
      endSwipe(false);
      return;
    }
    swipeRef.current = { pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, mode: "pending", armed: false };
  }

  function onPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const st = swipeRef.current;
    if (!st || st.pointerId !== e.pointerId || st.mode === "off") return;
    const dx = e.clientX - st.x0;
    const dy = e.clientY - st.y0;
    if (st.mode === "pending") {
      if (Math.abs(dx) < SWIPE_SLOP && Math.abs(dy) < SWIPE_SLOP) return;
      // mostly-vertical or rightward gestures belong to scrolling / the OS
      if (dx >= 0 || Math.abs(dx) < Math.abs(dy) * 1.5) {
        st.mode = "off";
        return;
      }
      st.mode = "swipe";
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        /* pointer already gone */
      }
      bubbleRef.current?.classList.add("swiping");
      setSwipeActive(true);
    }
    const armed = -dx >= SWIPE_THRESHOLD;
    if (armed && !st.armed) {
      try {
        navigator.vibrate?.(10);
      } catch {
        /* vibration blocked */
      }
    }
    st.armed = armed;
    applySwipe(dx);
  }

  function onPointerUp(e: ReactPointerEvent<HTMLDivElement>) {
    if (swipeRef.current?.pointerId !== e.pointerId) return;
    endSwipe(true);
  }

  function onPointerCancel(e: ReactPointerEvent<HTMLDivElement>) {
    if (swipeRef.current?.pointerId !== e.pointerId) return;
    endSwipe(false);
  }

  // ---- double-click = quick reaction (desktop) ----
  function onDoubleClick(e: ReactMouseEvent<HTMLDivElement>) {
    if (!onReact || editing || selectionMode || lastPointerTypeRef.current === "touch" || !fromBubble(e)) return;
    if (message.type === "poll") return;
    if (e.target instanceof Element && e.target.closest(NO_QUICK_REACT)) return;
    const emoji = REACTIONS_FREE[0];
    // the double-click also selected a word - drop that selection
    window.getSelection()?.removeAllRanges();
    const alreadyMine = !!myUid && reactions.some(([em, uids]) => em === emoji && uids.includes(myUid));
    onReact(message, emoji);
    if (!alreadyMine) {
      setBurst(emoji);
      window.setTimeout(() => setBurst(null), 700);
    }
  }

  function onDeleteClick() {
    if (!confirming) {
      setConfirming(true);
      setTimeout(() => setConfirming(false), 3000);
      return;
    }
    onDelete(message.id);
  }

  // While selecting, the whole row is one big checkbox: the capture
  // handler swallows the click before buttons/links/players inside react.
  function onRowClickCapture(e: ReactMouseEvent<HTMLDivElement>) {
    if (!selectionMode) return;
    e.preventDefault();
    e.stopPropagation();
    onToggleSelect?.(message);
  }

  function onRowKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (!selectionMode || e.target !== e.currentTarget) return;
    if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      onToggleSelect?.(message);
    }
  }

  const showActions = !selectionMode;

  return (
    <div
      id={`msg-${message.id}`}
      className={`message-row ${isOwn ? "own" : ""} ${highlight ? "highlight" : ""} ${canSwipe ? "swipe-enabled" : ""}${selectionMode ? " selecting" : ""}${selected ? " selected" : ""}${joinPrev ? " join-prev" : ""}${joinNext ? " join-next" : ""}`}
      onClickCapture={selectionMode ? onRowClickCapture : undefined}
      onKeyDown={selectionMode ? onRowKeyDown : undefined}
      role={selectionMode ? "checkbox" : undefined}
      aria-checked={selectionMode ? selected : undefined}
      aria-label={selectionMode ? `Вибрати повідомлення від ${asText(message.sender?.displayName)}` : undefined}
      tabIndex={selectionMode ? 0 : undefined}
    >
      {selectionMode && (
        <span className={`select-check${selected ? " on" : ""}`} aria-hidden="true">
          {selected && <Check size={14} strokeWidth={3} />}
        </span>
      )}
      {swipeActive && (
        <div className="swipe-reply-icon" ref={replyIconRef} aria-hidden="true">
          <Reply size={18} />
        </div>
      )}
      <div
        ref={bubbleRef}
        className="message-bubble"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onClickCapture={(e) => {
          // a finished swipe must not also "click" whatever was under the finger
          if (suppressClickRef.current) {
            e.preventDefault();
            e.stopPropagation();
          }
        }}
        onDoubleClick={onDoubleClick}
      >
        {burst && (
          <span className="quick-react-burst" aria-hidden="true">
            {burst}
          </span>
        )}
        {showSender && !isOwn && (
          <div className="message-sender" style={{ color: asText(message.sender.nameColor) || asText(message.sender.avatarColor) || undefined }}>
            <UserName name={message.sender.displayName} emoji={message.sender.emojiStatus} />
          </div>
        )}
        {asText(message.forwardedFrom) && <div className="message-forwarded">↪ Переслано від {asText(message.forwardedFrom)}</div>}
        {message.replyTo && typeof message.replyTo === "object" && (
          <button type="button" className="message-quote" onClick={() => onJump?.(asText(message.replyTo!.id))}>
            <span className="message-quote-name">{asText(message.replyTo.name)}</span>
            <span className="message-quote-text">
              {message.replyTo.type === "image" ? (
                <>
                  <ImageIcon size={13} className="inline-icon" /> Фото
                </>
              ) : message.replyTo.type === "voice" ? (
                <>
                  <Mic size={13} className="inline-icon" /> {VOICE_LABEL}
                </>
              ) : message.replyTo.type === "poll" ? (
                <>
                  <BarChart3 size={13} className="inline-icon" /> {asText(message.replyTo.text)}
                </>
              ) : (
                replyQuoteDisplay(message.replyTo.text)
              )}
            </span>
          </button>
        )}
        {isPinned && (
          <div className="message-pinned-tag">
            <Pin size={11} className="inline-icon" /> Закріплено
          </div>
        )}
        {message.type === "image" ? (
          <>
            <img
              className="message-image"
              src={content}
              alt="Фото"
              loading="lazy"
              onClick={() => setLightboxOpen(true)}
            />
            {lightboxOpen &&
              createPortal(
                <div className="lightbox-overlay" role="dialog" aria-modal="true" aria-label="Перегляд фото" onClick={() => setLightboxOpen(false)}>
                  <button
                    type="button"
                    className="lightbox-close"
                    onClick={() => setLightboxOpen(false)}
                    aria-label="Закрити"
                  >
                    <X size={26} />
                  </button>
                  <img
                    className="lightbox-image"
                    src={content}
                    alt=""
                    onClick={(e) => e.stopPropagation()}
                  />
                </div>,
                document.body
              )}
          </>
        ) : message.type === "voice" ? (
          <VoicePlayer src={content} duration={typeof message.duration === "number" ? message.duration : null} />
        ) : message.type === "poll" && message.poll ? (
          <PollView poll={message.poll} myUid={myUid} onVote={(idx) => onVote?.(message, idx)} />
        ) : editing ? (
          <form
            className="message-edit"
            onSubmit={(e) => {
              e.preventDefault();
              const text = draft.trim();
              if (text && text !== content) onEdit?.(message, text);
              setEditing(false);
            }}
          >
            <textarea
              aria-label="Редагувати повідомлення"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                // Escape cancels the edit (and only the edit: preventDefault
                // tells the chat's own Escape handler to leave the reply alone)
                if (e.key === "Escape" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  setEditing(false);
                }
              }}
              rows={2}
              maxLength={MAX_MESSAGE_LENGTH}
              autoFocus
            />
            <div className="message-edit-actions">
              <button type="submit" className="btn-primary">Зберегти</button>
              <button type="button" className="btn-ghost" onClick={() => setEditing(false)}>Скасувати</button>
            </div>
          </form>
        ) : (
          <div className="message-content">
            {formatted}
            {message.editedAt && <span className="message-edited"> (ред.)</span>}
          </div>
        )}
        {reactions.length > 0 && (
          <div className="message-reactions">
            {reactions.map(([emoji, uids]) => (
              <button
                type="button"
                key={emoji}
                className={`reaction-chip ${myUid && uids.includes(myUid) ? "mine" : ""}`}
                onClick={() => onReact?.(message, emoji)}
                aria-label={`Реакція ${emoji}: ${uids.length}`}
              >
                {emoji} <span>{uids.length}</span>
              </button>
            ))}
          </div>
        )}
        <div className="message-time">
          {formatTime(message.createdAt)}
          {isOwn && peerReadAt !== undefined && <MessageTicks message={message} peerReadAt={peerReadAt} peerDeliveredAt={peerDeliveredAt} />}
        </div>
        {showActions && onReact && (
          <button type="button" className="message-react-btn" onClick={() => { setPicking((v) => !v); setMenuOpen(false); }} title="Реакція" aria-label="Додати реакцію">
            <SmilePlus size={14} />
          </button>
        )}
        {showActions && (onReply || onForward || onEdit || canPin || onSelect || (onReport && !isOwn)) && (
          <button type="button" className="message-react-btn message-more-btn" onClick={() => { setMenuOpen((v) => !v); setPicking(false); }} title="Дії" aria-label="Дії з повідомленням">
            <MoreHorizontal size={14} />
          </button>
        )}
        {showActions && menuOpen && (
          <div className={`message-menu ${isOwn ? "own" : ""}`}>
            {onReply && (
              <button type="button" onClick={() => { setMenuOpen(false); onReply(message); }}>
                <Reply size={15} /> Відповісти
              </button>
            )}
            {onEdit && isOwn && message.type === "text" && (
              <button type="button" onClick={() => { setMenuOpen(false); setDraft(content); setEditing(true); }}>
                <Pencil size={15} /> Редагувати
              </button>
            )}
            {onForward && (
              <button type="button" onClick={() => { setMenuOpen(false); onForward(message); }}>
                <ForwardIcon size={15} /> Переслати
              </button>
            )}
            {canPin && !isPinned && onPin && (
              <button type="button" onClick={() => { setMenuOpen(false); onPin(message); }}>
                <Pin size={15} /> Закріпити
              </button>
            )}
            {canPin && isPinned && onUnpin && (
              <button type="button" onClick={() => { setMenuOpen(false); onUnpin(); }}>
                <PinOff size={15} /> Відкріпити
              </button>
            )}
            {onReport && !isOwn && (
              <button type="button" onClick={() => { setMenuOpen(false); onReport(message); }}>
                <Flag size={15} /> Поскаржитись
              </button>
            )}
            {message.type === "text" && (
              <button type="button" onClick={() => { setMenuOpen(false); navigator.clipboard?.writeText(content).catch(() => {}); }}>
                <Copy size={15} /> Копіювати
              </button>
            )}
            {onSelect && (
              <button type="button" onClick={() => { setMenuOpen(false); setPicking(false); onSelect(message); }}>
                <ListChecks size={15} /> Вибрати
              </button>
            )}
          </div>
        )}
        {showActions && picking && onReact && (
          <div className={`reaction-picker ${isOwn ? "own" : ""}`}>
            <div className="reaction-picker-row">
              {REACTIONS_FREE.map((e) => (
                <button
                  type="button"
                  key={e}
                  onClick={() => {
                    setPicking(false);
                    onReact(message, e);
                  }}
                >
                  {e}
                </button>
              ))}
            </div>
            <div className="reaction-picker-row">
              {REACTIONS_PREMIUM.map((e) => (
                <button
                  type="button"
                  key={e}
                  className={isPremium ? "" : "locked"}
                  title={isPremium ? undefined : "Потрібен преміум ⭐"}
                  onClick={() => {
                    setPicking(false);
                    onReact(message, e);
                  }}
                >
                  {e}
                </button>
              ))}
            </div>
          </div>
        )}
        {showActions && canDelete && (
          <button
            type="button"
            className={`message-delete-btn ${confirming ? "confirming" : ""}`}
            onClick={onDeleteClick}
            title={confirming ? "Натисни ще раз, щоб підтвердити" : "Видалити повідомлення"}
          >
            {confirming ? "Точно?" : <Trash2 size={13} />}
          </button>
        )}
      </div>
    </div>
  );
}

function MessageTicks({ message, peerReadAt, peerDeliveredAt }: { message: ChatMessage; peerReadAt: string | null; peerDeliveredAt?: string | null }) {
  const status = messageStatus({ pending: !!message.pending, createdAt: message.createdAt, peerReadAt, peerDeliveredAt });
  const label = { pending: "Надсилається", sent: "Надіслано", delivered: "Доставлено", read: "Прочитано" }[status];
  return (
    <span className={`message-ticks ${status}`} title={label} aria-label={label}>
      {status === "pending" ? <Clock size={13} /> : status === "sent" ? <Check size={14} /> : <CheckCheck size={14} />}
    </span>
  );
}

function PollView({ poll, myUid, onVote }: { poll: NonNullable<ChatMessage["poll"]>; myUid?: string; onVote: (optionIndex: number) => void }) {
  // untrusted shape: options must be an array, each vote list an array
  const options = Array.isArray(poll.options) ? poll.options : [];
  const votes = poll.votes && typeof poll.votes === "object" ? (poll.votes as Record<string, unknown>) : {};
  const votersOf = (i: number): unknown[] => {
    const v = votes[String(i)];
    return Array.isArray(v) ? v : [];
  };
  const counts = options.map((_, i) => votersOf(i).length);
  const total = counts.reduce((a, b) => a + b, 0);
  const myIndex = options.findIndex((_, i) => !!myUid && votersOf(i).includes(myUid));

  return (
    <div className="poll">
      <div className="poll-question">
        <BarChart3 size={15} className="inline-icon" /> {asText(poll.question)}
      </div>
      {options.map((option, i) => {
        const pct = total > 0 ? Math.round((counts[i] / total) * 100) : 0;
        const mine = i === myIndex;
        return (
          <button type="button" key={i} className={`poll-option ${mine ? "mine" : ""}`} onClick={() => onVote(i)}>
            <div className="poll-option-bar" style={{ width: `${pct}%` }} />
            <span className="poll-option-label">{mine ? "✓ " : ""}{asText(option)}</span>
            <span className="poll-option-pct">{pct}%</span>
          </button>
        );
      })}
      <div className="poll-total">{total === 0 ? "Ще немає голосів" : `${total} ${total === 1 ? "голос" : "голосів"}`}</div>
    </div>
  );
}
