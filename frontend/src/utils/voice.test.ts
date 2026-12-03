import { describe, expect, it } from "vitest";
import {
  MAX_VOICE_DATA_URL_CHARS,
  MAX_VOICE_SECONDS,
  VOICE_BITS_PER_SECOND,
  VOICE_UNSUPPORTED,
  base64Length,
  describeMicError,
  effectiveDuration,
  formatVoiceTime,
  isVoiceDataUrl,
  maxVoiceBytes,
  normalizeVoiceMime,
  pickVoiceMimeType,
  playbackFraction,
  toVoiceDataUrl,
  voiceDurationSeconds,
  voiceFitsLimit,
  voiceMimeOf,
} from "./voice";

describe("pickVoiceMimeType", () => {
  it("prefers webm/opus (Chrome, Firefox, Android)", () => {
    expect(pickVoiceMimeType(() => true)).toBe("audio/webm;codecs=opus");
  });
  it("falls back to mp4 on Safari", () => {
    const safari = (t: string) => t.startsWith("audio/mp4");
    expect(pickVoiceMimeType(safari)).toBe("audio/mp4;codecs=mp4a.40.2");
    expect(pickVoiceMimeType((t) => t === "audio/mp4")).toBe("audio/mp4");
  });
  it("returns '' when nothing matches, the check throws, or is missing", () => {
    expect(pickVoiceMimeType(() => false)).toBe("");
    expect(
      pickVoiceMimeType(() => {
        throw new Error("boom");
      })
    ).toBe("");
    expect(pickVoiceMimeType(undefined)).toBe("");
  });
});

describe("normalizeVoiceMime / toVoiceDataUrl", () => {
  it("always yields audio/... without spaces", () => {
    expect(normalizeVoiceMime("audio/webm; codecs=opus")).toBe("audio/webm;codecs=opus");
    expect(normalizeVoiceMime("video/webm;codecs=opus")).toBe("audio/webm;codecs=opus");
    expect(normalizeVoiceMime("")).toBe("audio/webm");
    expect(normalizeVoiceMime(undefined)).toBe("audio/webm");
    expect(normalizeVoiceMime("application/octet-stream")).toBe("audio/webm");
    expect(normalizeVoiceMime("Audio/MP4")).toBe("audio/mp4");
  });
  it("builds a data URL the rules and the player accept", () => {
    const url = toVoiceDataUrl("audio/webm; codecs=opus", "GkXf");
    expect(url).toBe("data:audio/webm;codecs=opus;base64,GkXf");
    expect(isVoiceDataUrl(url)).toBe(true);
    // same pattern as firestore.rules (full match)
    expect(/^data:audio\/[A-Za-z0-9.+-]+(;[A-Za-z0-9=.+-]+)*;base64,[A-Za-z0-9+/=]*$/.test(url)).toBe(true);
    expect(voiceMimeOf(url)).toBe("audio/webm");
  });
});

describe("isVoiceDataUrl", () => {
  it("accepts inline audio only", () => {
    expect(isVoiceDataUrl("data:audio/mp4;base64,AAAA")).toBe(true);
    expect(isVoiceDataUrl("data:image/png;base64,AAAA")).toBe(false);
    expect(isVoiceDataUrl("https://x/a.webm")).toBe(false);
    expect(isVoiceDataUrl("javascript:alert(1)")).toBe(false);
    expect(isVoiceDataUrl(null)).toBe(false);
  });
});

describe("size budget", () => {
  it("a full minute at the requested bitrate fits with a large margin", () => {
    const bytes = (VOICE_BITS_PER_SECOND / 8) * MAX_VOICE_SECONDS;
    expect(base64Length(bytes) + 40).toBeLessThan(MAX_VOICE_DATA_URL_CHARS / 2);
  });
  it("maxVoiceBytes is the largest raw size whose data URL still fits", () => {
    const max = maxVoiceBytes();
    expect(base64Length(max) + 40).toBeLessThanOrEqual(MAX_VOICE_DATA_URL_CHARS);
    expect(maxVoiceBytes(100)).toBe(27);
    expect(maxVoiceBytes(10)).toBe(0);
  });
  it("voiceFitsLimit", () => {
    expect(voiceFitsLimit("x".repeat(MAX_VOICE_DATA_URL_CHARS))).toBe(true);
    expect(voiceFitsLimit("x".repeat(MAX_VOICE_DATA_URL_CHARS + 1))).toBe(false);
    // the client limit stays below the rules cap (700 000)
    expect(MAX_VOICE_DATA_URL_CHARS).toBeLessThan(700_000);
  });
});

describe("durations and labels", () => {
  it("voiceDurationSeconds rounds and clamps to 1..60", () => {
    expect(voiceDurationSeconds(0)).toBe(0);
    expect(voiceDurationSeconds(-5)).toBe(0);
    expect(voiceDurationSeconds(NaN)).toBe(0);
    expect(voiceDurationSeconds(300)).toBe(1);
    expect(voiceDurationSeconds(7_400)).toBe(7);
    expect(voiceDurationSeconds(7_600)).toBe(8);
    expect(voiceDurationSeconds(60_400)).toBe(60);
    expect(voiceDurationSeconds(90_000)).toBe(60);
  });
  it("formatVoiceTime", () => {
    expect(formatVoiceTime(0)).toBe("0:00");
    expect(formatVoiceTime(7.9)).toBe("0:07");
    expect(formatVoiceTime(60)).toBe("1:00");
    expect(formatVoiceTime(725)).toBe("12:05");
    expect(formatVoiceTime(Infinity)).toBe("0:00");
    expect(formatVoiceTime(-3)).toBe("0:00");
  });
  it("playbackFraction is safe for unknown durations", () => {
    expect(playbackFraction(5, 10)).toBe(0.5);
    expect(playbackFraction(12, 10)).toBe(1);
    expect(playbackFraction(-1, 10)).toBe(0);
    expect(playbackFraction(5, Infinity)).toBe(0);
    expect(playbackFraction(5, 0)).toBe(0);
    expect(playbackFraction(NaN, 10)).toBe(0);
  });
  it("effectiveDuration prefers the stored length", () => {
    expect(effectiveDuration(7, Infinity)).toBe(7);
    expect(effectiveDuration(null, 6.5)).toBe(6.5);
    expect(effectiveDuration(undefined, Infinity)).toBe(0);
    expect(effectiveDuration(0, NaN)).toBe(0);
  });
});

describe("describeMicError", () => {
  it("maps the getUserMedia error names to Ukrainian hints", () => {
    expect(describeMicError({ name: "NotAllowedError" })).toMatch(/доступу до мікрофона/);
    expect(describeMicError({ name: "NotFoundError" })).toMatch(/не знайдено/);
    expect(describeMicError({ name: "NotReadableError" })).toMatch(/зайнятий/);
    expect(describeMicError({ name: "SecurityError" })).toMatch(/HTTPS/);
    expect(describeMicError({ name: "NotSupportedError" })).toBe(VOICE_UNSUPPORTED);
    expect(describeMicError(new Error("x"))).toMatch(/Не вдалося почати запис/);
    expect(describeMicError(undefined)).toMatch(/Не вдалося почати запис/);
  });
});
