import { useCallback, useEffect, useRef, useState } from "react";
import {
  MAX_VOICE_SECONDS,
  MIN_VOICE_MS,
  VOICE_BITS_PER_SECOND,
  VOICE_TOO_BIG,
  VOICE_TOO_SHORT,
  VOICE_UNSUPPORTED,
  describeMicError,
  maxVoiceBytes,
  pickVoiceMimeType,
  toVoiceDataUrl,
  voiceDurationSeconds,
  voiceFitsLimit,
} from "../utils/voice";

export type VoiceRecorderState = "idle" | "starting" | "recording" | "processing";

interface Options {
  /** a finished recording, ready to send */
  onComplete: (dataUrl: string, durationSec: number) => void;
  onError: (message: string) => void;
}

/** Whether this browser can record audio at all (secure context + APIs). */
export function canRecordVoice(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof MediaRecorder !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia
  );
}

interface Session {
  stream: MediaStream | null;
  recorder: MediaRecorder | null;
  chunks: Blob[];
  bytes: number;
  startedAt: number;
  /** what to do when the recorder finishes: send it or throw it away */
  send: boolean;
  timer: number | null;
  mimeType: string;
  /** stop() already requested - waiting for the recorder's onstop */
  stopping: boolean;
}

function readAsBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result ?? "");
      resolve(url.slice(url.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.readAsDataURL(blob);
  });
}

/**
 * Tap-to-record voice messages with MediaRecorder. `start()` asks for the
 * mic, `stop()` finishes and hands the clip to `onComplete`, `cancel()`
 * throws it away. The microphone is released (every track stopped) on
 * stop, cancel, an error and unmount - the browser's "recording" indicator
 * must never stay on.
 */
export function useVoiceRecorder({ onComplete, onError }: Options) {
  const [state, setState] = useState<VoiceRecorderState>("idle");
  const [elapsedMs, setElapsedMs] = useState(0);
  const session = useRef<Session | null>(null);
  // the latest callbacks, so a recording started earlier calls the current ones
  const callbacks = useRef({ onComplete, onError });
  callbacks.current = { onComplete, onError };
  const mounted = useRef(true);

  const release = useCallback((s: Session) => {
    if (s.timer !== null) window.clearInterval(s.timer);
    s.timer = null;
    s.stream?.getTracks().forEach((t) => t.stop());
    s.stream = null;
  }, []);

  const finish = useCallback(
    (s: Session, send: boolean) => {
      if (session.current !== s) return;
      if (s.stopping) {
        // cancel() while the last chunk is being flushed still wins
        if (!send) s.send = false;
        return;
      }
      s.send = send;
      const rec = s.recorder;
      if (rec && rec.state !== "inactive") {
        s.stopping = true;
        if (s.timer !== null) window.clearInterval(s.timer);
        s.timer = null;
        // onstop does the rest once the last chunk has been flushed
        try {
          rec.stop();
          return;
        } catch {
          /* fall through and clean up by hand */
        }
      }
      release(s);
      session.current = null;
      if (mounted.current) setState("idle");
    },
    [release]
  );

  const start = useCallback(async () => {
    if (session.current) return;
    if (!canRecordVoice()) {
      callbacks.current.onError(
        typeof window !== "undefined" && window.isSecureContext === false
          ? describeMicError({ name: "SecurityError" })
          : VOICE_UNSUPPORTED
      );
      return;
    }
    const s: Session = { stream: null, recorder: null, chunks: [], bytes: 0, startedAt: 0, send: false, timer: null, mimeType: "", stopping: false };
    session.current = s;
    setState("starting");
    setElapsedMs(0);

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (err) {
      if (session.current === s) {
        session.current = null;
        if (mounted.current) setState("idle");
        callbacks.current.onError(describeMicError(err));
      }
      return;
    }
    s.stream = stream;
    // cancelled (or unmounted / chat switched) while the permission prompt was open
    if (session.current !== s || !mounted.current) {
      release(s);
      return;
    }

    const mimeType = pickVoiceMimeType(MediaRecorder.isTypeSupported?.bind(MediaRecorder));
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, {
        ...(mimeType ? { mimeType } : {}),
        audioBitsPerSecond: VOICE_BITS_PER_SECOND,
      });
    } catch {
      try {
        recorder = new MediaRecorder(stream);
      } catch (err) {
        release(s);
        session.current = null;
        setState("idle");
        callbacks.current.onError(describeMicError(err));
        return;
      }
    }
    s.recorder = recorder;
    s.mimeType = recorder.mimeType || mimeType;
    const byteCap = maxVoiceBytes();

    recorder.ondataavailable = (e) => {
      if (!e.data || e.data.size === 0) return;
      s.chunks.push(e.data);
      s.bytes += e.data.size;
      // a browser that ignores the bitrate must not produce an unsendable clip
      if (s.bytes >= byteCap * 0.97 && recorder.state === "recording") finish(s, true);
    };
    recorder.onerror = () => {
      release(s);
      if (session.current === s) session.current = null;
      if (mounted.current) setState("idle");
      callbacks.current.onError("Запис перервано — спробуй ще раз");
    };
    recorder.onstop = () => {
      const durationMs = performance.now() - s.startedAt;
      release(s);
      if (session.current === s) session.current = null;
      if (!s.send || !mounted.current) {
        if (mounted.current) setState("idle");
        return;
      }
      if (durationMs < MIN_VOICE_MS || s.chunks.length === 0) {
        setState("idle");
        callbacks.current.onError(VOICE_TOO_SHORT);
        return;
      }
      setState("processing");
      const type = s.chunks[0]?.type || s.mimeType;
      const blob = new Blob(s.chunks, { type });
      readAsBase64(blob)
        .then((b64) => {
          const dataUrl = toVoiceDataUrl(type, b64);
          if (!voiceFitsLimit(dataUrl)) {
            callbacks.current.onError(VOICE_TOO_BIG);
            return;
          }
          callbacks.current.onComplete(dataUrl, voiceDurationSeconds(durationMs));
        })
        .catch(() => callbacks.current.onError("Не вдалося обробити запис"))
        .finally(() => {
          if (mounted.current) setState("idle");
        });
    };

    try {
      // a timeslice keeps chunks flowing, so the size cap above can act early
      recorder.start(1000);
    } catch (err) {
      release(s);
      session.current = null;
      setState("idle");
      callbacks.current.onError(describeMicError(err));
      return;
    }
    s.startedAt = performance.now();
    setState("recording");
    s.timer = window.setInterval(() => {
      const ms = performance.now() - s.startedAt;
      if (mounted.current) setElapsedMs(ms);
      if (ms >= MAX_VOICE_SECONDS * 1000) finish(s, true);
    }, 200);
  }, [finish, release]);

  const stop = useCallback(() => {
    if (session.current) finish(session.current, true);
  }, [finish]);

  const cancel = useCallback(() => {
    if (session.current) finish(session.current, false);
  }, [finish]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const s = session.current;
      if (s) {
        s.send = false;
        try {
          if (s.recorder && s.recorder.state !== "inactive") s.recorder.stop();
        } catch {
          /* already stopped */
        }
        release(s);
        session.current = null;
      }
    };
  }, [release]);

  return { state, elapsedMs, start, stop, cancel };
}
