import { ChangeEvent, useEffect, useRef, useState } from "react";
import { Mic, Pause, Play } from "lucide-react";
import { voicePlayback } from "../utils/exclusivePlayback";
import { effectiveDuration, formatVoiceTime, isVoiceDataUrl, playbackFraction, voiceMimeOf } from "../utils/voice";

interface Props {
  /** data:audio/...;base64,... */
  src: string;
  /** stored length in seconds (WebM from MediaRecorder reports Infinity) */
  duration?: number | null;
}

/** Voice message player: play/pause, a seekable progress bar and
 * elapsed/total time. Only one voice message in the app plays at a time. */
export default function VoicePlayer({ src, duration }: Props) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const rafRef = useRef<number | null>(null);
  // a seek made before the metadata arrived, applied once it has
  const pendingSeek = useRef<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [current, setCurrent] = useState(0);
  const [reported, setReported] = useState(NaN);
  const [started, setStarted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = isVoiceDataUrl(src);
  const total = effectiveDuration(duration, reported);

  // The <audio> element is created on first play, not per rendered bubble -
  // a chat full of voice messages must not decode them all up front.
  function ensureAudio(): HTMLAudioElement | null {
    if (audioRef.current) return audioRef.current;
    if (!valid) return null;
    const a = new Audio();
    a.preload = "auto";
    const mime = voiceMimeOf(src);
    if (mime && a.canPlayType(mime) === "") {
      setError("Цей браузер не відтворює такий формат запису");
      return null;
    }
    a.src = src;
    a.onplay = () => {
      voicePlayback.claim(a);
      setPlaying(true);
      tick();
    };
    a.onpause = () => {
      setPlaying(false);
      stopTick();
      setCurrent(a.currentTime);
    };
    a.onended = () => {
      setPlaying(false);
      stopTick();
      setCurrent(0);
      setStarted(false);
      voicePlayback.release(a);
    };
    a.onloadedmetadata = () => {
      setReported(a.duration);
      if (pendingSeek.current !== null) {
        try {
          a.currentTime = pendingSeek.current;
        } catch {
          /* ignore - starts from the beginning */
        }
        pendingSeek.current = null;
      }
    };
    a.ondurationchange = () => setReported(a.duration);
    a.onerror = () => {
      setPlaying(false);
      stopTick();
      setError("Не вдалося відтворити запис");
    };
    audioRef.current = a;
    return a;
  }

  function tick() {
    stopTick();
    const step = () => {
      const a = audioRef.current;
      if (!a) return;
      setCurrent(a.currentTime);
      rafRef.current = requestAnimationFrame(step);
    };
    rafRef.current = requestAnimationFrame(step);
  }

  function stopTick() {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
  }

  function toggle() {
    const a = ensureAudio();
    if (!a) return;
    if (!a.paused) {
      a.pause();
      return;
    }
    setError(null);
    setStarted(true);
    voicePlayback.claim(a);
    a.play().catch((err: unknown) => {
      // AbortError = paused again before it began; anything else is a real failure
      if ((err as { name?: string })?.name !== "AbortError") setError("Не вдалося відтворити запис");
      setPlaying(false);
    });
  }

  function onSeek(e: ChangeEvent<HTMLInputElement>) {
    const t = Number(e.target.value);
    if (!Number.isFinite(t)) return;
    setCurrent(t);
    setStarted(true);
    const a = ensureAudio();
    if (!a) return;
    if (a.readyState < 1) pendingSeek.current = t;
    try {
      a.currentTime = t;
    } catch {
      /* not seekable yet - applied on loadedmetadata */
    }
  }

  // stop and free the audio when the bubble goes away (chat switch, delete)
  useEffect(() => {
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      const a = audioRef.current;
      if (a) {
        a.pause();
        voicePlayback.release(a);
        a.removeAttribute("src");
        a.load();
        audioRef.current = null;
      }
    };
  }, []);

  const fraction = playbackFraction(current, total);
  const shownTime = started || playing ? formatVoiceTime(current) : formatVoiceTime(total);

  if (!valid) {
    return (
      <div className="voice-player voice-player--broken">
        <Mic size={16} className="inline-icon" /> Голосове повідомлення недоступне
      </div>
    );
  }

  return (
    <div className={`voice-player${playing ? " playing" : ""}`}>
      <button
        type="button"
        className="voice-play-btn"
        onClick={toggle}
        aria-label={playing ? "Пауза" : "Відтворити голосове повідомлення"}
        title={playing ? "Пауза" : "Відтворити"}
      >
        {playing ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" className="voice-play-icon" />}
      </button>
      <div className="voice-body">
        <input
          type="range"
          className="voice-progress"
          min={0}
          max={total > 0 ? total : 1}
          step={0.05}
          value={total > 0 ? Math.min(current, total) : 0}
          onChange={onSeek}
          disabled={total <= 0}
          aria-label="Перемотати голосове повідомлення"
          aria-valuetext={`${formatVoiceTime(current)} з ${formatVoiceTime(total)}`}
          style={{ ["--voice-progress" as string]: `${fraction * 100}%` }}
        />
        <div className="voice-meta">
          <span className="voice-time">
            {shownTime}
            {(started || playing) && total > 0 ? ` / ${formatVoiceTime(total)}` : ""}
          </span>
          {error && <span className="voice-error" role="status">{error}</span>}
        </div>
      </div>
    </div>
  );
}
