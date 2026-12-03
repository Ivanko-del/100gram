import type { ChatMessage, MessageType } from "../types";
import { stripFormatting } from "./format";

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
  if (m.type === "poll") return m.poll?.question ?? m.content ?? "Опитування";
  return stripFormatting(m.content);
}

/** The text snapshot stored in a reply's quote (`replyTo.text`): empty for
 * media, the question for a poll, the first 140 chars of a text. */
export function replyQuoteText(m: Pick<ChatMessage, "type" | "content">): string {
  if (m.type === "image" || m.type === "voice") return "";
  return m.content.slice(0, 140);
}
