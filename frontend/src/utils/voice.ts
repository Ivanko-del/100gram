/** Pure helpers for voice messages (recording format choice, size budget,
 * time labels, error texts). The browser-only part (MediaRecorder,
 * getUserMedia) lives in hooks/useVoiceRecorder.ts so these stay testable
 * under plain Node. */

/** Hard cap on one recording; the recorder stops (and sends) by itself here. */
export const MAX_VOICE_SECONDS = 60;
/** Shorter than this is treated as an accidental tap and dropped. */
export const MIN_VOICE_MS = 700;
/** Requested bitrate - plenty for mono speech with Opus; a full minute is
 * ~150 KB raw, ~200 KB as base64. Safari's AAC may ignore it and go higher. */
export const VOICE_BITS_PER_SECOND = 20_000;
/** Largest data URL we send (~600 KB). firestore.rules allow a bit more
 * (700 000 chars), well under Firestore's 1 MiB per-document limit. */
export const MAX_VOICE_DATA_URL_CHARS = 600_000;

/** Preferred containers, smallest/best-for-speech first. Opus in WebM is what
 * Chrome/Firefox/Edge/Android record; Safari (iOS/macOS) only records MP4/AAC. */
export const VOICE_MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/ogg;codecs=opus",
  "audio/mp4;codecs=mp4a.40.2",
  "audio/mp4",
  "audio/webm",
] as const;

/** First candidate the browser can record, or "" to let MediaRecorder pick
 * its default (still works, just without a codec preference). */
export function pickVoiceMimeType(isTypeSupported: ((type: string) => boolean) | undefined): string {
  if (!isTypeSupported) return "";
  for (const type of VOICE_MIME_CANDIDATES) {
    try {
      if (isTypeSupported(type)) return type;
    } catch {
      /* some engines throw on unknown strings - treat as unsupported */
    }
  }
  return "";
}

/** The MIME type to put into the data URL: always `audio/...`, no spaces.
 * Recorders report "", "video/webm" (Chrome, audio-only track) or
 * "audio/webm; codecs=opus" depending on the engine. */
export function normalizeVoiceMime(mime: string | null | undefined): string {
  const clean = (mime ?? "").replace(/\s+/g, "").toLowerCase();
  if (!clean) return "audio/webm";
  if (clean.startsWith("audio/")) return clean;
  if (clean.startsWith("video/")) return "audio/" + clean.slice("video/".length);
  return "audio/webm";
}

/** `data:audio/...;base64,<payload>` from a raw MIME type and base64 payload. */
export function toVoiceDataUrl(mime: string | null | undefined, base64: string): string {
  return `data:${normalizeVoiceMime(mime)};base64,${base64}`;
}

/** Length of the base64 payload for `bytes` raw bytes. */
export function base64Length(bytes: number): number {
  return 4 * Math.ceil(bytes / 3);
}

/** Room reserved for the "data:audio/...;base64," prefix. */
const DATA_URL_PREFIX_ROOM = 64;

/** Largest raw recording (bytes) whose data URL still fits `maxChars`. The
 * recorder stops early when it reaches this, so a browser that ignores the
 * requested bitrate can't produce an unsendable clip. */
export function maxVoiceBytes(maxChars = MAX_VOICE_DATA_URL_CHARS): number {
  return Math.max(0, Math.floor(((maxChars - DATA_URL_PREFIX_ROOM) / 4) * 3));
}

/** Whether a finished data URL may be sent. */
export function voiceFitsLimit(dataUrl: string, maxChars = MAX_VOICE_DATA_URL_CHARS): boolean {
  return dataUrl.length <= maxChars;
}

/** Only real inline audio is ever handed to an <audio> element. */
export function isVoiceDataUrl(content: unknown): content is string {
  return typeof content === "string" && /^data:audio\/[\w.+-]+(;[\w=.+-]+)*;base64,/i.test(content);
}

/** The MIME type inside a voice data URL ("" when it is not one). */
export function voiceMimeOf(dataUrl: string): string {
  const m = /^data:(audio\/[^;,]+)/i.exec(dataUrl);
  return m ? m[1].toLowerCase() : "";
}

/** Whole seconds to store on the message, clamped to 1..MAX_VOICE_SECONDS
 * (rounded, but never 0 for a clip that was actually kept). */
export function voiceDurationSeconds(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.min(MAX_VOICE_SECONDS, Math.max(1, Math.round(ms / 1000)));
}

/** "0:07", "1:00", "12:05" - for the recording timer and the player. */
export function formatVoiceTime(seconds: number): string {
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** Playback progress 0..1, safe against unknown/zero/Infinity durations
 * (Chrome reports Infinity for MediaRecorder WebM files). */
export function playbackFraction(current: number, duration: number): number {
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(current)) return 0;
  return Math.min(1, Math.max(0, current / duration));
}

/** The duration to show/seek against: the stored one, else what the audio
 * element reports when that is a real number, else 0 (unknown). */
export function effectiveDuration(stored: number | null | undefined, reported: number): number {
  if (typeof stored === "number" && Number.isFinite(stored) && stored > 0) return stored;
  if (Number.isFinite(reported) && reported > 0) return reported;
  return 0;
}

export const VOICE_UNSUPPORTED = "Цей браузер не вміє записувати голос — онови його або спробуй інший";
export const VOICE_TOO_BIG = "Голосове завелике (понад ~600 КБ) — запиши коротше";
export const VOICE_TOO_SHORT = "Запис надто короткий";

/** Readable reason why the microphone could not be used. */
export function describeMicError(err: unknown): string {
  const name = typeof (err as { name?: unknown })?.name === "string" ? (err as { name: string }).name : "";
  switch (name) {
    case "NotAllowedError":
    case "PermissionDeniedError":
      return "Немає доступу до мікрофона — дозволь його в налаштуваннях браузера для цього сайту";
    case "SecurityError":
      return "Запис голосу працює лише через захищене з'єднання (HTTPS)";
    case "NotFoundError":
    case "DevicesNotFoundError":
    case "OverconstrainedError":
      return "Мікрофон не знайдено";
    case "NotReadableError":
    case "TrackStartError":
    case "AbortError":
      return "Мікрофон зайнятий іншою програмою або недоступний";
    case "NotSupportedError":
      return VOICE_UNSUPPORTED;
    default:
      return "Не вдалося почати запис голосу";
  }
}
