import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowLeft, Copy, Forward as ForwardIcon, Megaphone, Pin, Search, Trash2, Users, VolumeX, X } from "lucide-react";
import {
  type PreviewSource,
  deleteMessage,
  deleteMessages,
  editMessage,
  markChatRead,
  pinMessage,
  sendMessage as sendMessageApi,
  setTyping,
  subscribeMessages,
  subscribeTyping,
  setUserBlocked,
  toggleReaction,
  votePoll,
} from "../data/firestore-api";
import { useAuth } from "../context/AuthContext";
import { REACTIONS_PREMIUM, isStaff, tierLimits } from "../constants";
import { ChatMessage, ChatSummary } from "../types";
import Avatar from "./Avatar";
import UserName from "./UserName";
import ForwardModal from "./ForwardModal";
import { formatLastSeen } from "../utils/lastSeen";
import { isUnread } from "../utils/unread";
import MessageBubble from "./MessageBubble";
import MessageInput from "./MessageInput";
import MembersListModal from "./MembersListModal";
import UserProfileModal from "./UserProfileModal";
import DateSeparator from "./DateSeparator";
import ScrollToBottomButton from "./ScrollToBottomButton";
import { findFirstUnreadIndex, formatDayLabel, groupByDay } from "../utils/dateGroups";
import { messageSummary, replyQuoteText } from "../utils/messagePreview";
import {
  canDeleteAll,
  canDeleteMessage,
  messagesWord,
  orderSelected,
  previewAfterDelete,
  selectionCopyText,
  toggleSelected,
} from "../utils/selection";
import "../styles/chatwindow.css";
import ReportModal from "./ReportModal";
import ErrorBoundary from "./ErrorBoundary";
import { useStableCallback } from "../hooks/useStableCallback";
import { takeSendSlot } from "../utils/rateLimit";
import { draftKeyFor } from "../utils/drafts";

interface Props {
  chat: ChatSummary;
  /** all visible chats, offered as targets when forwarding a message */
  chats?: ChatSummary[];
}

const PAGE_SIZE = 60;
/** within this many px of the bottom counts as "reading the newest" */
const NEAR_BOTTOM_PX = 200;
/** how far the history may be auto-extended to reach the first unread */
const MAX_UNREAD_PAGE = 300;
/** room left above the unread divider for the sticky date pill */
const UNREAD_TOP_GAP = 52;
/** at most this many messages forwarded in one go (each is its own write) */
const MAX_FORWARD = 100;

function toPreviewSource(m: ChatMessage): PreviewSource {
  return { id: m.id, type: m.type, content: m.content, senderId: m.sender.id, createdAt: m.createdAt };
}

/** The reader's read marker, but only while the chat actually has news -
 * captured once per opened chat, before opening it moves the marker. */
function captureReadAt(chat: ChatSummary, myUid: string | undefined): string | null {
  return myUid && isUnread(chat, myUid) ? chat.readBy[myUid] ?? null : null;
}

/** Consecutive messages from one sender, a few minutes apart, are drawn as
 * one visual run (tight spacing, a single tail). Purely cosmetic. */
const RUN_GAP_MS = 5 * 60_000;
function isSameRun(a: ChatMessage | undefined, b: ChatMessage): boolean {
  if (!a || a.sender.id !== b.sender.id) return false;
  const gap = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  return gap >= 0 && gap < RUN_GAP_MS;
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

export default function ChatWindow({ chat, chats = [] }: Props) {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [typingUsers, setTypingUsers] = useState<string[]>([]);
  const [showMembers, setShowMembers] = useState(false);
  const [profileUid, setProfileUid] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [pageSize, setPageSize] = useState(PAGE_SIZE);
  const [replyTo, setReplyTo] = useState<ChatMessage | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  // messages being forwarded (one from the menu, or a multi-select), in chat order
  const [forwardMsgs, setForwardMsgs] = useState<ChatMessage[] | null>(null);
  // multi-select: null = off, otherwise the picked ids (tap order)
  const [selectedIds, setSelectedIds] = useState<string[] | null>(null);
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimer = useRef<number | null>(null);
  const [reportMsg, setReportMsg] = useState<ChatMessage | null>(null);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const highlightTimer = useRef<number | null>(null);
  const sentAt = useRef<number[]>([]);
  // when the "typing" doc was last written (0 = not typing), so we write it
  // every couple of seconds instead of on every keystroke
  const typingSentAt = useRef(0);
  const messageListRef = useRef<HTMLDivElement>(null);
  // true until the freshly-opened chat has landed on its newest message (or
  // its unread divider) - drives an instant jump instead of a smooth-scroll
  const freshOpen = useRef(true);
  // Scroll bookkeeping, updated from the list's scroll events. Read inside
  // the messages layout-effect, i.e. *before* the new content is measured,
  // so "was the reader at the bottom?" isn't skewed by what just arrived.
  const nearBottom = useRef(true);
  const distFromBottom = useRef(0);
  // a programmatic smooth-scroll is in flight: its intermediate scroll
  // events must not be mistaken for the reader scrolling up
  const autoScrollUntil = useRef(0);
  const lastSeen = useRef<{ id: string; createdAt: string } | null>(null);
  // set by "Показати раніше": the message to keep visually in place once
  // the older page is prepended above it
  const olderAnchor = useRef<{ id: string; top: number; at: number } | null>(null);
  const unreadDividerRef = useRef<HTMLDivElement>(null);
  const [newCount, setNewCount] = useState(0);
  const [showJump, setShowJump] = useState(false);
  // The read marker as it was when this chat was opened. Opening the chat
  // marks it read right away, so the live chat.readBy can't be used - the
  // divider would vanish (or jump) as soon as that write comes back.
  const [unreadMarker, setUnreadMarker] = useState(() => ({ chatId: chat.id, readAt: captureReadAt(chat, user?.id) }));
  let unreadReadAt = unreadMarker.readAt;
  if (unreadMarker.chatId !== chat.id) {
    unreadReadAt = captureReadAt(chat, user?.id);
    setUnreadMarker({ chatId: chat.id, readAt: unreadReadAt });
  }

  // a different chat: start from a clean slate
  useEffect(() => {
    setLoading(true);
    setMessages([]);
    setSendError(null);
    setPageSize(PAGE_SIZE);
    setReplyTo(null);
    setSearchOpen(false);
    setSearchQuery("");
    setNewCount(0);
    setShowJump(false);
    setTypingUsers([]);
    setSelectedIds(null);
    setConfirmBulkDelete(false);
    setForwardMsgs(null);
    typingSentAt.current = 0;
    freshOpen.current = true;
    nearBottom.current = true;
    distFromBottom.current = 0;
    lastSeen.current = null;
    olderAnchor.current = null;
  }, [chat.id]);

  // live view of the newest `pageSize` messages
  useEffect(() => {
    const unsub = subscribeMessages(
      chat.id,
      (msgs) => {
        setMessages(msgs);
        setLoading(false);
      },
      pageSize
    );
    return unsub;
  }, [chat.id, pageSize]);

  useEffect(() => {
    if (!user) return;
    const unsub = subscribeTyping(chat.id, user.id, setTypingUsers);
    return unsub;
    // Depends on the stable user.id, not the whole `user` object, which
    // changes identity on every Firestore snapshot and would resubscribe needlessly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat.id, user?.id]);

  // Reading: mark the chat read whenever it is open, visible and has news
  useEffect(() => {
    if (!user) return;
    const mark = () => {
      if (document.visibilityState === "visible" && isUnread(chat, user.id)) markChatRead(chat.id, user.id);
    };
    mark();
    document.addEventListener("visibilitychange", mark);
    return () => document.removeEventListener("visibilitychange", mark);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat.id, chat.lastMessage?.createdAt, chat.readBy[user?.id ?? ""], user?.id]);

  function updateScrollState() {
    const list = messageListRef.current;
    if (!list) return;
    const dist = list.scrollHeight - list.scrollTop - list.clientHeight;
    distFromBottom.current = dist;
    nearBottom.current = dist < NEAR_BOTTOM_PX || Date.now() < autoScrollUntil.current;
    if (dist < NEAR_BOTTOM_PX) setNewCount(0);
    setShowJump(dist > Math.max(list.clientHeight, NEAR_BOTTOM_PX));
  }

  function scrollToBottom(smooth: boolean) {
    const list = messageListRef.current;
    if (!list) return;
    const animate = smooth && !prefersReducedMotion();
    autoScrollUntil.current = animate ? Date.now() + 900 : 0;
    nearBottom.current = true;
    distFromBottom.current = 0;
    list.scrollTo({ top: list.scrollHeight, behavior: animate ? "smooth" : "auto" });
  }

  // Runs before paint on every snapshot, so position fixes never flash.
  useLayoutEffect(() => {
    const list = messageListRef.current;
    if (!list) return;
    const myUid = user?.id;
    const last = messages[messages.length - 1];
    const prevLast = lastSeen.current;
    lastSeen.current = last ? { id: last.id, createdAt: last.createdAt } : null;

    // 1. Freshly opened chat: land on the unread divider if there is news,
    //    otherwise on the newest message - instantly, no animation.
    if (freshOpen.current) {
      if (messages.length === 0) return;
      const firstUnread = findFirstUnreadIndex(messages, unreadReadAt, myUid);
      if (firstUnread === 0 && messages.length >= pageSize && pageSize < MAX_UNREAD_PAGE) {
        // every loaded message is unread - the real first one is further
        // back, so pull more history before deciding where to land
        setPageSize(Math.min(MAX_UNREAD_PAGE, pageSize * 2));
        return;
      }
      freshOpen.current = false;
      const divider = unreadDividerRef.current;
      if (firstUnread >= 0 && divider) {
        const offset = divider.getBoundingClientRect().top - list.getBoundingClientRect().top;
        list.scrollTop = Math.max(0, list.scrollTop + offset - UNREAD_TOP_GAP);
        updateScrollState();
        if (!nearBottom.current) {
          setNewCount(messages.slice(firstUnread).filter((m) => m.sender.id !== myUid).length);
        }
      } else {
        scrollToBottom(false);
      }
      return;
    }

    // 2. "Показати раніше" prepended older history: keep the message that
    //    was on top exactly where it was (also covers browsers without
    //    native scroll anchoring, e.g. Safari).
    const anchor = olderAnchor.current;
    if (anchor) {
      if (Date.now() - anchor.at > 5000) {
        olderAnchor.current = null;
      } else {
        const el = document.getElementById(`msg-${anchor.id}`);
        if (el) list.scrollTop += el.getBoundingClientRect().top - anchor.top;
        if (messages[0]?.id !== anchor.id || messages.length < pageSize) olderAnchor.current = null;
        updateScrollState();
        return;
      }
    }

    if (!last) return;

    // 3. What's new at the bottom since the last snapshot? (edits,
    //    reactions and votes produce a new array with the same last message)
    let appended: ChatMessage[] = [];
    if (prevLast && prevLast.id !== last.id) {
      const idx = messages.findIndex((m) => m.id === prevLast.id);
      appended = idx >= 0 ? messages.slice(idx + 1) : messages.filter((m) => m.createdAt > prevLast.createdAt);
    }
    const searching = searchQuery.trim() !== "";

    if (appended.some((m) => m.sender.id === myUid)) {
      // my own message always brings me down to it
      scrollToBottom(true);
      setNewCount(0);
    } else if (appended.length > 0) {
      if (nearBottom.current && !searching) {
        scrollToBottom(true);
      } else {
        // reading history - don't yank, just count them on the jump button
        setNewCount((n) => n + appended.length);
      }
    } else if (distFromBottom.current < 30 && !searching) {
      // an in-place change (reaction, poll vote, edit) grew a message while
      // sitting right at the bottom - stay glued to it
      list.scrollTop = list.scrollHeight;
    }
    // Deliberately keyed on the `messages` array identity only - Firestore
    // hands us a new array on every snapshot; everything else read here is
    // this render's value.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages]);

  useEffect(() => {
    // A photo can still be loading when we land on the newest message; once
    // it decodes it grows the page and leaves the view short of the real
    // bottom, so snap back down whenever one finishes. Uses the position
    // from *before* the image grew - measuring now would already be skewed.
    const list = messageListRef.current;
    if (!list) return;
    function onImageLoad(e: Event) {
      if ((e.target as HTMLElement).tagName === "IMG" && nearBottom.current && !freshOpen.current) {
        list!.scrollTop = list!.scrollHeight;
        distFromBottom.current = 0;
      }
    }
    list.addEventListener("load", onImageLoad, true);
    return () => list.removeEventListener("load", onImageLoad, true);
  }, [chat.id]);

  // Escape: close the delete confirmation, leave multi-select, close the
  // in-chat search, then drop a pending reply - one step per press.
  // Leaves it alone while a modal / photo viewer is open (they own Escape).
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      // isComposing: Escape that dismisses an IME candidate list isn't ours
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      if (confirmBulkDelete) {
        e.preventDefault();
        setConfirmBulkDelete(false);
        return;
      }
      if (showMembers || profileUid || forwardMsgs) return;
      if (document.querySelector(".modal-overlay, .lightbox-overlay, .drawer-overlay")) return;
      if (selectedIds) {
        e.preventDefault();
        setSelectedIds(null);
      } else if (searchOpen) {
        e.preventDefault();
        setSearchOpen(false);
        setSearchQuery("");
      } else if (replyTo) {
        e.preventDefault();
        setReplyTo(null);
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [searchOpen, replyTo, showMembers, profileUid, forwardMsgs, selectedIds, confirmBulkDelete]);

  useEffect(() => {
    return () => {
      if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
      if (highlightTimer.current !== null) window.clearTimeout(highlightTimer.current);
    };
  }, []);

  useEffect(() => {
    return () => {
      if (user) setTyping(chat.id, user.id, user.displayName, false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat.id]);

  function describeSendError(err: unknown): string {
    // Duck-type on `.code` rather than `instanceof FirestoreError` - Firebase
    // sometimes throws these as plain FirebaseError instances, which fails
    // an instanceof check against the Firestore-specific subclass even for
    // a genuine permission-denied.
    const code = typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : null;
    if (code === "permission-denied") {
      return "Немає прав надіслати це тут (можливо, тебе заглушено або це доступно лише адмінам)";
    }
    const msg = err instanceof Error ? err.message : String(err);
    return code ? `Не вдалося надіслати (${code}): ${msg}` : `Не вдалося надіслати: ${msg}`;
  }

  // crude anti-flood: at most SEND_RATE_MAX messages per 10 seconds
  function tooFast(): boolean {
    const next = takeSendSlot(sentAt.current, Date.now());
    if (!next) {
      setSendError("Не так швидко — зачекай кілька секунд");
      return true;
    }
    sentAt.current = next;
    return false;
  }

  /** The pending reply as stored on the new message; clears the reply bar. */
  function takeReply(): ChatMessage["replyTo"] {
    const reply = replyTo
      ? {
          id: replyTo.id,
          name: typeof replyTo.sender.displayName === "string" ? replyTo.sender.displayName : "",
          text: replyQuoteText(replyTo),
          type: replyTo.type,
        }
      : null;
    setReplyTo(null);
    return reply;
  }

  // The send handlers return false when nothing was sent (rate-limited),
  // so the composer keeps the text / draft / poll form instead of losing it.
  function sendMessage(content: string): boolean {
    if (!user || tooFast()) return false;
    setSendError(null);
    clearUnreadDivider();
    sendMessageApi(chat.id, user, content, "text", { replyTo: takeReply() }).catch((err) => setSendError(describeSendError(err)));
    return true;
  }

  function sendVoice(dataUrl: string, durationSec: number): boolean {
    if (!user || tooFast()) return false;
    setSendError(null);
    clearUnreadDivider();
    sendMessageApi(chat.id, user, dataUrl, "voice", { replyTo: takeReply(), duration: durationSec }).catch((err) =>
      setSendError(describeSendError(err))
    );
    return true;
  }

  function flashNotice(text: string) {
    setNotice(text);
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 2000);
  }

  function handleEdit(message: ChatMessage, text: string) {
    const isLast = messages[messages.length - 1]?.id === message.id;
    editMessage(chat.id, { id: message.id, createdAt: message.createdAt, senderId: message.sender.id }, text, isLast).catch((err) =>
      setSendError(describeSendError(err))
    );
  }

  function forwardTo(target: ChatSummary) {
    if (!user || !forwardMsgs) return;
    const batch = forwardMsgs.slice(0, MAX_FORWARD);
    // Not awaited one by one: Firestore applies queued writes in the order
    // they were made (offline too), so the copies keep the original order.
    for (const m of batch) {
      const from = m.forwardedFrom ?? m.sender.displayName;
      // Forwarding a poll resets the vote count - it travels as a fresh poll
      // with the same question/options, not as a snapshot of someone's votes.
      sendMessageApi(target.id, user, m.content, m.type, {
        forwardedFrom: from,
        ...(m.type === "poll" && m.poll ? { poll: { question: m.poll.question, options: m.poll.options } } : {}),
        ...(m.type === "voice" ? { duration: m.duration ?? 0 } : {}),
      }).catch((err) => setSendError(describeSendError(err)));
    }
    if (forwardMsgs.length > MAX_FORWARD) setSendError(`Переслано лише перші ${MAX_FORWARD} повідомлень`);
    else if (batch.length > 1) flashNotice(`Переслано: ${batch.length}`);
    setForwardMsgs(null);
    setSelectedIds(null);
  }

  function jumpTo(messageId: string) {
    const el = document.getElementById(`msg-${messageId}`);
    if (!el) {
      setSendError("Це повідомлення завантажене не повністю — натисни «Показати раніше»");
      return;
    }
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    setHighlightId(messageId);
    // a second jump restarts the timer instead of being cut short by the first
    if (highlightTimer.current !== null) window.clearTimeout(highlightTimer.current);
    highlightTimer.current = window.setTimeout(() => {
      highlightTimer.current = null;
      setHighlightId(null);
    }, 1500);
  }

  function loadOlder() {
    const first = messages[0];
    const el = first && document.getElementById(`msg-${first.id}`);
    olderAnchor.current = el ? { id: first.id, top: el.getBoundingClientRect().top, at: Date.now() } : null;
    setPageSize((n) => n + PAGE_SIZE);
  }

  function jumpToBottom() {
    scrollToBottom(true);
    setNewCount(0);
  }

  // Replying (Telegram-like): once I've written something, the
  // "unread" bar has done its job.
  function clearUnreadDivider() {
    if (unreadReadAt) setUnreadMarker({ chatId: chat.id, readAt: null });
  }

  function sendImage(url: string): boolean {
    if (!user || tooFast()) return false;
    setSendError(null);
    clearUnreadDivider();
    sendMessageApi(chat.id, user, url, "image").catch((err) => setSendError(describeSendError(err)));
    return true;
  }

  function sendPoll(question: string, options: string[]): boolean {
    if (!user || tooFast()) return false;
    setSendError(null);
    clearUnreadDivider();
    sendMessageApi(chat.id, user, question, "poll", { poll: { question, options } }).catch((err) =>
      setSendError(describeSendError(err))
    );
    return true;
  }

  function handleVote(message: ChatMessage, optionIndex: number) {
    if (!user || !message.poll) return;
    const options = Array.isArray(message.poll.options) ? message.poll.options : [];
    const votes = (message.poll.votes ?? {}) as Record<string, unknown>;
    const previousIndex = options.findIndex((_, i) => {
      const voters = votes[String(i)];
      return Array.isArray(voters) && voters.includes(user.id);
    });
    votePoll(chat.id, message.id, user.id, optionIndex, previousIndex === -1 ? null : previousIndex).catch((err) =>
      setSendError(describeSendError(err))
    );
  }

  function handlePin(message: ChatMessage) {
    pinMessage(chat.id, message.id).catch((err) => setSendError(describeSendError(err)));
  }

  function handleUnpin() {
    pinMessage(chat.id, null).catch((err) => setSendError(describeSendError(err)));
  }

  function handleTyping(isTyping: boolean) {
    if (!user) return;
    const now = Date.now();
    if (isTyping) {
      if (now - typingSentAt.current < 2500) return;
      typingSentAt.current = now;
    } else {
      if (typingSentAt.current === 0) return;
      typingSentAt.current = 0;
    }
    setTyping(chat.id, user.id, user.displayName, isTyping).catch(() => {});
  }

  function handleReact(message: ChatMessage, emoji: string) {
    if (!user) return;
    const mine = Object.entries(message.reactions ?? {})
      .filter(([, uids]) => Array.isArray(uids) && uids.includes(user.id))
      .map(([e]) => e);
    if (!mine.includes(emoji) && REACTIONS_PREMIUM.includes(emoji) && !user.isPremium) {
      setSendError("Ці реакції доступні з преміумом ⭐");
      return;
    }
    setSendError(null);
    const limit = tierLimits(user.premiumTier).reactions;
    toggleReaction(chat.id, message.id, user.id, emoji, mine, limit).catch((err) => setSendError(describeSendError(err)));
  }

  /** What the chat-list preview becomes once `ids` are gone: deleting the
   * newest message rolls it back; with a partly loaded history we cannot
   * tell what came before, so it is left alone (undefined). */
  function newLastAfterDelete(ids: string[]): PreviewSource | null | undefined {
    const after = previewAfterDelete(messages, ids, messages.length >= pageSize);
    return after === undefined ? undefined : after ? toPreviewSource(after) : null;
  }

  function handleDelete(messageId: string) {
    deleteMessage(chat.id, messageId, newLastAfterDelete([messageId])).catch((err) => setSendError(describeSendError(err)));
    // a deleted message must not stay behind as a dangling pinned banner
    if (chat.pinnedMessageId === messageId && canPin) handleUnpin();
  }

  /* ---- multi-select ---- */

  function startSelection(message: ChatMessage) {
    setSelectedIds([message.id]);
  }

  function toggleSelection(message: ChatMessage) {
    setSelectedIds((prev) => {
      const next = toggleSelected(prev ?? [], message.id);
      // unticking the last one leaves selection mode, like Telegram
      return next.length > 0 ? next : null;
    });
  }

  function exitSelection() {
    setSelectedIds(null);
    setConfirmBulkDelete(false);
  }

  function copySelected() {
    const text = selectionCopyText(selectedMessages);
    if (!text) return;
    const done = () => {
      flashNotice("Скопійовано");
      exitSelection();
    };
    if (!navigator.clipboard?.writeText) {
      setSendError("Браузер не дозволяє копіювати");
      return;
    }
    navigator.clipboard.writeText(text).then(done, () => setSendError("Не вдалося скопіювати"));
  }

  function forwardSelected() {
    if (selectedMessages.length > 0) setForwardMsgs(selectedMessages);
  }

  function deleteSelected() {
    const ids = selectedMessages.map((m) => m.id);
    setConfirmBulkDelete(false);
    if (ids.length === 0 || !canDeleteSelection) return;
    deleteMessages(chat.id, ids, newLastAfterDelete(ids)).catch((err) => setSendError(describeSendError(err)));
    if (chat.pinnedMessageId && ids.includes(chat.pinnedMessageId) && canPin) handleUnpin();
    setSelectedIds(null);
    flashNotice(`Видалено: ${ids.length}`);
  }

  const query = searchQuery.trim().toLowerCase();
  const shownMessages = query
    ? messages.filter((m) => m.type === "text" && typeof m.content === "string" && m.content.toLowerCase().includes(query))
    : messages;
  const hasMore = messages.length >= pageSize && !query;
  const firstUnreadIdx = findFirstUnreadIndex(messages, unreadReadAt, user?.id);
  const unreadDividerId = firstUnreadIdx >= 0 && !query ? messages[firstUnreadIdx].id : null;
  const dayGroups = groupByDay(shownMessages.map((m, i) => ({ m, prev: shownMessages[i - 1], createdAt: m.createdAt })));
  const now = new Date();
  const targets = chats.filter((c) => c.id !== chat.id && (!c.isChannel || (user && c.adminUids.includes(user.id))));

  const isGroup = chat.isGroup;
  const isChannel = chat.isChannel;
  const isAdmin = !!user && chat.adminUids.includes(user.id);
  const isAppAdmin = isStaff(user?.username, user?.siteRole);
  // Pinning: any member in a direct chat, admins only in a group/channel -
  // mirrored in firestore.rules' isPinChange() check.
  const canPin = !isGroup || isAdmin;
  const pinnedMessage = chat.pinnedMessageId ? messages.find((m) => m.id === chat.pinnedMessageId) : undefined;
  const canDeleteMsg = (m: ChatMessage) =>
    canDeleteMessage(m, { myUid: user?.id, isStaff: isAppAdmin, isGroup, isChatAdmin: isAdmin });
  const selecting = selectedIds !== null;
  const selectedSet = new Set(selectedIds ?? []);
  const selectedMessages = selecting ? orderSelected(messages, selectedIds) : [];
  const canCopySelection = selectionCopyText(selectedMessages) !== "";
  const canDeleteSelection = canDeleteAll(selectedMessages, canDeleteMsg);
  const muted = !!user && (!!user.mutedGlobally || chat.mutedUids.includes(user.id));
  const canPost = (!isChannel || isAdmin) && !muted;
  const typingLabel = typingUsers.length > 0 ? `${typingUsers.join(", ")} друкує…` : null;
  const subtitle =
    typingLabel ??
    (chat.isSaved ? "Твої нотатки й файли" : !isGroup && chat.statusText ? chat.statusText : isChannel ? `${chat.members.length} підписників` : isGroup ? `${chat.members.length} учасників` : formatLastSeen(chat.peerLastSeenAt));
  const otherMember = !isGroup ? chat.members.find((m) => m.id !== user?.id) : undefined;

  // Stable identities for everything handed to the (memoised) MessageBubble,
  // so a re-render here doesn't re-render every bubble.
  const onBubbleToggleSelect = useStableCallback(toggleSelection);
  const onBubbleSelect = useStableCallback(startSelection);
  const onBubbleDelete = useStableCallback(handleDelete);
  const onBubbleReact = useStableCallback(handleReact);
  const onBubbleEdit = useStableCallback(handleEdit);
  const onBubbleForward = useStableCallback((msg: ChatMessage) => setForwardMsgs([msg]));
  const onBubbleJump = useStableCallback(jumpTo);
  const onBubbleVote = useStableCallback(handleVote);
  const onBubblePin = useStableCallback(handlePin);
  const onBubbleUnpin = useStableCallback(handleUnpin);
  const onBubbleMentionMissing = useStableCallback((name: string) => setSendError(`Користувача @${name} не знайдено`));
  const peerReadAt = !isGroup && !chat.isSaved && chat.peerId ? chat.readBy[chat.peerId] ?? null : undefined;
  const peerDeliveredAt = !isGroup && !chat.isSaved && chat.peerId ? chat.deliveredTo?.[chat.peerId] ?? null : undefined;

  function openHeaderInfo() {
    if (isGroup) {
      setShowMembers(true);
    } else if (otherMember) {
      setProfileUid(otherMember.id);
    }
  }

  return (
    <section className="chat-window">
      {selecting ? (
        <header className="chat-window-header selection-header" aria-label="Вибрані повідомлення">
          <button type="button" className="header-icon-btn" onClick={exitSelection} aria-label="Скасувати вибір" title="Скасувати (Esc)">
            <X size={20} />
          </button>
          <span className="selection-count" aria-live="polite">
            Вибрано: {selectedMessages.length}
          </span>
          <span className="header-spacer" />
          <button
            type="button"
            className="selection-action"
            onClick={copySelected}
            disabled={!canCopySelection}
            title={canCopySelection ? "Копіювати текст" : "Серед вибраних немає тексту"}
            aria-label="Копіювати"
          >
            <Copy size={17} />
            <span>Копіювати</span>
          </button>
          <button
            type="button"
            className="selection-action"
            onClick={forwardSelected}
            disabled={selectedMessages.length === 0}
            aria-label="Переслати"
          >
            <ForwardIcon size={17} />
            <span>Переслати</span>
          </button>
          <button
            type="button"
            className="selection-action danger"
            onClick={() => setConfirmBulkDelete(true)}
            disabled={!canDeleteSelection}
            title={canDeleteSelection ? "Видалити вибрані" : "Серед вибраних є повідомлення, які ти не можеш видалити"}
            aria-label="Видалити"
          >
            <Trash2 size={17} />
            <span>Видалити</span>
          </button>
          <button type="button" className="selection-action selection-cancel" onClick={exitSelection}>
            Скасувати
          </button>
        </header>
      ) : (
      <header className="chat-window-header">
        <button className="mobile-back-btn" onClick={() => navigate("/")} aria-label="Назад до чатів">
          <ArrowLeft size={22} />
        </button>
        <button type="button" className="chat-header-info" onClick={openHeaderInfo}>
          <Avatar name={chat.name} color={chat.avatarColor} photoUrl={chat.avatarUrl} icon={chat.isSaved ? "🔖" : undefined} />
          <div>
            <div className="chat-window-title">
              {isChannel ? (
                <Megaphone size={15} className="title-prefix-icon" />
              ) : isGroup ? (
                <Users size={15} className="title-prefix-icon" />
              ) : null}
              <UserName name={chat.name} emoji={chat.emojiStatus} color={chat.nameColor} />
            </div>
            <div className="chat-window-subtitle">{subtitle}</div>
          </div>
        </button>
        <span className="header-spacer" />
        <button type="button" className="header-icon-btn" onClick={() => { setSearchOpen((v) => !v); setSearchQuery(""); }} aria-label="Пошук у чаті">
          <Search size={20} />
        </button>
      </header>
      )}

      {chat.pinnedMessageId && (
        <button type="button" className="pinned-banner" onClick={() => jumpTo(chat.pinnedMessageId!)}>
          <Pin size={16} className="pinned-banner-icon" />
          <span className="pinned-banner-text">
            {pinnedMessage ? messageSummary(pinnedMessage) : "Закріплене повідомлення"}
          </span>
          {canPin && (
            <span
              className="pinned-banner-unpin"
              role="button"
              tabIndex={0}
              onClick={(e) => {
                e.stopPropagation();
                handleUnpin();
              }}
              aria-label="Відкріпити"
            >
              <X size={14} />
            </span>
          )}
        </button>
      )}

      {searchOpen && (
        <div className="chat-search-bar">
          <input
            autoFocus
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Пошук у цьому чаті" aria-label="Пошук у цьому чаті"
          />
          {query && <span className="settings-hint">{shownMessages.length}</span>}
        </div>
      )}

      {showMembers && (
        <MembersListModal
          chat={chat}
          onClose={() => setShowMembers(false)}
          onLeft={() => navigate("/")}
          onSelectMember={(uid) => {
            setShowMembers(false);
            setProfileUid(uid);
          }}
        />
      )}
      {profileUid && <UserProfileModal uid={profileUid} onClose={() => setProfileUid(null)} />}

      <div className="message-list-wrap">
        <div className="message-list" ref={messageListRef} onScroll={updateScrollState}>
          {loading && <div className="empty-hint">Завантаження повідомлень…</div>}
          {!loading && messages.length === 0 && (
            <div className="empty-hint">
              {isChannel ? (canPost ? "Опублікуй перший допис 📢" : "Тут поки що немає дописів") : "Напишіть перше повідомлення 👋"}
            </div>
          )}
          {hasMore && (
            <button type="button" className="btn-ghost load-older" onClick={loadOlder}>
              Показати раніше
            </button>
          )}
          {dayGroups.map((group) => (
            <div className="date-group" key={group.key}>
              <DateSeparator label={formatDayLabel(group.date, now)} />
              {group.items.map(({ m, prev }, i) => {
                const isUnreadStart = m.id === unreadDividerId;
                // the sender's name shows again after a day break or the unread bar
                const showSender = isGroup && !isChannel && (!prev || i === 0 || isUnreadStart || prev.sender.id !== m.sender.id);
                const isOwn = m.sender.id === user?.id;
                const next = group.items[i + 1]?.m;
                const joinPrev = i > 0 && !isUnreadStart && isSameRun(prev, m);
                const joinNext = !!next && next.id !== unreadDividerId && isSameRun(m, next);
                return (
                  <Fragment key={m.id}>
                    {isUnreadStart && (
                      <div className="unread-divider" ref={unreadDividerRef} role="separator">
                        <span>Непрочитані повідомлення</span>
                      </div>
                    )}
                    <ErrorBoundary
                      label="message"
                      resetKeys={[m]}
                      fallback={<div className="render-fallback" role="note">Не вдалося показати повідомлення</div>}
                    >
                      <MessageBubble
                        message={m}
                        isOwn={isOwn}
                        showSender={showSender}
                        canDelete={canDeleteMsg(m)}
                        selectionMode={selecting}
                        selected={selectedSet.has(m.id)}
                        onToggleSelect={onBubbleToggleSelect}
                        onSelect={onBubbleSelect}
                        onDelete={onBubbleDelete}
                        myUid={user?.id}
                        isPremium={user?.isPremium}
                        onReact={onBubbleReact}
                        onReply={canPost ? setReplyTo : undefined}
                        onEdit={onBubbleEdit}
                        onForward={onBubbleForward}
                        onJump={onBubbleJump}
                        highlight={highlightId === m.id}
                        peerReadAt={peerReadAt}
                        peerDeliveredAt={peerDeliveredAt}
                        onVote={onBubbleVote}
                        canPin={canPin}
                        isPinned={chat.pinnedMessageId === m.id}
                        onPin={onBubblePin}
                        onUnpin={onBubbleUnpin}
                        onReport={setReportMsg}
                        onMentionOpen={setProfileUid}
                        onMentionMissing={onBubbleMentionMissing}
                        joinPrev={joinPrev}
                        joinNext={joinNext}
                      />
                    </ErrorBoundary>
                  </Fragment>
                );
              })}
            </div>
          ))}
        </div>
        {(showJump || newCount > 0) && <ScrollToBottomButton count={newCount} onClick={jumpToBottom} />}
      </div>

      {notice && (
        <div className="chat-toast" role="status" aria-live="polite">
          {notice}
        </div>
      )}
      {sendError && <div className="auth-error chat-send-error" role="status" aria-live="polite">{sendError}</div>}

      {reportMsg && (
        <ReportModal
          targetUid={reportMsg.sender.id}
          targetName={reportMsg.sender.displayName}
          message={{
            chatId: chat.id,
            messageId: reportMsg.id,
            text:
              reportMsg.type === "poll"
                ? reportMsg.poll?.question ?? ""
                : reportMsg.type === "image" || reportMsg.type === "voice"
                  ? ""
                  : reportMsg.content,
          }}
          onClose={() => setReportMsg(null)}
        />
      )}

      {forwardMsgs && (
        <ForwardModal chats={targets} count={forwardMsgs.length} onPick={forwardTo} onClose={() => setForwardMsgs(null)} />
      )}

      {confirmBulkDelete && (
        <div className="modal-overlay" onClick={() => setConfirmBulkDelete(false)}>
          <div
            className="modal-card confirm-card"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="bulk-delete-title"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 id="bulk-delete-title">
              Видалити {selectedMessages.length} {messagesWord(selectedMessages.length)}?
            </h2>
            <p className="settings-hint">
              {chat.isSaved
                ? "Цю дію не можна скасувати."
                : "Вони зникнуть у всіх учасників чату. Цю дію не можна скасувати."}
            </p>
            <div className="confirm-actions">
              <button type="button" className="btn-ghost" onClick={() => setConfirmBulkDelete(false)} autoFocus>
                Скасувати
              </button>
              <button type="button" className="btn-primary btn-danger" onClick={deleteSelected}>
                Видалити
              </button>
            </div>
          </div>
        </div>
      )}

      {replyTo && canPost && (
        <div className="reply-bar">
          <div className="reply-bar-body">
            <span className="reply-bar-name">Відповідь для {replyTo.sender.displayName}</span>
            <span className="reply-bar-text">
              {messageSummary(replyTo)}
            </span>
          </div>
          <button type="button" className="icon-btn" onClick={() => setReplyTo(null)} aria-label="Скасувати відповідь">
            <X size={18} />
          </button>
        </div>
      )}

      {!chat.isGroup && chat.peerId && (user?.blockedUids ?? []).includes(chat.peerId) ? (
        <div className="channel-readonly-note">
          Ти заблокував(ла) цього користувача.{" "}
          <button className="btn-link" onClick={() => user && setUserBlocked(user.id, chat.peerId!, false)}>
            Розблокувати
          </button>
        </div>
      ) : canPost ? (
        <MessageInput
          draftKey={user ? draftKeyFor(user.id, chat.id) : undefined}
          onSend={sendMessage}
          onSendImage={sendImage}
          onSendPoll={sendPoll}
          onSendVoice={sendVoice}
          onTyping={handleTyping}
          disabled={!user}
        />
      ) : muted ? (
        <div className="channel-readonly-note">
          <VolumeX size={14} className="inline-icon" /> Тебе заглушено {chat.mutedUids.includes(user?.id ?? "") ? "в цьому чаті" : ""}
        </div>
      ) : (
        <div className="channel-readonly-note">Публікувати в цьому каналі можуть лише адміни</div>
      )}
    </section>
  );
}
