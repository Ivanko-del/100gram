import { describe, expect, it } from "vitest";
import { lastMessagePreview, messageSummary, replyQuoteText } from "./messagePreview";

const audio = "data:audio/webm;codecs=opus;base64,GkXfo0AgQoaB";

describe("lastMessagePreview", () => {
  it("never leaks a media payload into the chat list / notifications", () => {
    expect(lastMessagePreview("voice", audio)).toBe("🎤 Голосове повідомлення");
    expect(lastMessagePreview("image", "data:image/webp;base64,AA")).toBe("📷 Фото");
    expect(lastMessagePreview("poll", "Куди йдемо?")).toBe("📊 Куди йдемо?");
    expect(lastMessagePreview("text", "привіт")).toBe("привіт");
  });
});

describe("messageSummary", () => {
  it("summarises every message type in one line", () => {
    expect(messageSummary({ type: "voice", content: audio })).toBe("Голосове повідомлення");
    expect(messageSummary({ type: "image", content: "data:image/png;base64,AA" })).toBe("Фото");
    expect(messageSummary({ type: "poll", content: "Q", poll: { question: "Питання?", options: [], votes: {} } })).toBe("Питання?");
    expect(messageSummary({ type: "poll", content: "Q" })).toBe("Q");
    expect(messageSummary({ type: "text", content: "**жирний** текст" })).toBe("жирний текст");
  });
});

describe("replyQuoteText", () => {
  it("stores no payload for media and at most 140 chars of text", () => {
    expect(replyQuoteText({ type: "voice", content: audio })).toBe("");
    expect(replyQuoteText({ type: "image", content: "data:image/png;base64,AA" })).toBe("");
    expect(replyQuoteText({ type: "text", content: "x".repeat(200) })).toHaveLength(140);
    expect(replyQuoteText({ type: "poll", content: "Q?" })).toBe("Q?");
  });
});
