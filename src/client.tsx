import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type {
  DebateFormat,
  DebateSessionState,
  DebateSide,
  Difficulty,
  Speech,
  JudgeResult,
  DebateSpeaker,
} from "./shared";

interface SessionFormState {
  resolution: string;
  format: DebateFormat;
  side: DebateSide;
  difficulty: Difficulty;
  coachingMode: boolean;
}

const defaultForm: SessionFormState = {
  resolution: "Resolved: AI deployments should require an explicit democratic mandate.",
  format: "freeform",
  side: "pro",
  difficulty: "intermediate",
  coachingMode: false,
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
  const [audioMode, setAudioMode] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const recognitionRef = useRef<any>(null);
  const [speechRecognitionSupported, setSpeechRecognitionSupported] = useState(true);
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [voiceName, setVoiceName] = useState("");
  const [aiSpeaking, setAiSpeaking] = useState(false);

  const hasSession = Boolean(session);

  useEffect(() => {
    setUserTimerRunning(false);
    setUserTimerRemaining(speechDuration);
  }, [speechDuration]);

  useEffect(() => {
    const minutes = Math.round(speechDuration / 60);
    setCustomMinutes((prev) => {
      if (prev === minutes) return prev;
      return Math.min(MAX_CUSTOM_MINUTES, Math.max(MIN_CUSTOM_MINUTES, minutes));
    });
  }, [speechDuration]);

  useEffect(() => {
    if (!userTimerRunning) return;
    const id = window.setInterval(() => {
      setUserTimerRemaining((prev) => {
        if (prev <= 0) {
          clearInterval(id);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(id);
  }, [userTimerRunning]);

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

  useEffect(() => {
    refreshTranscript();
  }, [refreshTranscript]);

  useEffect(() => {
    if (!audioMode) {
      if (recognitionRef.current) {
        recognitionRef.current.stop();
        recognitionRef.current = null;
      }
      setIsRecording(false);
      setUserTimerRunning(false);
      if ("speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
      setAiSpeaking(false);
      return;
    }
    const SpeechRecognitionCtor =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRecognitionCtor) {
      setSpeechRecognitionSupported(false);
      return;
    }
    setSpeechRecognitionSupported(true);
    const recognition = new SpeechRecognitionCtor();
    recognition.lang = "en-US";
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onresult = (event: any) => {
      const transcript = Array.from(event.results)
        .map((result: any) => result[0].transcript)
        .join(" ")
        .trim();
      setInput(transcript);
    };
    recognition.onerror = () => {
      setIsRecording(false);
      recognition.stop();
    };
    recognitionRef.current = recognition;
    return () => recognition.stop();
  }, [audioMode]);

  useEffect(() => {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const synth = window.speechSynthesis;
    const updateVoices = () => {
      const available = synth.getVoices();
      if (!available.length) return;
      setVoices(available);
      setVoiceName((prev) => {
        if (prev && available.some((voice) => voice.name === prev)) {
          return prev;
        }
        const preferred = pickPreferredVoice(available);
        return preferred?.name ?? available[0].name;
      });
    };
    updateVoices();
    synth.addEventListener("voiceschanged", updateVoices);
    return () => synth.removeEventListener("voiceschanged", updateVoices);
  }, []);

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

  const handlePresetDuration = useCallback((seconds: number) => {
    setSpeechDuration(seconds);
  }, []);

  const handleCustomMinutesChange = useCallback(
    (minutes: number) => {
      if (Number.isNaN(minutes)) return;
      const clamped = Math.min(MAX_CUSTOM_MINUTES, Math.max(MIN_CUSTOM_MINUTES, minutes));
      setCustomMinutes(clamped);
      setSpeechDuration(clamped * 60);
    },
    []
  );

  const startUserTimer = useCallback(() => {
    setUserTimerRemaining(speechDuration);
    setUserTimerRunning(true);
  }, [speechDuration]);

  const pauseUserTimer = useCallback(() => {
    setUserTimerRunning(false);
  }, []);

  const resetUserTimer = useCallback(() => {
    setUserTimerRunning(false);
    setUserTimerRemaining(speechDuration);
  }, [speechDuration]);

  const handleToggleRecording = useCallback(() => {
    if (!audioMode) return;
    if (!speechRecognitionSupported) return;
    const recognition = recognitionRef.current;
    if (!recognition) return;
    if (isRecording) {
      recognition.stop();
      setIsRecording(false);
      pauseUserTimer();
    } else {
      recognition.start();
      setIsRecording(true);
      startUserTimer();
    }
  }, [audioMode, isRecording, pauseUserTimer, speechRecognitionSupported, startUserTimer]);

  const speakAiReply = useCallback(
    (text: string) => {
      if (!audioMode || !text.trim()) return;
      const synth = window.speechSynthesis;
      if (!synth) return;
      synth.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      const selectedVoice =
        voices.find((voice) => voice.name === voiceName) ?? pickPreferredVoice(voices);
      if (selectedVoice) {
        utterance.voice = selectedVoice;
      }
      utterance.rate = 0.7;
      utterance.pitch = 1;
      utterance.onend = () => setAiSpeaking(false);
      utterance.onerror = () => setAiSpeaking(false);
      setAiSpeaking(true);
      synth.speak(utterance);
    },
    [audioMode, voiceName, voices]
  );

  const stopAiSpeech = useCallback(() => {
    if (!audioMode) return;
    if (!("speechSynthesis" in window)) return;
    window.speechSynthesis.cancel();
    setAiSpeaking(false);
  }, [audioMode]);

  const formatSeconds = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}:${secs.toString().padStart(2, "0")}`;
  };

  const latestUserCoach = transcript
    .filter((s) => s.speechType === "coach-user")
    .slice(-1)[0];
  const latestAiCoach = transcript
    .filter((s) => s.speechType === "coach-ai")
    .slice(-1)[0];
  const displayTranscript = transcript.filter((s) => !s.speechType?.startsWith("coach"));

  const handleSendSpeech = useCallback(async () => {
    if (!session || !input.trim() || isStreaming) return;

    const content = input.trim();
    setInput("");
    setUserTimerRunning(false);
    setUserTimerRemaining(speechDuration);
    setIsRecording(false);
    const speech: Speech = {
      id: crypto.randomUUID(),
      speaker: "user",
      content,
      createdAt: Date.now(),
    };
    setTranscript((prev) => [...prev, speech]);
    setIsStreaming(true);
    void refreshTranscript();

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
          },
          timeAllottedSeconds: speechDuration,
        }),
      });

      if (!resp.ok) {
        const errorPayload = (await resp.json().catch(() => null)) as { error?: string } | null;
        throw new Error(errorPayload?.error ?? "Chat request failed");
      }

      const data = (await resp.json()) as { speech?: Speech };
      if (!data.speech) {
        throw new Error("Debate model returned no speech.");
      }

      setTranscript((prev) => [...prev, data.speech]);
      speakAiReply(data.speech.content);
    } catch (err) {
      setStatusMessage((err as Error).message);
    } finally {
      setIsStreaming(false);
      await refreshTranscript();
    }
  }, [input, session, isStreaming, speechDuration, speakAiReply, refreshTranscript]);

  useEffect(() => {
    if (!session || !userTimerRunning) return;
    if (userTimerRemaining > 0) return;
    if (isStreaming) return;
    if (!input.trim()) {
      setUserTimerRunning(false);
      return;
    }
    handleSendSpeech();
  }, [
    session,
    userTimerRunning,
    userTimerRemaining,
    input,
    isStreaming,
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

  const allowSend = hasSession && Boolean(input.trim()) && !isStreaming;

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
              <label>
                <span>Side</span>
                <select
                  value={form.side}
                  onChange={(e) => setForm((prev) => ({ ...prev, side: e.target.value as DebateSide }))}
                >
                  <option value="pro">Pro</option>
                  <option value="con">Con</option>
                  <option value="aff">Affirmative</option>
                  <option value="neg">Negative</option>
                </select>
              </label>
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
            </div>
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
            <button type="submit">{hasSession ? "Restart" : "Create Session"}</button>
          </form>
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
              <div className="timer-value">{formatSeconds(userTimerRemaining)}</div>
              <div className="timer-actions">
                <button type="button" onClick={startUserTimer} disabled={userTimerRunning}>
                  Start
                </button>
                <button type="button" onClick={pauseUserTimer} disabled={!userTimerRunning}>
                  Pause
                </button>
                <button type="button" onClick={resetUserTimer}>
                  Reset
                </button>
              </div>
              <p className="timer-status">Autosubmits when it hits 0.</p>
            </div>
          </div>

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
                ? speechRecognitionSupported
                  ? "Use the mic button to dictate your speech. Replies stream out loud automatically."
                  : "Browser speech recognition unavailable in this browser. Try Chrome on desktop."
                : "Toggle on for microphone dictation plus spoken AI replies."}
            </p>
            {audioMode && (
              <div className="audio-controls">
                <button
                  type="button"
                  onClick={handleToggleRecording}
                  disabled={!speechRecognitionSupported}
                >
                  {isRecording ? "Stop Recording" : "Start Recording"}
                </button>
                <span className={`recording-dot ${isRecording ? "on" : ""}`} />
                <span className="recording-status">
                  {isRecording ? "Listening..." : "Ready"}
                </span>
                {aiSpeaking && (
                  <button type="button" className="ghost" onClick={stopAiSpeech}>
                    Stop AI Audio
                  </button>
                )}
              </div>
            )}
            {audioMode && voices.length > 0 && (
              <label className="voice-select">
                <span>Voice</span>
                <select value={voiceName} onChange={(e) => setVoiceName(e.target.value)}>
                  {voices.map((voice) => (
                    <option key={voice.name} value={voice.name}>
                      {voice.name} ({voice.lang})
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
              <article key={speech.id} className={`speech ${speech.speaker}`}>
                <header>
                  <span>{speech.speaker.toUpperCase()}</span>
                  <time>{new Date(speech.createdAt).toLocaleTimeString()}</time>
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
              disabled={!session || isStreaming}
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
                <header>After Your Speech</header>
                {latestUserCoach ? (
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
                )}
              </article>
              <article className="coach-card">
                <header>After the AI Speech</header>
                {latestAiCoach ? (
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
                  <p className="empty">Let the AI respond to unlock counter-strats.</p>
                )}
              </article>
            </div>
          </section>
        )}
      </main>

      {judgeResult && (
        <section className="panel judge-panel">
          <h2>Judge Verdict</h2>
          {(() => {
            const speakerLabels: Record<DebateSpeaker, string> = {
              side1: "You",
              side2: "AI",
            };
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
