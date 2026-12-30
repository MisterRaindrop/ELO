import { useCallback, useEffect, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";

export interface DictationSession {
  stop(): void;
}

export interface DictationAdapter {
  readonly supported: boolean;
  start(options: {
    language: Language;
    onInterim?: (text: string) => void;
    onFinal: (text: string) => void;
    onError: (message: string) => void;
    onEnd: () => void;
  }): DictationSession;
}

interface SpeechRecognitionAlternativeLike {
  transcript?: string;
}

interface SpeechRecognitionResultLike {
  isFinal?: boolean;
  0?: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex?: number;
  results?: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionErrorEventLike {
  error?: string;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort?(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function resolveBrowserSpeechRecognition(): SpeechRecognitionCtor | undefined {
  if (typeof window === "undefined") return undefined;
  const host = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return host.SpeechRecognition ?? host.webkitSpeechRecognition;
}

function createBrowserDictationAdapter(): DictationAdapter {
  const Ctor = resolveBrowserSpeechRecognition();
  if (!Ctor) {
    return {
      supported: false,
      start: () => ({ stop: () => undefined }),
    };
  }
  return {
    supported: true,
    start({ language, onInterim, onFinal, onError, onEnd }) {
      const recognition = new Ctor();
      recognition.lang = language === "zh-CN" ? "zh-CN" : "en-US";
      recognition.continuous = true;
      recognition.interimResults = true;
      let stopped = false;

      recognition.onresult = (event) => {
        const results = event.results;
        if (!results) return;
        const startIndex = typeof event.resultIndex === "number" ? event.resultIndex : 0;
        const finals: string[] = [];
        const interims: string[] = [];
        for (let i = startIndex; i < results.length; i += 1) {
          const item = results[i];
          const text = item?.[0]?.transcript?.trim();
          if (!text) continue;
          if (item?.isFinal) finals.push(text);
          else interims.push(text);
        }
        onInterim?.(interims.join(" "));
        if (finals.length > 0) onFinal(finals.join(" "));
      };
      recognition.onerror = (event) => {
        const code = event.error || "unknown";
        if (code === "aborted" && stopped) return;
        const zh = language === "zh-CN";
        const message = code === "not-allowed" || code === "service-not-allowed"
          ? (zh ? "麦克风权限被拒绝，请在系统设置中允许访问麦克风" : "Microphone permission denied")
          : code === "no-speech"
            ? (zh ? "未检测到语音输入" : "No speech detected")
            : (zh ? `语音输入失败（${code}）` : `Dictation error (${code})`);
        onError(message);
      };
      recognition.onend = () => {
        onEnd();
      };
      try {
        recognition.start();
      } catch (error) {
        onError(error instanceof Error ? error.message : String(error));
        onEnd();
      }
      return {
        stop() {
          stopped = true;
          try {
            recognition.stop();
          } catch {
            // Ignore stop errors if already ended.
          }
        },
      };
    },
  };
}

export function ChatDictationButton({
  language,
  disabled = false,
  adapter,
  menuOpen,
  onStart,
  onTranscript,
  onError,
}: {
  language: Language;
  disabled?: boolean;
  adapter?: DictationAdapter;
  menuOpen?: boolean;
  onStart?(): void;
  onTranscript(text: string): void;
  onError?(message: string): void;
}): React.JSX.Element | null {
  const resolved = adapter ?? createBrowserDictationAdapter();
  const [recording, setRecording] = useState(false);
  const [interim, setInterim] = useState("");
  const sessionRef = useRef<DictationSession | null>(null);
  const sessionSeqRef = useRef(0);
  const onTranscriptRef = useRef(onTranscript);
  const onErrorRef = useRef(onError);
  onTranscriptRef.current = onTranscript;
  onErrorRef.current = onError;

  const stopSession = useCallback((): void => {
    sessionSeqRef.current += 1;
    const active = sessionRef.current;
    sessionRef.current = null;
    if (active) active.stop();
    setRecording(false);
    setInterim("");
  }, []);

  useEffect(() => {
    if (disabled && sessionRef.current) stopSession();
  }, [disabled, stopSession]);

  useEffect(() => () => {
    sessionSeqRef.current += 1;
    if (sessionRef.current) {
      sessionRef.current.stop();
      sessionRef.current = null;
    }
  }, []);

  if (!resolved.supported || (menuOpen === false && !recording)) return null;

  const zh = language === "zh-CN";
  const label = recording
    ? (zh ? "停止语音听写" : "Stop voice dictation")
    : (zh ? "语音听写" : "Voice dictation");

  const toggle = (): void => {
    if (recording) {
      stopSession();
      return;
    }
    if (disabled) return;
    const seq = ++sessionSeqRef.current;
    setRecording(true);
    setInterim("");
    onStart?.();
    sessionRef.current = resolved.start({
      language,
      onInterim: (text) => {
        if (sessionSeqRef.current !== seq) return;
        setInterim(text);
      },
      onFinal: (text) => {
        if (sessionSeqRef.current !== seq) return;
        setInterim("");
        if (text.trim()) onTranscriptRef.current(text.trim());
      },
      onError: (message) => {
        if (sessionSeqRef.current !== seq) return;
        onErrorRef.current?.(message);
      },
      onEnd: () => {
        if (sessionSeqRef.current !== seq) return;
        sessionRef.current = null;
        setRecording(false);
        setInterim("");
      },
    });
  };

  return (
    <button
      type="button"
      className={`chat-composer__dictate${recording ? " chat-composer__dictate--recording" : ""}`}
      aria-label={label}
      aria-pressed={recording}
      title={interim ? `${label}: ${interim}` : label}
      disabled={disabled}
      onClick={toggle}
    >
      <svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
        <rect x="8.8" y="3.2" width="6.4" height="10.6" rx="3.2" />
        <path d="M5.4 11.4a6.6 6.6 0 0 0 13.2 0M12 18v3M9.2 21h5.6" />
      </svg>
      {menuOpen ? label : null}
    </button>
  );
}
