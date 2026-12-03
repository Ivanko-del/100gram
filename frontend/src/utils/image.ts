import { DataError } from "../data/firestore-api";

/* Images live inside Firestore documents as base64 data URLs (no Storage on
 * the free Spark plan), so every byte counts against the 1 GiB quota. Photos
 * are re-encoded as WebP where the browser's canvas can produce it (Chrome,
 * Edge, Firefox, Android) - roughly 30-40% smaller than JPEG at the same
 * visual quality - and as JPEG otherwise (Safari's canvas cannot write WebP;
 * it silently returns PNG, which is detected and skipped). */

export interface EncodeAttempt {
  /** longest side in px */
  maxDim: number;
  /** 0..1 encoder quality */
  quality: number;
}

/** Hard guard for a photo message: the data URL must stay well under
 * Firestore's 1 MiB per-document limit (rules allow 900 000 chars). */
export const MAX_PHOTO_DATA_URL_CHARS = 700_000;
/** What a photo message normally aims for (~150 KB binary). Bigger results
 * are re-encoded with the next, smaller attempt of the plan. */
export const PHOTO_SOFT_BUDGET_CHARS = 200_000;

/** Photo-message attempts, best first. WebP holds up well at q≈0.6 even at
 * 1280px; JPEG needs a higher quality to avoid blocky artefacts, so it gets
 * a smaller size instead. Later steps only kick in for very detailed images. */
export function messagePhotoPlan(webp: boolean): EncodeAttempt[] {
  return webp
    ? [
        { maxDim: 1280, quality: 0.6 },
        { maxDim: 1080, quality: 0.52 },
        { maxDim: 900, quality: 0.45 },
      ]
    : [
        { maxDim: 1024, quality: 0.66 },
        { maxDim: 900, quality: 0.58 },
        { maxDim: 768, quality: 0.5 },
      ];
}

/** Size after fitting the longer side into `maxDim` (never upscales). */
export function scaledSize(width: number, height: number, maxDim: number): { w: number; h: number } {
  const scale = Math.min(1, maxDim / Math.max(width, height, 1));
  return { w: Math.max(1, Math.round(width * scale)), h: Math.max(1, Math.round(height * scale)) };
}

export function isWebpDataUrl(url: string): boolean {
  return url.startsWith("data:image/webp");
}

/** Runs the attempts in order and returns the first result within
 * `softBudget`, or else the smallest one produced. */
export function chooseEncoding(attempts: EncodeAttempt[], encode: (a: EncodeAttempt) => string, softBudget: number): string {
  let best: string | null = null;
  for (const a of attempts) {
    const url = encode(a);
    if (url.length <= softBudget) return url;
    if (best === null || url.length < best.length) best = url;
  }
  if (best === null) throw new DataError("Не вдалося обробити зображення");
  return best;
}

/** Remembers whether this browser's canvas can encode WebP (null = unknown yet). */
let canvasWebp: boolean | null = null;

function encodeCanvas(canvas: HTMLCanvasElement, quality: number): string {
  if (canvasWebp !== false) {
    const webp = canvas.toDataURL("image/webp", quality);
    if (isWebpDataUrl(webp)) {
      canvasWebp = true;
      return webp;
    }
    canvasWebp = false;
  }
  return canvas.toDataURL("image/jpeg", quality);
}

function loadImage(file: File): Promise<HTMLImageElement> {
  if (!file.type.startsWith("image/")) return Promise.reject(new DataError("Обери файл зображення"));
  return new Promise((resolve, reject) => {
    const img = new Image();
    const objectUrl = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new DataError("Не вдалося прочитати зображення"));
    };
    img.src = objectUrl;
  });
}

function drawScaled(img: HTMLImageElement, maxDim: number): HTMLCanvasElement {
  const { w, h } = scaledSize(img.naturalWidth || img.width, img.naturalHeight || img.height, maxDim);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new DataError("Не вдалося обробити зображення");
  // JPEG has no transparency: without this a transparent PNG turns black
  // (kept for WebP too, so a photo looks the same in every browser)
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, 0, 0, w, h);
  return canvas;
}

/** Downscales an image client-side and returns a small WebP (or JPEG) data
 * URL, small enough to store directly on Firestore - no Storage bucket (and
 * therefore no Blaze plan) needed. Used for avatars and chat photos. */
export async function compressImageToDataUrl(file: File, maxDim = 160, quality = 0.7, maxBytes = MAX_PHOTO_DATA_URL_CHARS): Promise<string> {
  const img = await loadImage(file);
  const dataUrl = encodeCanvas(drawScaled(img, maxDim), quality);
  if (dataUrl.length > maxBytes) throw new DataError("Фото завелике навіть після стиснення - спробуй інше");
  return dataUrl;
}

/** A photo for a chat message: the best attempt of messagePhotoPlan() that
 * fits the soft budget, never more than MAX_PHOTO_DATA_URL_CHARS. */
export async function compressMessagePhoto(file: File): Promise<string> {
  const img = await loadImage(file);
  // probe once so the plan matches what the canvas can actually write
  if (canvasWebp === null) encodeCanvas(drawScaled(img, 8), 0.5);
  const canvases = new Map<number, HTMLCanvasElement>();
  const dataUrl = chooseEncoding(
    messagePhotoPlan(canvasWebp === true),
    ({ maxDim, quality }) => {
      let canvas = canvases.get(maxDim);
      if (!canvas) {
        canvas = drawScaled(img, maxDim);
        canvases.set(maxDim, canvas);
      }
      return encodeCanvas(canvas, quality);
    },
    PHOTO_SOFT_BUDGET_CHARS
  );
  if (dataUrl.length > MAX_PHOTO_DATA_URL_CHARS) throw new DataError("Фото завелике навіть після стиснення - спробуй інше");
  return dataUrl;
}
