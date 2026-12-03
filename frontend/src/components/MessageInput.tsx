import {
  ChangeEvent,
  ClipboardEvent,
  DragEvent,
  FormEvent,
  KeyboardEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { BarChart3, Image as ImageIcon, Mic, Send, Trash2, X } from "lucide-react";
import { DataError } from "../data/firestore-api";
import { compressMessagePhoto } from "../utils/image";
import { useVoiceRecorder } from "../hooks/useVoiceRecorder";
import { MAX_VOICE_SECONDS, formatVoiceTime } from "../utils/voice";
import { isEnterSends } from "../utils/prefs";
import { clearDraft, flushAllDrafts, getDraft, scheduleDraftSave, setDraft } from "../utils/drafts";
import { MAX_MESSAGE_LENGTH, MAX_POLL_OPTIONS, MIN_POLL_OPTIONS } from "../constants";
import { SEND_RATE_MAX } from "../utils/rateLimit";
import "../styles/composer.css";

/** The send callbacks may return `false` when the parent refused the send
 * (e.g. the anti-flood limit): the composer then keeps the text, draft or
 * form instead of clearing it. */
type SendResult = boolean | void;

interface Props {
  onSend: (content: string) => SendResult;
  onSendImage: (url: string) => SendResult;
  onSendPoll?: (question: string, options: string[]) => SendResult;
  /** a finished voice recording (base64 data URL + whole seconds); the mic
   * button shows only when this is given */
  onSendVoice?: (dataUrl: string, durationSec: number) => SendResult;
  onTyping: (isTyping: boolean) => void;
  disabled?: boolean;
  /** Identifies the chat whose unsent text should be kept as a draft
   * (localStorage). The component may stay mounted across chat switches -
   * a changed key saves the old chat's text and loads the new one's. */
  draftKey?: string;
}

const MAX_TEXTAREA_HEIGHT = 140;
/** Upper bound for one paste / drop, so a stray folder drag can't flood the
 * chat. Never above the chat's anti-flood limit, or the tail of a batch
 * would be silently dropped. */
const MAX_IMAGES_PER_BATCH = SEND_RATE_MAX;

/** All files carried by a clipboard / drag payload. Some browsers expose
 * pasted screenshots only via `items`, not `files`. */
function filesFrom(dt: DataTransfer | null): File[] {
  if (!dt) return [];
  const files = Array.from(dt.files ?? []);
  if (files.length) return files;
  return Array.from(dt.items ?? [])
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile())
    .filter((f): f is File => f !== null);
}

const isImage = (f: File) => f.type.startsWith("image/");

function draggingFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes("Files");
}

export default function MessageInput({ onSend, onSendImage, onSendPoll, onSendVoice, onTyping, disabled, draftKey }: Props) {
  const [value, setValue] = useState(() => (draftKey ? getDraft(draftKey) : ""));
  const [showGifInput, setShowGifInput] = useState(false);
  const [gifUrl, setGifUrl] = useState("");
  const [showPollForm, setShowPollForm] = useState(false);
  const [pollQuestion, setPollQuestion] = useState("");
  const [pollOptions, setPollOptions] = useState(["", ""]);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const typingTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [dragActive, setDragActive] = useState(false);
  const dragDepth = useRef(0);
  // Latest text, read by the draft-key cleanup below (which closes over the
  // *previous* key, so it must not close over a stale value too).
  const valueRef = useRef(value);
  valueRef.current = value;
  const voice = useVoiceRecorder({
    onComplete: (dataUrl, durationSec) => {
      setMediaError(null);
      onSendVoice?.(dataUrl, durationSec);
    },
    onError: (msg) => setMediaError(msg),
  });
  const voiceActive = voice.state !== "idle";
  const { cancel: cancelVoice } = voice;

  // Chat switch without remount: persist the outgoing chat's text right away
  // (cleanup runs with the old key), then load the incoming chat's draft.
  // Layout effect so the old chat's text never flashes in the new chat.
  useLayoutEffect(() => {
    if (!draftKey) return;
    setValue(getDraft(draftKey));
    setMediaError(null);
    return () => {
      setDraft(draftKey, valueRef.current);
      // a half-made recording never follows you into another chat
      cancelVoice();
    };
  }, [draftKey, cancelVoice]);

  // losing the right to post (muted, blocked...) mid-recording drops it too
  useEffect(() => {
    if (disabled) cancelVoice();
  }, [disabled, cancelVoice]);

  // Escape while recording = cancel (the chat's own Escape handler checks
  // defaultPrevented, so it won't also drop the reply)
  useEffect(() => {
    if (!voiceActive) return;
    function onKey(e: globalThis.KeyboardEvent) {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      cancelVoice();
    }
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [voiceActive, cancelVoice]);

  // Don't lose a still-debounced draft when the tab is closed / backgrounded.
  useEffect(() => {
    const flush = () => flushAllDrafts();
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushAllDrafts();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // Keeps the textarea height in sync with its content - after typing, after
  // sending (shrinks back) and after a draft is loaded on chat switch.
  useLayoutEffect(() => {
    if (textareaRef.current) autoGrow(textareaRef.current);
  }, [value]);

  function autoGrow(el: HTMLTextAreaElement) {
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, MAX_TEXTAREA_HEIGHT) + "px";
  }

  function focusInput() {
    textareaRef.current?.focus();
  }

  function handleChange(v: string) {
    setValue(v);
    if (draftKey) scheduleDraftSave(draftKey, v);
    onTyping(true);
    if (typingTimeout.current) clearTimeout(typingTimeout.current);
    typingTimeout.current = setTimeout(() => onTyping(false), 1500);
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    const trimmed = value.trim();
    if (!trimmed) return;
    if (trimmed.length > MAX_MESSAGE_LENGTH) {
      setMediaError(`Повідомлення задовге (максимум ${MAX_MESSAGE_LENGTH} символів)`);
      return;
    }
    // refused (too fast): keep the text and its draft so nothing is lost
    if (onSend(trimmed) === false) return;
    setValue("");
    if (draftKey) clearDraft(draftKey);
    onTyping(false);
    focusInput();
  }

  // Enter sends the message; Shift+Enter (or a pasted/typed newline) keeps
  // the line break, so multi-line posts actually stay multi-line.
  // `isComposing` guards mobile IME/autocomplete (Gboard etc.): the Enter
  // that confirms a predictive-text suggestion must not also submit the
  // message, or the text gets cut off mid-composition and comes out garbled.
  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && isEnterSends()) {
      e.preventDefault();
      submit(e);
    }
  }

  /** Single path for every way an image enters the composer (photo button,
   * clipboard paste, drag & drop): compress to a base64 data URL and send. */
  async function sendImageFiles(files: File[]) {
    if (disabled || uploadingPhoto || files.length === 0) return;
    const images = files.filter(isImage);
    if (images.length === 0) {
      setMediaError("Можна надіслати лише зображення");
      return;
    }
    setMediaError(null);
    setUploadingPhoto(true);
    try {
      const batch = images.slice(0, MAX_IMAGES_PER_BATCH);
      let sent = 0;
      for (const file of batch) {
        const dataUrl = await compressMessagePhoto(file);
        if (onSendImage(dataUrl) === false) break;
        sent++;
      }
      if (sent < batch.length) {
        // the chat refused the rest (anti-flood) - say so instead of dropping silently
        if (sent > 0) setMediaError(`Надіслано ${sent} з ${images.length} зображень — решту надішли трохи згодом`);
      } else if (images.length > MAX_IMAGES_PER_BATCH) {
        setMediaError(`Надіслано лише перші ${MAX_IMAGES_PER_BATCH} зображень`);
      }
    } catch (err) {
      setMediaError(err instanceof DataError ? err.message : "Не вдалося надіслати фото");
    } finally {
      setUploadingPhoto(false);
    }
  }

  function onPickPhoto(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    void sendImageFiles([file]);
  }

  // Pasting a screenshot / copied image sends it like the photo button.
  // If the clipboard also carries plain text (e.g. cells copied from a
  // spreadsheet come with a rendered image too), the text paste wins.
  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const images = filesFrom(e.clipboardData).filter(isImage);
    if (images.length === 0) return;
    if (e.clipboardData.getData("text/plain").trim()) return;
    e.preventDefault();
    void sendImageFiles(images);
  }

  // Drag & drop. dragenter/dragleave also fire for every child element, so
  // a depth counter decides when the pointer has really left the composer.
  function onDragEnter(e: DragEvent<HTMLDivElement>) {
    if (!draggingFiles(e) || disabled) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDragActive(true);
  }

  function onDragOver(e: DragEvent<HTMLDivElement>) {
    if (!draggingFiles(e) || disabled) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  }

  function onDragLeave(e: DragEvent<HTMLDivElement>) {
    if (!draggingFiles(e)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragActive(false);
  }

  function onDrop(e: DragEvent<HTMLDivElement>) {
    if (!draggingFiles(e)) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDragActive(false);
    void sendImageFiles(filesFrom(e.dataTransfer));
  }

  function closeGifInput() {
    setShowGifInput(false);
  }

  // Escape closes the GIF / poll forms and hands focus back to the textarea.
  function onFormKeyDown(e: KeyboardEvent<HTMLFormElement>, close: () => void) {
    if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    close();
    focusInput();
  }

  function onSubmitGif(e: FormEvent) {
    e.preventDefault();
    const url = gifUrl.trim();
    if (!/^https?:\/\/.+/i.test(url)) {
      setMediaError("Встав посилання на gif/картинку (має починатись з http)");
      return;
    }
    setMediaError(null);
    if (onSendImage(url) === false) return;
    setGifUrl("");
    setShowGifInput(false);
    focusInput();
  }

  function closePollForm() {
    setShowPollForm(false);
    setPollQuestion("");
    setPollOptions(["", ""]);
  }

  function onSubmitPoll(e: FormEvent) {
    e.preventDefault();
    const question = pollQuestion.trim();
    const options = pollOptions.map((o) => o.trim()).filter(Boolean);
    if (!question) {
      setMediaError("Вкажи питання опитування");
      return;
    }
    if (options.length < MIN_POLL_OPTIONS) {
      setMediaError(`Додай ще варіантів (мінімум ${MIN_POLL_OPTIONS})`);
      return;
    }
    setMediaError(null);
    if (onSendPoll?.(question, options) === false) return;
    closePollForm();
    focusInput();
  }

  return (
    <div
      className={`composer${dragActive ? " composer--drag" : ""}`}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {dragActive && (
        <div className="composer-drop-overlay" aria-hidden="true">
          <ImageIcon size={22} />
          <span>Відпустіть, щоб надіслати фото</span>
        </div>
      )}
      {mediaError && <div className="auth-error message-media-error">{mediaError}</div>}
      {showGifInput && (
        <form className="gif-url-bar" onSubmit={onSubmitGif} onKeyDown={(e) => onFormKeyDown(e, closeGifInput)}>
          <input
            value={gifUrl}
            onChange={(e) => setGifUrl(e.target.value)}
            placeholder="Посилання на GIF (https://...)"
            autoFocus
          />
          <button className="btn-primary" type="submit" disabled={!gifUrl.trim()}>
            Надіслати
          </button>
          <button type="button" className="btn-ghost" aria-label="Закрити поле GIF" onClick={closeGifInput}>
            <X size={16} />
          </button>
        </form>
      )}
      {showPollForm && (
        <form className="poll-composer" onSubmit={onSubmitPoll} onKeyDown={(e) => onFormKeyDown(e, closePollForm)}>
          <input
            value={pollQuestion}
            onChange={(e) => setPollQuestion(e.target.value)}
            placeholder="Питання опитування" aria-label="Питання опитування"
            maxLength={200}
            autoFocus
          />
          {pollOptions.map((opt, i) => (
            <div className="poll-composer-option" key={i}>
              <input
                value={opt}
                onChange={(e) => setPollOptions((prev) => prev.map((o, j) => (j === i ? e.target.value : o)))}
                placeholder={`Варіант ${i + 1}`} aria-label={`Варіант ${i + 1}`}
                maxLength={100}
              />
              {pollOptions.length > MIN_POLL_OPTIONS && (
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Видалити варіант"
                  onClick={() => setPollOptions((prev) => prev.filter((_, j) => j !== i))}
                >
                  <X size={16} />
                </button>
              )}
            </div>
          ))}
          <div className="poll-composer-actions">
            {pollOptions.length < MAX_POLL_OPTIONS && (
              <button type="button" className="btn-ghost" onClick={() => setPollOptions((prev) => [...prev, ""])}>
                + Варіант
              </button>
            )}
            <button className="btn-primary" type="submit">
              Створити опитування
            </button>
            <button type="button" className="btn-ghost" onClick={closePollForm}>
              Скасувати
            </button>
          </div>
        </form>
      )}
      {voiceActive ? (
        <div className="message-input-bar voice-recording-bar" role="group" aria-label="Запис голосового повідомлення">
          <button
            type="button"
            className="icon-btn voice-cancel-btn"
            onClick={voice.cancel}
            aria-label="Скасувати запис"
            title="Скасувати (Esc)"
          >
            <Trash2 size={18} />
            <span>Скасувати</span>
          </button>
          <div className="voice-rec-status" aria-live="polite">
            <span className={`voice-rec-dot${voice.state === "recording" ? " live" : ""}`} aria-hidden="true" />
            {voice.state === "starting" ? (
              <span className="voice-rec-label">Доступ до мікрофона…</span>
            ) : voice.state === "processing" ? (
              <span className="voice-rec-label">Обробка…</span>
            ) : (
              <span className="voice-rec-time">
                {formatVoiceTime(voice.elapsedMs / 1000)}
                <span className="voice-rec-limit"> / {formatVoiceTime(MAX_VOICE_SECONDS)}</span>
              </span>
            )}
          </div>
          <div className="voice-rec-meter" aria-hidden="true">
            <div style={{ width: `${Math.min(100, (voice.elapsedMs / (MAX_VOICE_SECONDS * 1000)) * 100)}%` }} />
          </div>
          <button
            type="button"
            className="send-btn"
            onClick={voice.stop}
            disabled={voice.state !== "recording"}
            aria-label="Надіслати голосове повідомлення"
            title="Зупинити й надіслати"
          >
            <Send size={18} />
          </button>
        </div>
      ) : (
      <form className="message-input-bar" onSubmit={submit}>
        <label className="icon-btn message-media-btn" title="Надіслати фото (можна також вставити Ctrl+V або перетягнути)">
          {uploadingPhoto ? "…" : <ImageIcon size={17} />}
          <input type="file" accept="image/*" hidden disabled={disabled || uploadingPhoto} onChange={onPickPhoto} />
        </label>
        <button
          type="button"
          className="icon-btn message-media-btn"
          title="Надіслати GIF за посиланням" aria-label="Надіслати GIF за посиланням"
          disabled={disabled}
          onClick={() => setShowGifInput((v) => !v)}
        >
          GIF
        </button>
        {onSendPoll && (
          <button
            type="button"
            className="icon-btn message-media-btn"
            title="Створити опитування" aria-label="Створити опитування"
            disabled={disabled}
            onClick={() => setShowPollForm((v) => !v)}
          >
            <BarChart3 size={17} />
          </button>
        )}
        <textarea
          ref={textareaRef}
          className="message-input"
          value={value}
          placeholder="Написати повідомлення…" aria-label="Повідомлення"
          rows={1}
          maxLength={MAX_MESSAGE_LENGTH}
          onChange={(e) => handleChange(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          disabled={disabled}
        />
        {onSendVoice && !value.trim() ? (
          <button
            className="send-btn mic-btn"
            type="button"
            aria-label="Записати голосове повідомлення"
            title={`Записати голосове (до ${MAX_VOICE_SECONDS} с)`}
            disabled={disabled}
            onClick={() => {
              setMediaError(null);
              void voice.start();
            }}
          >
            <Mic size={19} />
          </button>
        ) : (
          <button
            className="send-btn"
            type="submit"
            aria-label="Надіслати"
            disabled={disabled || !value.trim()}
            // Keep the textarea focused (and the mobile keyboard open) when tapping send.
            onMouseDown={(e) => e.preventDefault()}
          >
            <Send size={18} />
          </button>
        )}
      </form>
      )}
    </div>
  );
}
