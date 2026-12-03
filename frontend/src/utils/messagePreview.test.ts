import { describe, expect, it } from "vitest";
import { lastMessagePreview, messageSummary, replyQuoteDisplay, replyQuoteText } from "./messagePreview";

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

describe("replyQuoteText - formatting and spoilers", () => {
  it("strips formatting before cutting, so a cut spoiler can't leak", () => {
    const content = "x".repeat(130) + " ||кінцівка фільму: всі помруть||";
    const quote = replyQuoteText({ type: "text", content });
    expect(quote).toHaveLength(140);
    expect(quote).not.toContain("||");
    expect(quote).not.toContain("кінцівка");
    expect(quote.endsWith("░")).toBe(true);
  });

  it("stores plain text for a formatted message", () => {
    expect(replyQuoteText({ type: "text", content: "**жирний** і `код`" })).toBe("жирний і код");
  });

  it("survives a non-string content", () => {
    expect(replyQuoteText({ type: "text", content: 5 as unknown as string })).toBe("");
    expect(replyQuoteText({ type: "poll", content: null as unknown as string })).toBe("");
    expect(messageSummary({ type: "text", content: {} as unknown as string })).toBe("");
    expect(messageSummary({ type: "poll", content: 1 as unknown as string, poll: { question: 2 } as never })).toBe("Опитування");
  });
});

describe("replyQuoteDisplay", () => {
  it("shows a stored quote without markup", () => {
    expect(replyQuoteDisplay("**привіт** ||секрет||")).toBe("привіт ░░░░░░");
  });

  it("masks the tail of an old raw quote that was cut inside a spoiler", () => {
    const legacy = ("x".repeat(120) + " ||спойлер без кінця, бо обрізали").slice(0, 140);
    const shown = replyQuoteDisplay(legacy);
    expect(shown).not.toContain("спойлер");
    expect(shown).toBe("x".repeat(120) + " ░░░");
  });

  it("leaves a literal || alone in a short quote", () => {
    expect(replyQuoteDisplay("a || b")).toBe("a || b");
  });

  it("returns an empty string for a non-string", () => {
    expect(replyQuoteDisplay(undefined)).toBe("");
    expect(replyQuoteDisplay({ text: "x" })).toBe("");
  });
});
