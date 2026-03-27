import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type {
  DebateFormat,
  DebateSessionState,
  DebateSide,
  Difficulty,
  DebateMode,
  Speech,
  JudgeResult,
  DebateSpeaker,
  ParticipantRole,
} from "./shared";

interface SessionFormState {
  resolution: string;
  format: DebateFormat;
  side: DebateSide;
  difficulty: Difficulty;
  coachingMode: boolean;
  mode: DebateMode;
}

const defaultForm: SessionFormState = {
  resolution: "Resolved: AI deployments should require an explicit democratic mandate.",
  format: "freeform",
  side: "pro",
  difficulty: "intermediate",
  coachingMode: false,
  mode: "ai",
};

const SPEECH_PRESETS = [
  { label: "1 min", seconds: 60 },
  { label: "2 min", seconds: 120 },
  { label: "3 min", seconds: 180 },
  { label: "5 min", seconds: 300 },
  { label: "7 min", seconds: 420 },
];

const MIN_CUSTOM_MINUTES = 1;
const MAX_CUSTOM_MINUTES = 10;
const PREFERRED_VOICE_NAMES = ["Samantha", "Google US English", "Google UK English", "Victoria"];
const TTS_VOICES = [
  { label: "Alloy (balanced)", value: "alloy" },
  { label: "Verse (warm)", value: "verse" },
  { label: "Amber (bright)", value: "amber" },
];

function pickPreferredVoice(voices: SpeechSynthesisVoice[]) {
  for (const preferred of PREFERRED_VOICE_NAMES) {
    const exact = voices.find((voice) => voice.name === preferred);
    if (exact) return exact;
    const partial = voices.find((voice) => voice.name.includes(preferred));
    if (partial) return partial;
  }
  return voices[0];
}

function App() {
  const [form, setForm] = useState<SessionFormState>(defaultForm);
  const [clientId] = useState(() => {
    if (typeof window === "undefined") {
      return crypto.randomUUID();
    }
    const stored = window.localStorage.getItem("debatearena:clientId");
    if (stored) return stored;
    const id = crypto.randomUUID();
    window.localStorage.setItem("debatearena:clientId", id);
    return id;
  });
  const [session, setSession] = useState<DebateSessionState | null>(null);
  const [transcript, setTranscript] = useState<Speech[]>([]);
  const [input, setInput] = useState("");
  const [isStreaming, setIsStreaming] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [judgeResult, setJudgeResult] = useState<JudgeResult | null>(null);
  const [speechDuration, setSpeechDuration] = useState(120);
  const [customMinutes, setCustomMinutes] = useState(2);
  const [userTimerRunning, setUserTimerRunning] = useState(false);
  const [userTimerRemaining, setUserTimerRemaining] = useState(speechDuration);
  const [aiTimerRemaining, setAiTimerRemaining] = useState(0);
  const [aiTimerTotal, setAiTimerTotal] = useState(0);
  const [aiTimerRunning, setAiTimerRunning] = useState(false);
  const [audioMode, setAudioMode] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const isRecordingRef = useRef(false);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const wsRecognitionRef = useRef<any>(null);
  const wsFinalTextRef = useRef("");
  const wsActiveRef = useRef(false);
  const [audioCaptureSupported, setAudioCaptureSupported] = useState(true);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const aiAudioRef = useRef<HTMLAudioElement | null>(null);
  const aiTimerIntervalRef = useRef<number | null>(null);
  const liveDraftRef = useRef("");
  const [localLiveDraft, setLocalLiveDraft] = useState("");
  const recordingMimeTypeRef = useRef("audio/webm");
  const rollingTimerRef = useRef<number | null>(null);
  const rollingStateRef = useRef({
    inFlight: false,
    pending: false,
    seq: 0,
    latestApplied: 0,
  });
  const [aiSpeaking, setAiSpeaking] = useState(false);
  const [ttsVoice, setTtsVoice] = useState("alloy");
  const [autoSubmitRequested, setAutoSubmitRequested] = useState(false);
  const [joinCode, setJoinCode] = useState("");
  const [isJoining, setIsJoining] = useState(false);
  const initialSessionCheckRef = useRef(false);
  const [coachVisibility, setCoachVisibility] = useState<Record<DebateSpeaker, boolean>>(() => {
    if (typeof window === "undefined") {
      return { side1: true, side2: true };
    }
    try {
      const stored = window.localStorage.getItem("debatearena:coach-visibility");
      if (stored) {
        const parsed = JSON.parse(stored) as Partial<Record<DebateSpeaker, boolean>>;
        return {
          side1: parsed.side1 !== false,
          side2: parsed.side2 !== false,
        };
      }
    } catch {
      // ignore corrupted local storage and fall back to defaults
    }
    return { side1: true, side2: true };
  });

  const toggleCoachVisibility = useCallback((speaker: DebateSpeaker) => {
    setCoachVisibility((prev) => {
      const next = { ...prev, [speaker]: !prev[speaker] };
      if (typeof window !== "undefined") {
        window.localStorage.setItem("debatearena:coach-visibility", JSON.stringify(next));
      }
      return next;
    });
  }, []);

  const hasSession = Boolean(session);
  const myParticipant = useMemo(
    () => session?.participants?.find((p) => p.clientId === clientId),
    [session, clientId]
  );
  const myRole = myParticipant?.role ?? null;
  const isFriendMode = session?.mode === "friend";
  const isAudience = myRole === "audience";
  const userRole = useMemo(() => {
    if (!session) return "pro" as DebateSide;
    if (!isFriendMode) return session.side;
    if (myRole === "con") return "con";
    return "pro";
  }, [session, isFriendMode, myRole]);
  const isMyTurn =
    !session ||
    (session.mode === "friend"
      ? myRole === session.currentTurn
      : session.currentTurn === session.side);
  const canControl =
    !session ||
    (session.mode === "friend"
      ? myRole === session.currentTurn && !isAudience
      : session.currentTurn === session.side);
  const shareLink = useMemo(() => {
    if (!session) return "";
    if (typeof window === "undefined") return "";
    const url = new URL(window.location.href);
    url.searchParams.set("session", session.sessionId);
    return url.toString();
  }, [session]);

  useEffect(() => {
    if (session?.timer) {
      setUserTimerRunning(session.timer.running);
      setUserTimerRemaining(session.timer.remaining);
    } else {
      setUserTimerRunning(false);
      setUserTimerRemaining(speechDuration);
    }
  // deliberately exclude session?.timer?.remaining — the local interval handles the countdown;
  // syncing remaining on every server poll causes double-counting
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.sessionId, session?.timer?.running, speechDuration]);

  useEffect(() => {
    if (!session?.speechSeconds) return;
    if (session.speechSeconds !== speechDuration) {
      setSpeechDuration(session.speechSeconds);
      setCustomMinutes(Math.round(session.speechSeconds / 60));
    }
  }, [session?.speechSeconds]);

  useEffect(() => {
    const minutes = Math.round(speechDuration / 60);
    setCustomMinutes((prev) => {
      if (prev === minutes) return prev;
      return Math.min(MAX_CUSTOM_MINUTES, Math.max(MIN_CUSTOM_MINUTES, minutes));
    });
  }, [speechDuration]);

  useEffect(() => {
    if (!session?.timer?.running || !session.sessionId) return;
    const starter = session.timer.startedBy;
    const shouldSendTick =
      starter && myRole ? starter === myRole : session.mode !== "friend";
    const sessionId = session.sessionId;
    const id = window.setInterval(() => {
      setUserTimerRemaining((prev) => Math.max(0, prev - 1));
      if (shouldSendTick) {
        void fetch(`/api/sessions/${sessionId}/settings`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ timerCommand: "tick" }),
        }).catch(() => {});
      }
    }, 1000);
    return () => clearInterval(id);
  }, [myRole, session?.mode, session?.sessionId, session?.timer?.running, session?.timer?.startedBy]);

  const refreshTranscript = useCallback(async () => {
    if (!session) return;
    try {
      const resp = await fetch(`/api/sessions/${session.sessionId}/state`);
      if (!resp.ok) return;
      const state = (await resp.json()) as DebateSessionState;
      setTranscript(state.speeches);
      if (state.judgeResult) {
        setJudgeResult(state.judgeResult);
      }
    } catch (error) {
      console.error("Failed to refresh transcript", error);
    }
  }, [session]);

  const loadSessionState = useCallback(
    async (sessionId: string) => {
      const resp = await fetch(`/api/sessions/${sessionId}/state`);
      if (!resp.ok) {
        throw new Error("Session not found or no longer active.");
      }
      const state = (await resp.json()) as DebateSessionState;
      setSession(state);
      setTranscript(state.speeches);
      setJudgeResult(state.judgeResult ?? null);
      setForm({
        resolution: state.resolution,
        format: state.format,
        side: state.side,
        difficulty: state.difficulty,
        coachingMode: state.coachingMode,
        mode: state.mode,
      });
    },
    []
  );

  useEffect(() => {
    refreshTranscript();
  }, [refreshTranscript]);

  useEffect(() => {
    const sessionId = session?.sessionId;
    if (!sessionId) return;
    const id = window.setInterval(() => {
      loadSessionState(sessionId).catch(() => {});
    }, 2000);
    return () => window.clearInterval(id);
  }, [session?.sessionId, loadSessionState]);

  useEffect(() => {
    if (form.mode === "friend" && form.side !== "pro") {
      setForm((prev) => ({ ...prev, side: "pro" }));
    }
  }, [form.mode, form.side]);
  useEffect(() => {
    if (initialSessionCheckRef.current) return;
    initialSessionCheckRef.current = true;
    const params = new URLSearchParams(window.location.search);
    const sessionId = params.get("session");
    if (sessionId) {
      setJoinCode(sessionId);
      loadSessionState(sessionId).catch((error) => {
        console.error("Failed to join session from URL", error);
        setStatusMessage("Unable to join session from link.");
      });
    }
  }, [loadSessionState]);

  const handleCreateSession = useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      setStatusMessage("Creating session...");
      setJudgeResult(null);
      try {
        const resp = await fetch("/api/sessions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(form),
        });
        if (!resp.ok) {
          throw new Error(`Failed to create session (${resp.status})`);
        }
        const nextSession = (await resp.json()) as DebateSessionState;
        setSession(nextSession);
        setForm({
          resolution: nextSession.resolution,
          format: nextSession.format,
          side: nextSession.side,
          difficulty: nextSession.difficulty,
          coachingMode: nextSession.coachingMode,
          mode: nextSession.mode,
        });
        setTranscript([]);
        setStatusMessage(null);
        setUserTimerRunning(false);
        setUserTimerRemaining(speechDuration);
      } catch (err) {
        setStatusMessage((err as Error).message);
      }
    },
    [form, speechDuration]
  );

  const handleJoinSession = useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (!joinCode.trim()) return;
      setIsJoining(true);
      setStatusMessage("Joining session...");
      try {
        await loadSessionState(joinCode.trim());
        setStatusMessage(null);
      } catch (error) {
        setStatusMessage((error as Error).message);
      } finally {
        setIsJoining(false);
      }
    },
    [joinCode, loadSessionState]
  );

  const joinSessionAs = useCallback(
    async (role: ParticipantRole) => {
      if (!session) return;
      try {
        const resp = await fetch(`/api/sessions/${session.sessionId}/join`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clientId, role }),
        });
        if (!resp.ok) {
          const payload = (await resp.json().catch(() => null)) as { error?: string } | null;
          throw new Error(payload?.error ?? "Unable to join side.");
        }
        await loadSessionState(session.sessionId);
        setStatusMessage(null);
      } catch (error) {
        setStatusMessage((error as Error).message);
      }
    },
    [clientId, loadSessionState, session]
  );

  const pushSpeechSeconds = useCallback(
    async (seconds: number) => {
      if (!session) return;
      try {
        await fetch(`/api/sessions/${session.sessionId}/settings`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ speechSeconds: seconds }),
        });
      } catch (error) {
        console.error("Failed to sync timer length", error);
      }
    },
    [session]
  );

  const pushDraft = useCallback(
    async (content: string, roleOverride?: ParticipantRole) => {
      if (!session || session.mode !== "friend") return;
      const roleToUse = roleOverride ?? myRole;
      if (!roleToUse || roleToUse === "audience") return;
      try {
        await fetch(`/api/sessions/${session.sessionId}/draft`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ role: roleToUse, content }),
        });
      } catch (error) {
        console.error("Failed to sync draft", error);
      }
    },
    [myRole, session]
  );

  const handlePresetDuration = useCallback(
    (seconds: number) => {
      setSpeechDuration(seconds);
      if (session) {
        void pushSpeechSeconds(seconds);
      }
    },
    [session, pushSpeechSeconds]
  );

  const handleCustomMinutesChange = useCallback(
    (minutes: number) => {
      if (Number.isNaN(minutes)) return;
      const clamped = Math.min(MAX_CUSTOM_MINUTES, Math.max(MIN_CUSTOM_MINUTES, minutes));
      setCustomMinutes(clamped);
      const seconds = clamped * 60;
      setSpeechDuration(seconds);
      if (session) {
        void pushSpeechSeconds(seconds);
      }
    },
    [session, pushSpeechSeconds]
  );

  useEffect(() => {
    if (!session || session.mode !== "friend") return;
    if (!myRole || myRole === "audience") return;
    if (!canControl) return;
    const id = window.setTimeout(() => {
      void pushDraft(input.trim());
    }, 500);
    return () => window.clearTimeout(id);
  }, [session, myRole, canControl, input, pushDraft]);

  const startUserTimer = useCallback(() => {
    if (!session || !session.timer) return;
    if (session.timer.running) return;
    const remaining = session.timer.remaining ?? session.speechSeconds;
    setUserTimerRemaining(remaining);
    setUserTimerRunning(true);
    void fetch(`/api/sessions/${session.sessionId}/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        timerCommand: "start",
        timerContext: { role: myRole },
      }),
    }).catch(() => {});
  }, [myRole, session]);

  const submitUserTimer = useCallback(() => {
    if (!session) return;
    void fetch(`/api/sessions/${session.sessionId}/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        timerCommand: "submit",
      }),
    }).catch(() => {});
  }, [session]);

  const stopAiTimer = useCallback(() => {
    if (aiTimerIntervalRef.current) {
      window.clearInterval(aiTimerIntervalRef.current);
      aiTimerIntervalRef.current = null;
    }
    setAiTimerRunning(false);
    setAiTimerRemaining(0);
    setAiTimerTotal(0);
  }, []);

  const startAiTimer = useCallback(
    (seconds: number) => {
      stopAiTimer();
      const clamped = Math.max(5, Math.min(600, Math.round(seconds)));
      setAiTimerTotal(clamped);
      setAiTimerRemaining(clamped);
      setAiTimerRunning(true);
      aiTimerIntervalRef.current = window.setInterval(() => {
        setAiTimerRemaining((prev) => {
          if (prev <= 1) {
            if (aiTimerIntervalRef.current) {
              window.clearInterval(aiTimerIntervalRef.current);
              aiTimerIntervalRef.current = null;
            }
            setAiTimerRunning(false);
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
    },
    [stopAiTimer]
  );

  useEffect(() => stopAiTimer, [stopAiTimer]);

  const stopAiSpeech = useCallback(() => {
    if (aiAudioRef.current) {
      aiAudioRef.current.pause();
      aiAudioRef.current.src = "";
      aiAudioRef.current = null;
    }
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
    stopAiTimer();
    setAiSpeaking(false);
  }, [stopAiTimer]);

  const speakAiReply = useCallback(
    async (text: string) => {
      if (!audioMode || !text.trim()) return;
      stopAiSpeech();
      setAiSpeaking(true);
      const wordCount = text.trim().split(/\s+/).length;
      const estimatedSeconds = Math.max(5, Math.round((wordCount / 60) * 60));
      startAiTimer(estimatedSeconds);
      try {
        const resp = await fetch("/api/audio/tts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text, voice: ttsVoice }),
        });
        if (!resp.ok) {
          throw new Error("Remote TTS failed");
        }
        const data = (await resp.json()) as { audioBase64?: string; mimeType?: string };
        if (!data.audioBase64) {
          throw new Error("Remote TTS returned no audio");
        }
        const audio = new Audio(`data:${data.mimeType ?? "audio/mpeg"};base64,${data.audioBase64}`);
        aiAudioRef.current = audio;
        audio.onended = () => {
          setAiSpeaking(false);
          stopAiTimer();
        };
        audio.onerror = () => {
          setAiSpeaking(false);
          aiAudioRef.current = null;
          stopAiTimer();
        };
        await audio.play();
      } catch (error) {
        console.error("TTS playback failed", error);
        if (typeof window !== "undefined" && "speechSynthesis" in window) {
          const synth = window.speechSynthesis;
          synth.cancel();
          const utterance = new SpeechSynthesisUtterance(text);
          const voice = pickPreferredVoice(synth.getVoices());
          if (voice) utterance.voice = voice;
          utterance.rate = 0.85;
          utterance.onend = () => {
            setAiSpeaking(false);
            stopAiTimer();
          };
          utterance.onerror = () => {
            setAiSpeaking(false);
            stopAiTimer();
          };
          synth.speak(utterance);
          return;
        }
        setAiSpeaking(false);
        stopAiTimer();
      }
    },
    [audioMode, startAiTimer, stopAiSpeech, stopAiTimer, ttsVoice]
  );

  const formatSeconds = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}:${secs.toString().padStart(2, "0")}`;
  };

  const pushLiveChunk = useCallback(
    (text: string) => {
      setInput(text);
      setLocalLiveDraft(text);
      liveDraftRef.current = text;
      if (session?.mode === "friend" && myRole && myRole !== "audience") {
        void fetch(`/api/sessions/${session.sessionId}/live-chunk`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ role: myRole, text }),
        }).catch(() => {});
      }
    },
    [myRole, session?.mode, session?.sessionId]
  );

  const startWebSpeech = useCallback(() => {
    if (typeof window === "undefined") return false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const SR = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition ?? null;
    if (!SR) return false;
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const recognition = new SR() as any;
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.lang = "en-US";
      wsFinalTextRef.current = "";
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      recognition.onresult = (event: any) => {
        let interim = "";
        for (let i = event.resultIndex; i < event.results.length; i++) {
          if (event.results[i].isFinal) {
            wsFinalTextRef.current += event.results[i][0].transcript + " ";
          } else {
            interim += event.results[i][0].transcript;
          }
        }
        const combined = (wsFinalTextRef.current + interim).trim();
        if (combined) pushLiveChunk(combined);
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      recognition.onerror = (event: any) => {
        if (event.error !== "no-speech" && event.error !== "aborted") {
          console.error("[WebSpeech] error:", event.error);
        }
      };
      recognition.start();
      wsRecognitionRef.current = recognition;
      wsActiveRef.current = true;
      return true;
    } catch {
      return false;
    }
  }, [pushLiveChunk]);

  const stopWebSpeech = useCallback(() => {
    if (wsRecognitionRef.current) {
      try { wsRecognitionRef.current.stop(); } catch { /* ignore */ }
      wsRecognitionRef.current = null;
    }
    wsActiveRef.current = false;
  }, []);

  const requestTranscription = useCallback(async (blob: Blob) => {
    const formData = new FormData();
    formData.append("audio", blob, `speech-${Date.now()}.webm`);
    const resp = await fetch("/api/audio/stt", {
      method: "POST",
      body: formData,
    });
    if (!resp.ok) {
      const rawBody = await resp.text();
      let message = rawBody || "Transcription failed.";
      try {
        const data = JSON.parse(rawBody) as { error?: string };
        if (data.error) {
          message = data.error;
        }
      } catch {
        // ignore JSON parse errors, fall back to raw body
      }
      throw new Error(message);
    }
    const data = (await resp.json()) as { text?: string };
    return data.text?.trim() ?? "";
  }, []);
  const applyLiveTranscript = useCallback(
    (text: string) => {
      if (!text) return;
      pushLiveChunk(text);
    },
    [pushLiveChunk]
  );

  const resetRollingState = useCallback(() => {
    rollingStateRef.current.inFlight = false;
    rollingStateRef.current.pending = false;
    rollingStateRef.current.seq = 0;
    rollingStateRef.current.latestApplied = 0;
  }, []);

  const cancelRollingSchedule = useCallback(() => {
    if (rollingTimerRef.current) {
      window.clearTimeout(rollingTimerRef.current);
      rollingTimerRef.current = null;
    }
  }, []);

  const recordingSessionRef = useRef(0);

  const runRollingTranscription = useCallback(async () => {
    if (!audioChunksRef.current.length) return;
    if (!isRecordingRef.current) return;
    const state = rollingStateRef.current;
    if (state.inFlight) {
      state.pending = true;
      return;
    }
    const blob = new Blob(audioChunksRef.current, {
      type: recordingMimeTypeRef.current || "audio/webm",
    });
    if (blob.size < 2000) return;
    const activeRecording = recordingSessionRef.current;
    state.inFlight = true;
    const seq = ++state.seq;
    try {
      const partial = await requestTranscription(blob);
      if (!partial) return;
      if (activeRecording !== recordingSessionRef.current) return;
      if (seq >= state.latestApplied) {
        state.latestApplied = seq;
        applyLiveTranscript(partial);
      }
    } catch (error) {
      console.error("Rolling transcription failed", error);
    } finally {
      state.inFlight = false;
      if (state.pending) {
        state.pending = false;
        void runRollingTranscription();
      }
    }
  }, [applyLiveTranscript, requestTranscription]);

  const scheduleRollingTranscription = useCallback(() => {
    if (!audioMode) return;
    if (rollingTimerRef.current) {
      window.clearTimeout(rollingTimerRef.current);
    }
    rollingTimerRef.current = window.setTimeout(() => {
      rollingTimerRef.current = null;
      void runRollingTranscription();
    }, 400);
  }, [audioMode, runRollingTranscription]);

  useEffect(() => {
    return () => {
      cancelRollingSchedule();
    };
  }, [cancelRollingSchedule]);

  const finalizeTranscription = useCallback(() => {
    cancelRollingSchedule();
    resetRollingState();
    // Text is already in the input box from live transcription — just clear internal state
    wsFinalTextRef.current = "";
    audioChunksRef.current = [];
    recordingSessionRef.current += 1;
    setLocalLiveDraft("");
    liveDraftRef.current = "";
    if (session?.mode === "friend") {
      void pushDraft("");
      if (myRole && myRole !== "audience") {
        void fetch(`/api/sessions/${session.sessionId}/live-chunk`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ role: myRole, text: "" }),
        }).catch(() => {});
      }
    }
  }, [
    cancelRollingSchedule,
    myRole,
    pushDraft,
    resetRollingState,
    session?.mode,
    session?.sessionId,
  ]);

  const stopRecording = useCallback(() => {
    stopWebSpeech();
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      recorder.stop();
    }
    mediaRecorderRef.current = null;
    const stream = mediaStreamRef.current;
    if (stream) {
      stream.getTracks().forEach((track) => track.stop());
      mediaStreamRef.current = null;
    }
    isRecordingRef.current = false;
    setIsRecording(false);
    cancelRollingSchedule();
  }, [cancelRollingSchedule, stopWebSpeech]);

  const startRecording = useCallback(async () => {
    if (!audioMode) return;
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === "undefined"
    ) {
      setAudioCaptureSupported(false);
      setStatusMessage("Audio recording not supported in this browser.");
      return;
    }
    try {
      setAutoSubmitRequested(false);
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;
      let recorder: MediaRecorder;
      try {
        recorder = new MediaRecorder(stream, { mimeType: "audio/webm;codecs=opus" });
      } catch {
        recorder = new MediaRecorder(stream);
      }
      recordingMimeTypeRef.current = recorder.mimeType || "audio/webm";
      audioChunksRef.current = [];
      liveDraftRef.current = "";
      setLocalLiveDraft("");
      recordingSessionRef.current += 1;
      resetRollingState();
      cancelRollingSchedule();
      // Start Web Speech API for live display; fall back to rolling Whisper if unavailable
      const wsStarted = startWebSpeech();
      recorder.ondataavailable = (event) => {
        if (event.data?.size > 0) {
          audioChunksRef.current.push(event.data);
          // Only run rolling Whisper when Web Speech isn't available
          if (!wsStarted) scheduleRollingTranscription();
        }
      };
      recorder.onerror = (event) => {
        console.error("Recorder error", event);
        audioChunksRef.current = [];
        setStatusMessage("Recording error. Please try again.");
        stopRecording();
      };
      recorder.onstop = () => {
        cancelRollingSchedule();
        void finalizeTranscription();
      };
      recorder.start(1000);
      mediaRecorderRef.current = recorder;
      isRecordingRef.current = true;
      setIsRecording(true);
      if (
        session &&
        !session.timer?.running &&
        myRole &&
        myRole !== "audience" &&
        myRole === session.currentTurn
      ) {
        startUserTimer();
      }
    } catch (error) {
      console.error("Failed to start recording", error);
      setAudioCaptureSupported(false);
      setStatusMessage("Microphone permission denied or unavailable.");
    }
  }, [
    audioMode,
    cancelRollingSchedule,
    finalizeTranscription,
    myRole,
    resetRollingState,
    scheduleRollingTranscription,
    session,
    startUserTimer,
    startWebSpeech,
  ]);

  const handleToggleRecording = useCallback(() => {
    if (!audioMode || isTranscribing || !canControl) return;
    if (isRecording) {
      stopRecording();
    } else {
      void startRecording();
    }
  }, [audioMode, canControl, isRecording, isTranscribing, startRecording, stopRecording]);

  useEffect(() => {
    if (!audioMode) {
      stopRecording();
      stopAiSpeech();
      return;
    }
    const supported =
      typeof navigator !== "undefined" &&
      !!navigator.mediaDevices?.getUserMedia &&
      typeof MediaRecorder !== "undefined";
    setAudioCaptureSupported(supported);
    if (!supported) {
      setStatusMessage("Audio recording not supported in this browser. Try Chrome desktop.");
    }
  }, [audioMode, stopAiSpeech, stopRecording]);

  const latestUserCoach = transcript
    .filter((s) => s.speechType === "coach-user")
    .slice(-1)[0];
  const latestAiCoach = transcript
    .filter((s) => s.speechType === "coach-ai")
    .slice(-1)[0];
  const liveDraftSpeech = useMemo(() => {
    if (session?.mode !== "friend") return null;
    if (!session.liveDrafts) return null;
    let entry: { role: ParticipantRole; content: string } | null = null;
    for (const role of ["pro", "con"] as ParticipantRole[]) {
      const liveDrafts = session.liveDrafts ?? {};
      const content = liveDrafts[role];
      if (content && content.trim()) {
        if (!entry || role !== myRole) {
          entry = { role, content };
        }
      }
    }
    if (!entry) return null;
    const speakerTag: Speech["speaker"] = entry.role === "con" ? "ai" : "user";
    return {
      id: `live-${entry.role}`,
      speaker: speakerTag,
      content: entry.content,
      createdAt: Date.now(),
      speechType: entry.role === "con" ? "live-con" : "live-pro",
    } as Speech;
  }, [myRole, session?.liveDrafts, session?.mode]);

  const localLiveSpeech = useMemo(() => {
    if (!localLiveDraft.trim()) return null;
    const speakerRole: ParticipantRole =
      session?.mode === "friend" ? (myRole === "con" ? "con" : "pro") : session?.side ?? "pro";
    const speakerTag: Speech["speaker"] = speakerRole === "con" ? "ai" : "user";
    return {
      id: "local-live",
      speaker: speakerTag,
      content: localLiveDraft,
      createdAt: Date.now(),
      speechType: speakerRole === "con" ? "live-con" : "live-pro",
    } as Speech;
  }, [localLiveDraft, myRole, session?.mode, session?.side]);

  const displayTranscript = useMemo(() => {
    const base = transcript.filter((s) => !s.speechType?.startsWith("coach"));
    const augmented = [...base];
    if (liveDraftSpeech && session?.mode === "friend") {
      const liveRole = liveDraftSpeech.speechType?.includes("live-con") ? "con" : "pro";
      if (!myRole || liveRole !== myRole) {
        augmented.push(liveDraftSpeech);
      }
    }
    if (localLiveSpeech) {
      augmented.push(localLiveSpeech);
    }
    return augmented;
  }, [
    liveDraftSpeech,
    localLiveSpeech,
    myRole,
    session?.draft?.role,
    session?.mode,
    transcript,
  ]);
  const speakerLabel = useCallback(
    (speaker: Speech["speaker"]) => {
      if (speaker === "user") {
        return session?.mode === "friend" ? "Side 1" : "User";
      }
      if (speaker === "ai") {
        return session?.mode === "friend" ? "Side 2" : "AI";
      }
      if (speaker === "judge") {
        return "Coach";
      }
      return "Speaker";
    },
    [session?.mode]
  );

  const handleSendSpeech = useCallback(async () => {
    if (!session || !input.trim() || isStreaming) return;
    const role = session.mode === "friend" ? myRole : session.side;
    if (!role || role === "audience") {
      setStatusMessage("Join as Pro or Con to speak.");
      return;
    }
    if (!isMyTurn) {
      setStatusMessage("Please wait for your turn.");
      return;
    }
    const content = input.trim();
    const expectAiReply = session.mode === "ai";
    const speakerTag: Speech["speaker"] = role === "con" ? "ai" : "user";
    setInput("");
    setAutoSubmitRequested(false);
    isRecordingRef.current = false;
    setIsRecording(false);
    const speech: Speech = {
      id: crypto.randomUUID(),
      speaker: speakerTag,
      content,
      createdAt: Date.now(),
    };
    setTranscript((prev) => [...prev, speech]);
    setIsStreaming(expectAiReply);
    void refreshTranscript();
    if (session.mode === "friend" && (role === "pro" || role === "con")) {
      void pushDraft("", role);
      void fetch(`/api/sessions/${session.sessionId}/live-chunk`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role, text: "" }),
      }).catch(() => {});
    }

    try {
      const resp = await fetch(`/api/sessions/${session.sessionId}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content,
          sessionConfig: {
            resolution: session.resolution,
            format: session.format,
            side: session.side,
            difficulty: session.difficulty,
            coachingMode: session.coachingMode,
            timeAllottedSeconds: speechDuration,
            mode: session.mode,
          },
          timeAllottedSeconds: speechDuration,
          role,
          clientId,
        }),
      });

      if (!resp.ok) {
        const errorPayload = (await resp.json().catch(() => null)) as { error?: string } | null;
        throw new Error(errorPayload?.error ?? "Chat request failed");
      }

      const data = (await resp.json()) as { speech?: Speech };
      if (expectAiReply) {
        const aiSpeech = data.speech;
        if (!aiSpeech) {
          throw new Error("Debate model returned no speech.");
        }

        setTranscript((prev) => [...prev, aiSpeech]);
        void speakAiReply(aiSpeech.content);
      }
    } catch (err) {
      setStatusMessage((err as Error).message);
    } finally {
      setIsStreaming(false);
      submitUserTimer();
      await refreshTranscript();
    }
  }, [
    clientId,
    input,
    isMyTurn,
    isStreaming,
    myRole,
    refreshTranscript,
    session,
    speakAiReply,
    speechDuration,
    submitUserTimer,
  ]);

  useEffect(() => {
    if (!session?.timer) return;
    if (session.timer.running) return;
    if (session.timer.remaining > 0) return;
    if (!isMyTurn) return;
    if (isRecording) {
      setAutoSubmitRequested(true);
      stopRecording();
      return;
    }
    if (isTranscribing) {
      setAutoSubmitRequested(true);
      return;
    }
    if (!input.trim()) {
      setAutoSubmitRequested(false);
      return;
    }
    handleSendSpeech();
  }, [
    handleSendSpeech,
    input,
    isMyTurn,
    isRecording,
    isTranscribing,
    session?.timer,
    stopRecording,
  ]);

  useEffect(() => {
    if (!autoSubmitRequested) return;
    if (isRecording || isTranscribing || isStreaming) return;
    if (!input.trim()) return;
    setAutoSubmitRequested(false);
    handleSendSpeech();
  }, [
    autoSubmitRequested,
    isRecording,
    isTranscribing,
    isStreaming,
    input,
    handleSendSpeech,
  ]);

  const handleJudge = useCallback(async () => {
    if (!session) return;
    setStatusMessage("Requesting judge verdict...");
    try {
      const resp = await fetch(`/api/sessions/${session.sessionId}/judge`, {
        method: "POST",
      });
      if (!resp.ok) {
        throw new Error("Judge call failed");
      }
      const data = (await resp.json()) as { result: JudgeResult };
      setJudgeResult(data.result);
      setStatusMessage(null);
    } catch (err) {
      setStatusMessage((err as Error).message);
    }
  }, [session]);

  const allowSend =
    hasSession && Boolean(input.trim()) && !isStreaming && !isTranscribing && canControl;

  return (
    <div className="app">
      <header>
        <div>
          <h1>DebateArena</h1>
          <p className="subhead">Cloudflare Agents MVP — free-form debate trainer</p>
        </div>
        {session ? (
          <div className="session-meta">
            <span>Session</span>
            <strong>{session.sessionId.slice(0, 8)}</strong>
          </div>
        ) : null}
      </header>

      <main>
        <section className="panel start-panel">
          <h2>Start a Debate</h2>
          <form onSubmit={handleCreateSession} className="form-grid">
            <label>
              <span>Resolution</span>
              <textarea
                value={form.resolution}
                onChange={(e) => setForm((prev) => ({ ...prev, resolution: e.target.value }))}
                required
              />
            </label>
            <div className="row">
              <label>
                <span>Format</span>
                <select
                  value={form.format}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, format: e.target.value as DebateFormat }))
                  }
                >
                  <option value="freeform">Free-Form</option>
                  <option value="ld">Lincoln-Douglas</option>
                  <option value="pf">Public Forum</option>
                </select>
              </label>
              {form.mode === "ai" && (
                <label>
                  <span>Your Side vs AI</span>
                  <select
                    value={form.side}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, side: e.target.value as DebateSide }))
                    }
                  >
                    <option value="pro">Pro (Side 1)</option>
                    <option value="con">Con (Side 2)</option>
                  </select>
                </label>
              )}
              {form.mode === "ai" && (
                <label>
                  <span>Difficulty</span>
                  <select
                    value={form.difficulty}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, difficulty: e.target.value as Difficulty }))
                    }
                  >
                    <option value="beginner">Beginner</option>
                    <option value="intermediate">Intermediate</option>
                    <option value="advanced">Advanced</option>
                  </select>
                </label>
              )}
            </div>
            {form.mode === "ai" && (
              <label className="toggle">
                <input
                  type="checkbox"
                  checked={form.coachingMode}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, coachingMode: e.target.checked }))
                  }
                />
                <span>Enable Coaching Mode</span>
              </label>
            )}
            <label>
              <span>Opponent</span>
              <select
                value={form.mode}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, mode: e.target.value as DebateMode }))
                }
              >
                <option value="ai">Debate vs AI</option>
                <option value="friend">Debate vs Friend (pass & play)</option>
              </select>
            </label>
            <button type="submit">{hasSession ? "Restart" : "Create Session"}</button>
          </form>
          <form className="join-form" onSubmit={handleJoinSession}>
            <label>
              <span>Join existing session</span>
              <div className="join-row">
                <input
                  type="text"
                  placeholder="Paste session ID"
                  value={joinCode}
                  onChange={(e) => setJoinCode(e.target.value)}
                />
                <button type="submit" disabled={!joinCode.trim() || isJoining}>
                  {isJoining ? "Joining…" : "Join"}
                </button>
              </div>
            </label>
          </form>
          {session && (
            <div className="share-link">
              <span>Shareable link</span>
              <input type="text" readOnly value={shareLink} onFocus={(e) => e.currentTarget.select()} />
              <small>Send this to your friend so they can open the same room.</small>
            </div>
          )}
        </section>

        <section className="panel control-panel">
          <h2>Speech Controls</h2>
          <div className="length-controls">
            <div className="length-header">
              <span>Speech length</span>
              <small>Sets your timer and the AI response size.</small>
            </div>
            <div className="length-buttons">
              {SPEECH_PRESETS.map((preset) => (
                <button
                  type="button"
                  key={preset.seconds}
                  className={speechDuration === preset.seconds ? "active" : ""}
                  onClick={() => handlePresetDuration(preset.seconds)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
            <label className="custom-duration">
              <span>Custom (minutes 1-10)</span>
              <input
                type="number"
                min={MIN_CUSTOM_MINUTES}
                max={MAX_CUSTOM_MINUTES}
                value={customMinutes}
                onChange={(e) => handleCustomMinutesChange(Number(e.target.value))}
              />
            </label>
          </div>

          <div className="timer-grid">
            <div className="timer-card">
              <div className="timer-label">Your Timer</div>
                <div className="timer-value">
                  {session?.timer ? formatSeconds(session.timer.remaining) : formatSeconds(userTimerRemaining)}
                </div>
              <div className="timer-actions">
                <button
                  type="button"
                  onClick={startUserTimer}
                  disabled={
                    !canControl ||
                    session?.timer?.running ||
                    myRole !== session?.currentTurn
                  }
                >
                  Start
                </button>
              </div>
              <p className="timer-status">Autosubmits when it hits 0. No manual pause/reset.</p>
            </div>
            {session?.mode === "ai" && (
              <div className="timer-card ai">
                <div className="timer-label">AI Timer</div>
                <div className="timer-value">
                  {aiTimerRunning ? formatSeconds(aiTimerRemaining) : "Idle"}
                </div>
                <p className="timer-status">
                  Matching the estimated duration of the latest AI reply.
                </p>
                {aiSpeaking && (
                  <button type="button" className="ghost" onClick={stopAiSpeech}>
                    Stop AI Audio
                  </button>
                )}
              </div>
            )}
          </div>

          {session?.mode === "friend" && (
            <div className="speaker-card">
              <div className="timer-label">Your Channel</div>
              <strong className="speaker-role">
                {myRole
                  ? myRole === "audience"
                    ? "Audience"
                    : myRole === "pro"
                      ? "Pro (Side 1)"
                      : "Con (Side 2)"
                  : "Not joined"}
              </strong>
              <p className="helper">
                {myRole
                  ? myRole === "audience"
                    ? "Audience can observe only."
                    : canControl
                      ? "It's your turn."
                      : "Waiting for the other side to finish."
                  : "Choose Pro, Con, or Audience to participate."}
              </p>
            </div>
          )}

          <div className="audio-mode">
            <label className="toggle">
              <input
                type="checkbox"
                checked={audioMode}
                onChange={(e) => setAudioMode(e.target.checked)}
              />
              <span>Enable Audio Mode</span>
            </label>
            <p className="helper">
              {audioMode
                ? audioCaptureSupported
                  ? isTranscribing
                    ? "Transcribing your last speech with Workers AI..."
                    : "Hold the mic button to record. We'll auto-transcribe and speak replies."
                  : "Browser audio capture unavailable. Try Chrome desktop for mic support."
                : "Toggle on for Workers AI speech-to-text plus Cloudflare TTS replies."}
            </p>
            {audioMode && (
              <div className="audio-controls">
                <button
                  type="button"
                  onClick={handleToggleRecording}
                  disabled={!audioCaptureSupported || isTranscribing || !canControl}
                >
                  {isRecording ? "Stop Recording" : "Start Recording"}
                </button>
                <span className={`recording-dot ${isRecording ? "on" : ""}`} />
                <span className="recording-status">
                  {isRecording ? "Recording..." : isTranscribing ? "Transcribing..." : "Ready"}
                </span>
              </div>
            )}
            {audioMode && (
              <label className="voice-select">
                <span>TTS Voice</span>
                <select value={ttsVoice} onChange={(e) => setTtsVoice(e.target.value)}>
                  {TTS_VOICES.map((voice) => (
                    <option key={voice.value} value={voice.value}>
                      {voice.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        </section>

        <section className="panel transcript-panel">
          <h2>Transcript</h2>
          <div className="transcript">
            {displayTranscript.length === 0 && (
              <p className="empty">No speeches yet. Start the round!</p>
            )}
            {displayTranscript.map((speech) => (
              <article
                key={speech.id}
                className={`speech ${speech.speaker} ${
                  speech.speechType?.startsWith("live") ? "live" : ""
                }`}
              >
                <header>
                  <span>{speakerLabel(speech.speaker)}</span>
                  {speech.speechType?.startsWith("live") ? (
                    <span className="live-pill">Live</span>
                  ) : (
                    <time>{new Date(speech.createdAt).toLocaleTimeString()}</time>
                  )}
                </header>
                <p>{speech.content}</p>
              </article>
            ))}
          </div>
          <div className="composer">
            <textarea
              placeholder="Type your next argument..."
              value={input}
              onChange={(e) => setInput(e.target.value)}
              disabled={!session || isStreaming || !canControl}
            />
            <div className="composer-actions">
              <button onClick={handleSendSpeech} disabled={!allowSend}>
                {isStreaming ? "AI responding..." : "Send"}
              </button>
              <button type="button" onClick={handleJudge} disabled={!session}>
                End Debate & Judge
              </button>
            </div>
          </div>
        </section>

        {session?.coachingMode && (
          <section className="panel coach-panel">
            <h2>Coach Corner</h2>
            <div className="coach-grid">
              <article className="coach-card">
                <header>
                  <span>
                    {session?.mode === "friend" ? "Side 1 Coach (Pro)" : "After Your Speech"}
                  </span>
                  {session?.mode === "friend" &&
                    myRole &&
                    myRole !== "audience" &&
                    myRole !== "con" && (
                      <button
                        type="button"
                        className="ghost"
                        onClick={() => toggleCoachVisibility("side1")}
                      >
                        {coachVisibility.side1 ? "Hide tips" : "Show tips"}
                      </button>
                    )}
                </header>
                {coachVisibility.side1 ? (
                  latestUserCoach ? (
                    <>
                      <ul>
                        {(latestUserCoach.coachTips ?? []).map((tip, index) => (
                          <li key={index}>{tip}</li>
                        ))}
                      </ul>
                      {latestUserCoach.nextAction && (
                        <p className="next-action">{latestUserCoach.nextAction}</p>
                      )}
                    </>
                  ) : (
                    <p className="empty">Share a speech to see feedback.</p>
                  )
                ) : (
                  <p className="empty">Coach tips hidden. Toggle to show them again.</p>
                )}
              </article>
              <article className="coach-card">
                <header>
                  <span>
                    {session?.mode === "friend" ? "Side 2 Coach (Con)" : "After the AI Speech"}
                  </span>
                  {session?.mode === "friend" && myRole === "con" && (
                    <button
                      type="button"
                      className="ghost"
                      onClick={() => toggleCoachVisibility("side2")}
                    >
                      {coachVisibility.side2 ? "Hide tips" : "Show tips"}
                    </button>
                  )}
                </header>
                {coachVisibility.side2 ? (
                  latestAiCoach ? (
                    <>
                      <ul>
                        {(latestAiCoach.coachTips ?? []).map((tip, index) => (
                          <li key={index}>{tip}</li>
                        ))}
                      </ul>
                      {latestAiCoach.nextAction && (
                        <p className="next-action">{latestAiCoach.nextAction}</p>
                      )}
                    </>
                  ) : (
                    <p className="empty">
                      {session?.mode === "friend"
                        ? "Log your friend's speech to unlock counter-strats."
                        : "Let the AI respond to unlock counter-strats."}
                    </p>
                  )
                ) : (
                  <p className="empty">Coach tips hidden. Toggle to show them again.</p>
                )}
              </article>
            </div>
          </section>
        )}
      </main>

      {session?.mode === "friend" && session && !myRole && (
        <div className="join-overlay">
          <div className="join-overlay-card">
            <h3>Select your channel</h3>
            <p>Choose Pro (Side 1), Con (Side 2), or observe as Audience.</p>
            <div className="join-overlay-buttons">
              <button type="button" onClick={() => joinSessionAs("pro")}>
                Pro (Side 1)
              </button>
              <button type="button" onClick={() => joinSessionAs("con")}>
                Con (Side 2)
              </button>
              <button type="button" onClick={() => joinSessionAs("audience")}>
                Audience
              </button>
            </div>
          </div>
        </div>
      )}

      {judgeResult && (
        <section className="panel judge-panel">
          <h2>Judge Verdict</h2>
          {(() => {
            const isFriendMode = session?.mode === "friend";
            const speakerLabels: Record<DebateSpeaker, string> = isFriendMode
              ? { side1: "Side 1", side2: "Side 2" }
              : { side1: "You", side2: "AI" };
            const speakerOrder: DebateSpeaker[] = ["side1", "side2"];
            const winnerLabel = speakerLabels[judgeResult.winner] ?? judgeResult.winner;
            return (
              <>
                <div className={`verdict-banner ${judgeResult.winner === "side1" ? "user" : "ai"}`}>
                  <div>
                    <span>{winnerLabel} wins</span>
                    <p>{judgeResult.rfd}</p>
                  </div>
                </div>
                <div className="score-grid">
                  {speakerOrder.map((side) => (
                    <div
                      key={`score-${side}`}
                      className={`score-card ${side === "side1" ? "user" : "ai"}`}
                    >
                      <span>{speakerLabels[side]} Speaker Points</span>
                      <strong>
                        {judgeResult.speakerPoints?.[side] !== undefined
                          ? judgeResult.speakerPoints[side].toFixed(1)
                          : "–"}
                      </strong>
                    </div>
                  ))}
                </div>
                <div className="rubric-grid">
                  {speakerOrder.map((side) => (
                    <article key={`rubric-${side}`} className="rubric-card">
                      <header>
                        <span>{speakerLabels[side]}</span>
                      </header>
                      <ul>
                        {(judgeResult.rubrics?.[side] ?? []).map((item, index) => (
                          <li key={`${side}-${item.criterion}-${index}`}>
                            <div className="rubric-item">
                              <strong>{item.criterion}</strong>
                              <span>{item.score}/10</span>
                            </div>
                            <p>{item.note}</p>
                          </li>
                        ))}
                      </ul>
                    </article>
                  ))}
                </div>
                {judgeResult.keyArguments.length > 0 && (
                  <div className="key-arguments">
                    <h3>Key Arguments</h3>
                    <ul>
                      {judgeResult.keyArguments.map((arg, index) => (
                        <li key={`${arg.label}-${index}`}>
                          <span className={`status ${arg.status.toLowerCase()}`}>
                            {arg.status}
                          </span>
                          <div>
                            <strong>
                              {speakerLabels[arg.speaker]} — {arg.label}
                            </strong>
                            <p>{arg.note}</p>
                          </div>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                <div className="takeaways">
                  <h3>Coaching Takeaways</h3>
                  <ul>
                    {judgeResult.coachingTakeaways.map((tip, index) => (
                      <li key={index}>{tip}</li>
                    ))}
                  </ul>
                </div>
              </>
            );
          })()}
        </section>
      )}

      {statusMessage && <p className="status">{statusMessage}</p>}
    </div>
  );
}

const container = document.getElementById("root");
if (container) {
  const root = createRoot(container);
  root.render(<App />);
}
