import type { ChatMessage, MessageType } from "../types";
import { stripFormatting } from "./format";

/** Firestore data is untrusted: anything but a string reads as empty. */
const asText = (v: unknown): string => (typeof v === "string" ? v : "");

/** Shown instead of a voice recording wherever a message is summarised. */
export const VOICE_LABEL = "Голосове повідомлення";

/** What the chat list (and browser notifications built from it) shows for
 * the newest message. Media never leaks its base64 payload here. */
export function lastMessagePreview(type: MessageType, content: string): string {
  if (type === "image") return "📷 Фото";
  if (type === "voice") return "🎤 " + VOICE_LABEL;
  if (type === "poll") return "📊 " + content;
  return content;
}

/** One-line plain-text summary of a message: the pinned banner, the reply
 * bar above the composer. */
export function messageSummary(m: Pick<ChatMessage, "type" | "content" | "poll">): string {
  if (m.type === "image") return "Фото";
  if (m.type === "voice") return VOICE_LABEL;
  if (m.type === "poll") return asText(m.poll?.question) || asText(m.content) || "Опитування";
  return stripFormatting(asText(m.content));
}

/** Max length of the text snapshot kept in a reply's quote. */
export const REPLY_QUOTE_LENGTH = 140;

/** The text snapshot stored in a reply's quote (`replyTo.text`): empty for
 * media, the question for a poll, the first 140 chars of a text.
 * Text is stripped of formatting *before* it is cut: cutting raw markup
 * could drop a spoiler's closing `||` and leak the spoiler in the quote,
 * whereas stripFormatting masks it. */
export function replyQuoteText(m: Pick<ChatMessage, "type" | "content">): string {
  if (m.type === "image" || m.type === "voice") return "";
  const content = asText(m.content);
  if (m.type === "poll") return content.slice(0, REPLY_QUOTE_LENGTH);
  return stripFormatting(content).slice(0, REPLY_QUOTE_LENGTH);
}

/** What a reply quote shows for its stored text. Older quotes were cut from
 * raw markup, so one cut inside `||spoiler||` lost its closing marker:
 * everything after a dangling `||` in such a truncated quote is masked. */
export function replyQuoteDisplay(text: unknown): string {
  const raw = asText(text);
  const shown = stripFormatting(raw);
  if (raw.length >= REPLY_QUOTE_LENGTH) {
    const open = shown.indexOf("||");
    if (open >= 0) return shown.slice(0, open) + "░░░";
  }
  return shown;
}
