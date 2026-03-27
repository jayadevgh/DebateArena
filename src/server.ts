import { Agent, routeAgentRequest } from "agents";
import { getServerByName } from "partyserver";
import { generateText } from "ai";
import type { LanguageModelV1 } from "ai";
import { createWorkersAI } from "workers-ai-provider";
import type { WorkersAI } from "workers-ai-provider";
import type {
  DebateSessionState,
  Speech,
  DebateFormat,
  DebateSide,
  Difficulty,
  DebateMode,
  JudgeResult,
  DebateSpeaker,
  PlayerRubricItem,
  JudgeKeyArgument,
  ParticipantRole,
  SessionParticipant,
} from "./shared";
import { buildCoachingPrompt, buildDebateSystemPrompt, buildJudgePrompt } from "./prompts";

export interface Env {
  AI: Ai;
  DebateArenaAgent: DurableObjectNamespace<DebateArenaAgent>;
  ASSETS: Fetcher;
}

type WorkersAIModelId = Parameters<WorkersAI>[0];

const WORKERS_AI_JUDGE_MODEL =
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast" as WorkersAIModelId;
const WORKERS_AI_DEBATE_MODEL = "@cf/meta/llama-3.1-8b-instruct" as WorkersAIModelId;
const WORKERS_AI_TTS_MODEL = "@cf/openai/tts-1" as WorkersAIModelId;
const WORKERS_AI_STT_MODEL =
  "@cf/openai/whisper-large-v3-turbo" as WorkersAIModelId;

type SessionConfigPayload = {
  sessionId?: string;
  resolution: string;
  format: DebateFormat;
  side: DebateSide;
  difficulty: Difficulty;
  coachingMode: boolean;
  mode?: DebateMode;
};

type SessionInitPayload = SessionConfigPayload & { sessionId: string };

type SessionSettingsSnapshot = Pick<
  SessionConfigPayload,
  "resolution" | "format" | "side" | "difficulty" | "coachingMode"
>;

type ChatPayload = {
  content: string;
  sessionConfig?: SessionSettingsSnapshot & { timeAllottedSeconds?: number };
  timeAllottedSeconds?: number;
  role?: ParticipantRole;
  clientId?: string;
};

type JoinPayload = {
  clientId: string;
  role: ParticipantRole;
  name?: string;
};

type SettingsPayload = {
  speechSeconds?: number;
  currentTurn?: ParticipantRole;
  timerCommand?: "start" | "tick" | "pause" | "submit";
  timerContext?: {
    clientId?: string;
    role?: ParticipantRole;
  };
};

type DraftPayload = {
  role: ParticipantRole;
  content: string;
};

type LiveChunkPayload = {
  role: ParticipantRole;
  text: string;
};

function randomId() {
  return crypto.randomUUID();
}

export class DebateArenaAgent extends Agent<Env, DebateSessionState> {
  initialState: DebateSessionState = {
    sessionId: "",
    resolution: "",
    format: "freeform",
    side: "pro",
    difficulty: "beginner",
    coachingMode: false,
    mode: "ai",
    speechSeconds: 120,
    status: "setup",
    speeches: [],
    judgeResult: null,
    participants: [],
    currentTurn: "pro",
    draft: null,
    liveDrafts: {},
    timer: {
      remaining: 120,
      running: false,
      startedBy: null,
    },
  };

  createSession(input: SessionConfigPayload) {
    const next: DebateSessionState = {
      sessionId: input.sessionId ?? randomId(),
      resolution: input.resolution.trim(),
      format: input.format,
      side: input.side,
      difficulty: input.difficulty,
      coachingMode: input.coachingMode,
      mode: input.mode ?? "ai",
      status: "live",
      speeches: [],
      judgeResult: null,
      speechSeconds: 120,
      participants: [],
      currentTurn: input.mode === "ai" ? input.side : "pro",
      draft: null,
      liveDrafts: {},
      timer: {
        remaining: 120,
        running: false,
        startedBy: null,
      },
    };
    this.setState(next);
    return next;
  }

  private syncSessionConfig(snapshot?: SessionSettingsSnapshot) {
    if (!snapshot) return;
    const trimmedResolution = snapshot.resolution.trim();
    const hasChange =
      trimmedResolution !== this.state.resolution ||
      snapshot.format !== this.state.format ||
      snapshot.side !== this.state.side ||
      snapshot.difficulty !== this.state.difficulty ||
      snapshot.coachingMode !== this.state.coachingMode;

    if (!hasChange) return;

    this.setState({
      ...this.state,
      resolution: trimmedResolution,
      format: snapshot.format,
      side: snapshot.side,
      difficulty: snapshot.difficulty,
      coachingMode: snapshot.coachingMode,
    });
  }

  getSession() {
    return this.state;
  }

  private joinParticipant(input: JoinPayload) {
    if (!input.clientId || !input.role) {
      throw new Error("clientId and role are required.");
    }
    const normalizedRole: ParticipantRole = input.role;
    const filtered = this.state.participants.filter(
      (p) => p.clientId !== input.clientId
    );
    if ((normalizedRole === "pro" || normalizedRole === "con")) {
      const taken = filtered.find((p) => p.role === normalizedRole);
      if (taken) {
        throw new Error(`Side ${normalizedRole.toUpperCase()} already taken.`);
      }
    }
    const updated: SessionParticipant[] = [
      ...filtered,
      {
        clientId: input.clientId,
        role: normalizedRole,
        joinedAt: Date.now(),
        name: input.name,
      },
    ];
    this.setState({
      ...this.state,
      participants: updated,
    });
    return updated;
  }

  private updateSettings(input: SettingsPayload) {
    const next = { ...this.state };
    if (typeof input.speechSeconds === "number" && Number.isFinite(input.speechSeconds)) {
      const clamped = Math.max(60, Math.min(600, Math.round(input.speechSeconds)));
      next.speechSeconds = clamped;
      next.timer.remaining = clamped;
      next.timer.running = false;
      next.timer.startedBy = null;
    }
    if (input.currentTurn && (input.currentTurn === "pro" || input.currentTurn === "con")) {
      next.currentTurn = input.currentTurn;
    }
    if (input.timerCommand) {
      if (input.timerCommand === "start") {
        const role = input.timerContext?.role;
        if (!role || role !== this.state.currentTurn) {
          throw new Error("Not your turn to start the timer.");
        }
        if (next.timer.running) {
          throw new Error("Timer already running.");
        }
        if (next.timer.startedBy !== role) {
          next.timer.remaining = next.speechSeconds;
        }
        next.timer.running = true;
        next.timer.startedBy = role;
      } else if (input.timerCommand === "tick") {
        if (next.timer.running) {
          const nextRemaining = Math.max(0, next.timer.remaining - 1);
          next.timer.remaining = nextRemaining;
          if (nextRemaining === 0) {
            next.timer.running = false;
            next.timer.startedBy = null;
          }
        }
      } else if (input.timerCommand === "pause") {
        const role = input.timerContext?.role;
        if (role && role === next.timer.startedBy) {
          next.timer.running = false;
        }
      } else if (input.timerCommand === "submit") {
        next.timer.running = false;
        next.timer.startedBy = null;
        next.timer.remaining = next.speechSeconds;
      }
    }
    this.setState(next);
    return next;
  }

  private updateDraft(role: ParticipantRole, content: string) {
    if (role !== "pro" && role !== "con") return this.state.draft;
    const draft = content
      ? { role, content, updatedAt: Date.now() }
      : null;
    this.setState({
      ...this.state,
      draft,
    });
    return draft;
  }

  private clearDraftForRole(role: ParticipantRole) {
    if (this.state.draft?.role === role) {
      this.setState({
        ...this.state,
        draft: null,
      });
    }
  }

  private appendLiveChunk(payload: LiveChunkPayload) {
    if (payload.role !== "pro" && payload.role !== "con") {
      return this.state.liveDrafts ?? {};
    }
    const drafts = { ...(this.state.liveDrafts ?? {}) };
    drafts[payload.role] = payload.text;
    this.setState({
      ...this.state,
      liveDrafts: drafts,
    });
    return drafts;
  }

  private clearLiveDraft(role: ParticipantRole) {
    if (role !== "pro" && role !== "con") return this.state.liveDrafts ?? {};
    const drafts = { ...(this.state.liveDrafts ?? {}) };
    delete drafts[role];
    this.setState({
      ...this.state,
      liveDrafts: drafts,
    });
    return drafts;
  }

  async addSpeech(input: {
    content: string;
    timeAllottedSeconds?: number;
    role: ParticipantRole;
  }) {
    if (input.role === "audience") {
      throw new Error("Audience members cannot submit speeches.");
    }
    const speakerTag: "user" | "ai" = input.role === "con" ? "ai" : "user";
    const speech: Speech = {
      id: randomId(),
      speaker: speakerTag,
      content: input.content,
      createdAt: Date.now(),
      timeAllottedSeconds: input.timeAllottedSeconds,
    };

    const nextTurn: ParticipantRole = input.role === "pro" ? "con" : "pro";
    const updatedLiveDrafts = { ...(this.state.liveDrafts ?? {}) };
    delete updatedLiveDrafts[input.role];

    this.setState({
      ...this.state,
      speeches: [...this.state.speeches, speech],
      currentTurn: nextTurn,
      liveDrafts: updatedLiveDrafts,
      timer: {
        running: false,
        startedBy: null,
        remaining: this.state.speechSeconds,
      },
    });

    if (this.state.coachingMode) {
      await this.addCoachingNote(speakerTag, speech);
    }

    return speech;
  }

  private async addCoachingNote(target: "user" | "ai", referenceSpeech: Speech) {
    try {
      const workersai = createWorkersAI({ binding: this.env.AI });
      const model = workersai(WORKERS_AI_JUDGE_MODEL) as LanguageModelV1;
      const prompt = buildCoachingPrompt(
        {
          ...this.state,
          speeches: this.state.speeches,
        },
        target
      );
      const { text } = await generateText({
        model,
        prompt,
      });
      const parsed = safeJsonParse<{ tips: string[]; nextAction: string }>(text);
      const rawTips = parsed?.tips?.length ? parsed.tips : extractBullets(text);
      const nextAction = parsed?.nextAction ?? rawTips[0] ?? text ?? "";
      const note: Speech = {
        id: randomId(),
        speaker: "judge",
        content: nextAction,
        createdAt: Date.now(),
        speechType: target === "user" ? "coach-user" : "coach-ai",
        referenceSpeechId: referenceSpeech.id,
        coachTips: rawTips.slice(0, 3),
        nextAction,
      };
      this.setState({
        ...this.state,
        speeches: [...this.state.speeches, note],
      });
    } catch (error) {
      console.error("Coaching note failed", error);
    }
  }

  async judgeRound() {
    const prompt = buildJudgePrompt(this.state);
    let lastError: unknown = null;

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await this.env.AI.run(WORKERS_AI_JUDGE_MODEL, {
          prompt,
          max_tokens: 2000,
        });
        let text: string;
        if (typeof response === "string") {
          text = response;
        } else if (response && typeof response === "object" && "response" in response) {
          text = (response as { response?: string }).response ?? "";
        } else {
          text = JSON.stringify(response);
        }
        console.log("RAW_JUDGE_OUTPUT", text);
        const parsed = parseJudgeLines(text);
        if (!parsed || !isJudgeResult(parsed)) {
          throw new Error("Judge response malformed. Please retry.");
        }
        this.setState({
          ...this.state,
          judgeResult: parsed,
          status: "ended",
        });
        return parsed;
      } catch (error) {
        lastError = error;
      }
      await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
    }

    const reference = extractWorkersAiReference(lastError);
    console.error("Judge generation failed", { error: lastError, reference });
    const message = reference
      ? `Judge model currently unavailable. Reference: ${reference}`
      : lastError instanceof Error
        ? lastError.message
        : "Judge model currently unavailable. Please try again.";
    throw new Error(message);
  }

  private async generateAiReply(
    userMessage: string,
    options?: { timeAllottedSeconds?: number }
  ): Promise<Speech> {
    const workersai = createWorkersAI({ binding: this.env.AI });

    const recentSpeeches = this.state.speeches.slice(-8);
    const history =
      recentSpeeches.length > 0
        ? recentSpeeches.map((s) => `${s.speaker.toUpperCase()}: ${s.content}`).join("\n\n")
        : `USER: ${userMessage}`;

    const prompt = `${buildDebateSystemPrompt(this.state, options?.timeAllottedSeconds)}

Conversation so far:
${history}

The latest entry above is the user's most recent speech. Continue with the AI opponent's reply now.`;

    try {
      const model = workersai(WORKERS_AI_DEBATE_MODEL) as LanguageModelV1;
      const { text } = await generateText({
        model,
        prompt,
      });

      const content = text?.trim() ?? "";
      const opponentRole: ParticipantRole =
        this.state.side === "pro" ? "con" : "pro";
      const aiSpeech = await this.addSpeech({
        content,
        role: opponentRole,
        timeAllottedSeconds: options?.timeAllottedSeconds,
      });
      return aiSpeech;
    } catch (error) {
      const reference = extractWorkersAiReference(error);
      console.error("Debate generation failed", { error, reference });
      const message = reference
        ? `Debate model currently unavailable. Reference: ${reference}`
        : "Debate model currently unavailable. Please try again.";
      throw new Error(message);
    }
  }

  async onRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/session") {
      const body = (await request.json()) as SessionInitPayload;

      const next = this.createSession(body);
      return Response.json(next);
    }

    if (request.method === "POST" && url.pathname === "/chat") {
      const body = (await request.json()) as ChatPayload;
      this.syncSessionConfig(body.sessionConfig);
      const speechSeconds =
        body.sessionConfig?.timeAllottedSeconds ??
        body.timeAllottedSeconds ??
        this.state.speechSeconds;
      const role =
        body.role ??
        (this.state.mode === "friend" ? this.state.currentTurn : this.state.side);
      if (this.state.mode === "friend") {
        if (!body.role || (body.role !== "pro" && body.role !== "con")) {
          return Response.json({ error: "Speaker role required." }, { status: 400 });
        }
        if (body.role !== this.state.currentTurn) {
          return Response.json({ error: "Not your turn." }, { status: 403 });
        }
        if (body.clientId) {
          const participant = this.state.participants.find(
            (p) => p.clientId === body.clientId && p.role === body.role
          );
          if (!participant) {
            return Response.json(
              { error: "You have not joined as this side." },
              { status: 403 }
            );
          }
        }
      }
      await this.addSpeech({
        content: body.content,
        role: role === "con" ? "con" : "pro",
        timeAllottedSeconds: speechSeconds,
      });
      this.clearDraftForRole(role === "con" ? "con" : "pro");

      if (this.state.mode === "friend") {
        return Response.json({ ok: true });
      }

      try {
        const aiSpeech = await this.generateAiReply(body.content, {
          timeAllottedSeconds:
            body.sessionConfig?.timeAllottedSeconds ?? body.timeAllottedSeconds,
        });
        return Response.json({ speech: aiSpeech });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Debate model error.";
        return Response.json({ error: message }, { status: 503 });
      }
    }

    if (request.method === "GET" && url.pathname === "/state") {
      return Response.json(this.state);
    }

    if (request.method === "POST" && url.pathname === "/join") {
      try {
        const body = (await request.json()) as JoinPayload;
        const participants = this.joinParticipant(body);
        return Response.json({
          participants,
          currentTurn: this.state.currentTurn,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unable to join session.";
        const status = message.includes("taken") ? 409 : 400;
        return Response.json({ error: message }, { status });
      }
    }

    if (request.method === "POST" && url.pathname === "/settings") {
      try {
        const body = (await request.json()) as SettingsPayload;
        const state = this.updateSettings(body);
        return Response.json({ speechSeconds: state.speechSeconds, currentTurn: state.currentTurn });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unable to update settings.";
        return Response.json({ error: message }, { status: 400 });
      }
    }

    if (request.method === "POST" && url.pathname === "/live-chunk") {
      try {
        const body = (await request.json()) as LiveChunkPayload;
        const drafts = this.appendLiveChunk(body);
        return Response.json({ liveDrafts: drafts });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unable to update live chunk.";
        return Response.json({ error: message }, { status: 400 });
      }
    }

    if (request.method === "POST" && url.pathname === "/draft") {
      try {
        const body = (await request.json()) as DraftPayload;
        const draft = this.updateDraft(body.role, body.content);
        return Response.json({ draft });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unable to update draft.";
        return Response.json({ error: message }, { status: 400 });
      }
    }

    if (request.method === "POST" && url.pathname === "/judge") {
      try {
        const result = await this.judgeRound();
        return Response.json({ result });
      } catch (error) {
        const reference = extractWorkersAiReference(error);
        const message =
          error instanceof Error ? error.message : "Judge model currently unavailable.";
        return Response.json(
          {
            error: message,
            reference,
          },
          { status: 503 }
        );
      }
    }

    return new Response("Not found", { status: 404 });
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (url.pathname === "/api/audio/stt" && request.method === "POST") {
      return handleSpeechToText(request, env);
    }
    if (url.pathname === "/api/audio/tts" && request.method === "POST") {
      return handleTextToSpeech(request, env);
    }

    const routed = await routeAgentRequest(request, env);
    if (routed) return routed;

    if (url.pathname === "/api/sessions" && request.method === "POST") {
      const payload = (await request.json()) as SessionConfigPayload;

      const sessionId = crypto.randomUUID();
      const stub = await getDebateAgentStub(env, sessionId);
      const initResponse = await stub.fetch("https://do/session", {
        method: "POST",
        body: JSON.stringify({ ...payload, sessionId }),
        headers: { "Content-Type": "application/json" },
      });

      if (!initResponse.ok) {
        return initResponse;
      }

      const state = (await initResponse.json()) as DebateSessionState;
      return Response.json(state);
    }

    const sessionMatch = url.pathname.match(
      /^\/api\/sessions\/([^/]+)\/(state|chat|judge|join|settings|draft|live-chunk)$/
    );
    if (sessionMatch) {
      const [, sessionId, action] = sessionMatch;
      const stub = await getDebateAgentStub(env, sessionId);

      const forwardUrl = `https://do/${action === "state" ? "state" : action}`;
      const headers = new Headers(request.headers);
      let body: BodyInit | null = null;

      if (request.method === "POST") {
        const text = await request.text();
        body = text;
      }

      const response = await stub.fetch(forwardUrl, {
        method: request.method,
        headers,
        body,
      });

      return response;
    }

    return env.ASSETS.fetch(request);
  },
};

async function getDebateAgentStub(env: Env, sessionId: string) {
  return getServerByName(env.DebateArenaAgent, sessionId);
}

async function handleSpeechToText(request: Request, env: Env) {
  try {
    const form = await request.formData();
    const audio = form.get("audio");
    if (!(audio instanceof File)) {
      return Response.json({ error: "Missing audio blob." }, { status: 400 });
    }
    const arrayBuffer = await audio.arrayBuffer();
    const base64 = arrayBufferToBase64(new Uint8Array(arrayBuffer));
    console.log("[STT] Incoming audio blob", {
      name: audio.name,
      mime: audio.type,
      size: audio.size,
    });
    const payload = { audio: base64 };
    const result = await env.AI.run(WORKERS_AI_STT_MODEL, payload as any);
    const text =
      typeof result === "string"
        ? result
        : result && typeof result === "object" && "text" in result
          ? String((result as { text?: string }).text ?? "")
          : "";
    console.log("[STT] Transcription response", {
      textLength: text.length,
      hasText: Boolean(text.trim()),
    });
    return Response.json({ text });
  } catch (error) {
    console.error("Speech-to-text failed", error);
    return Response.json({ error: "Transcription failed." }, { status: 500 });
  }
}

async function handleTextToSpeech(request: Request, env: Env) {
  try {
    const body = (await request.json()) as { text?: string; voice?: string };
    if (!body.text?.trim()) {
      return Response.json({ error: "Missing text." }, { status: 400 });
    }
    const response = await env.AI.run(
      WORKERS_AI_TTS_MODEL,
      {
        input: body.text,
        voice: body.voice ?? "alloy",
      } as any
    );
    const payload = extractAudioPayload(response);
    if (!payload) {
      throw new Error("No audio returned from TTS model");
    }
    return Response.json(payload);
  } catch (error) {
    console.error("Text-to-speech failed", error);
    return Response.json({ error: "TTS failed." }, { status: 500 });
  }
}

function safeJsonParse<T>(text: string): T | null {
  if (!text) return null;
  const trimmed = text.trim();
  const attempts = new Set<string>();
  const fenceStripped = stripCodeFences(trimmed);
  if (trimmed) attempts.add(trimmed);
  if (fenceStripped && fenceStripped !== trimmed) attempts.add(fenceStripped);
  const extracted = extractFirstJsonObject(fenceStripped || trimmed);
  if (extracted) attempts.add(extracted);

  for (const candidate of attempts) {
    const normalized = normalizeJsonStrings(candidate);
    const repaired = autoCloseJson(normalized);
    for (const variant of [candidate, normalized, repaired]) {
      if (!variant) continue;
      try {
        return JSON.parse(variant) as T;
      } catch (error) {
        continue;
      }
    }
  }

  console.error("Failed to parse JSON payload", { text });
  return null;
}

function extractWorkersAiReference(error: unknown) {
  if (!error || typeof error !== "object") return undefined;
  const message = (error as { message?: unknown }).message;
  if (typeof message !== "string") return undefined;
  const match = message.match(/reference\s*=\s*([a-z0-9_-]+)/i);
  return match?.[1];
}

function extractFirstJsonObject(payload: string): string | null {
  const firstBrace = payload.indexOf("{");
  if (firstBrace === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = firstBrace; i < payload.length; i++) {
    const char = payload[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (char === "{") depth += 1;
    if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return payload.slice(firstBrace, i + 1);
      }
    }
  }
  return null;
}

function normalizeJsonStrings(payload: string) {
  let result = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < payload.length; i++) {
    const char = payload[i];
    if (char === '"' && !escaped) {
      inString = !inString;
      result += char;
      continue;
    }
    if (char === "\\" && !escaped) {
      escaped = true;
      result += char;
      continue;
    }
    if (escaped) {
      escaped = false;
      result += char;
      continue;
    }
    if (inString && (char === "\n" || char === "\r")) {
      result += "\\n";
      if (char === "\r" && payload[i + 1] === "\n") {
        i += 1;
      }
      continue;
    }
    result += char;
  }
  return result;
}

function extractBullets(raw?: string | null) {
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/```[\w-]*$/g, "")
        .replace(/^[\s>*\-0-9\.\)]{0,4}/, "")
        .replace(/^"+|"+$/g, "")
        .trim()
    )
    .filter((line) => line.length > 3)
    .slice(0, 5);
}

function stripCodeFences(payload: string) {
  if (!payload) return payload;
  return payload.replace(/^```[\w-]*\s*/, "").replace(/\s*```$/, "");
}

function autoCloseJson(payload: string) {
  let inString = false;
  let escaped = false;
  const stack: string[] = [];
  for (let i = 0; i < payload.length; i++) {
    const char = payload[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (char === "{") stack.push("}");
    else if (char === "[") stack.push("]");
    else if (char === "}" || char === "]") stack.pop();
  }
  return stack.reduceRight((acc, closer) => acc + closer, payload);
}

function isJudgeResult(payload: unknown): payload is JudgeResult {
  if (!payload || typeof payload !== "object") return false;
  const data = payload as JudgeResult;
  if (data.winner !== "side1" && data.winner !== "side2") return false;
  if (typeof data.rfd !== "string") return false;
  if (
    !data.speakerPoints ||
    typeof data.speakerPoints.side1 !== "number" ||
    typeof data.speakerPoints.side2 !== "number"
  ) {
    return false;
  }
  if (
    !data.rubrics ||
    !Array.isArray(data.rubrics.side1) ||
    !Array.isArray(data.rubrics.side2)
  ) {
    return false;
  }
  if (!Array.isArray(data.keyArguments) || !Array.isArray(data.coachingTakeaways)) {
    return false;
  }
  return true;
}

function parseJudgeLines(text: string): JudgeResult | null {
  if (!text) return null;
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const tagPattern = /^[A-Z0-9_]+:/;
  const statusSet = new Set(["Dropped", "Answered", "Contested", "Extended"]);
  const rubricOrder = ["Clash", "Evidence", "Organization"];
  const rubricSeen: Record<DebateSpeaker, Map<string, PlayerRubricItem>> = {
    side1: new Map(),
    side2: new Map(),
  };
  const keyArgumentSeen = new Set<string>();
  const takeawaySeen = new Set<string>();
  const result = {
    winner: undefined as DebateSpeaker | undefined,
    rfd: "",
    speakerPoints: { side1: 0, side2: 0 } as Record<DebateSpeaker, number>,
    rubrics: { side1: [] as PlayerRubricItem[], side2: [] as PlayerRubricItem[] },
    keyArguments: [] as JudgeKeyArgument[],
    takeaways: [] as string[],
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("WINNER:")) {
      const token = line.slice("WINNER:".length).trim().toLowerCase();
      if (token === "side2") {
        result.winner = "side2";
      } else if (token === "side1") {
        result.winner = "side1";
      }
      continue;
    }

    if (line.startsWith("RFD:")) {
      let value = line.slice("RFD:".length).trim();
      while (i + 1 < lines.length && !tagPattern.test(lines[i + 1])) {
        value += ` ${lines[i + 1]}`;
        i += 1;
      }
      result.rfd = value.trim();
      continue;
    }

    if (line.startsWith("SPK_SIDE1:")) {
      result.speakerPoints.side1 = Number(line.slice("SPK_SIDE1:".length).trim());
      continue;
    }

    if (line.startsWith("SPK_SIDE2:")) {
      result.speakerPoints.side2 = Number(line.slice("SPK_SIDE2:".length).trim());
      continue;
    }

    if (line.startsWith("RUBRIC_")) {
      const [rawTag, rawPayload] = line.split(":");
      if (!rawPayload) continue;
      const tagParts = rawTag.split("_"); // ["RUBRIC","SIDE1","CLASH"]
      const sideToken = tagParts[1]?.toLowerCase();
      const speaker: DebateSpeaker | null = sideToken === "side2" ? "side2" : sideToken === "side1" ? "side1" : null;
      if (!speaker) continue;
      const criterionRaw = tagParts.slice(2).join(" ");
      const [scoreToken, noteToken] = rawPayload.split("|").map((part) => part.trim());
      const score = Number(scoreToken);
      const note = (noteToken ?? "").trim();
      const formattedCriterion = formatCriterion(criterionRaw);
      const key = formattedCriterion.toLowerCase();
      if (!rubricSeen[speaker].has(key)) {
        rubricSeen[speaker].set(key, {
          criterion: formattedCriterion,
          score: Number.isFinite(score) ? score : 0,
          note,
        });
      }
      continue;
    }

    if (line.startsWith("ARG_")) {
      const [, payload] = line.split(":");
      if (!payload) continue;
      const [speakerToken, label, statusToken, note] = payload.split("|").map((part) => part.trim());
      const speaker =
        speakerToken?.toLowerCase() === "side2"
          ? "side2"
          : speakerToken?.toLowerCase() === "side1"
            ? "side1"
            : null;
      if (!speaker || !statusSet.has(statusToken ?? "")) continue;
      const dedupeKey = `${speaker}:${label ?? ""}:${statusToken}`;
      if (keyArgumentSeen.has(dedupeKey)) continue;
      keyArgumentSeen.add(dedupeKey);
      result.keyArguments.push({
        speaker,
        label: label ?? "",
        status: statusToken as JudgeKeyArgument["status"],
        note: note ?? "",
      });
      continue;
    }

    if (line.startsWith("TAKEAWAY_")) {
      const [, payload] = line.split(":");
      if (payload) {
        const takeaway = payload.trim();
        const normalized = takeaway.toLowerCase();
        if (takeaway && !takeawaySeen.has(normalized) && result.takeaways.length < 3) {
          takeawaySeen.add(normalized);
          result.takeaways.push(takeaway);
        }
      }
      continue;
    }
  }

  if (!result.winner || !result.rfd) return null;
  if (
    !Number.isFinite(result.speakerPoints.side1) ||
    !Number.isFinite(result.speakerPoints.side2)
  ) {
    return null;
  }
  result.rubrics.side1 = finalizeRubrics(rubricSeen.side1, rubricOrder);
  result.rubrics.side2 = finalizeRubrics(rubricSeen.side2, rubricOrder);
  result.keyArguments = result.keyArguments.slice(0, 4);
  return {
    winner: result.winner,
    rfd: result.rfd,
    speakerPoints: result.speakerPoints,
    rubrics: result.rubrics,
    keyArguments: result.keyArguments,
    coachingTakeaways: result.takeaways,
  };
}

function formatCriterion(raw: string) {
  return raw
    .toLowerCase()
    .replace(/_/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function finalizeRubrics(
  rubricMap: Map<string, PlayerRubricItem>,
  rubricOrder: string[]
): PlayerRubricItem[] {
  const ordered: PlayerRubricItem[] = [];
  const fallback: PlayerRubricItem[] = [];
  rubricMap.forEach((item, key) => {
    const idx = rubricOrder.findIndex((criterion) => criterion.toLowerCase() === key);
    if (idx === -1) {
      fallback.push(item);
    } else {
      ordered[idx] = item;
    }
  });
  const compactOrdered = ordered.filter(Boolean) as PlayerRubricItem[];
  return [...compactOrdered, ...fallback];
}

function extractAudioPayload(response: unknown) {
  if (!response || typeof response !== "object") return null;
  const candidateList =
    (response as { audio?: Array<{ data?: unknown; mime_type?: string }> }).audio ?? [];
  if (Array.isArray(candidateList) && candidateList.length > 0) {
    for (const segment of candidateList) {
      const base64 = segment?.data ? ensureBase64(segment.data) : null;
      if (base64) {
        return { audioBase64: base64, mimeType: segment?.mime_type ?? "audio/mpeg" };
      }
    }
  }
  if ("audio" in response && typeof (response as { audio?: string }).audio === "string") {
    const data = (response as { audio?: string }).audio;
    return { audioBase64: ensureBase64(data) ?? "", mimeType: "audio/mpeg" };
  }
  return null;
}

function ensureBase64(input: unknown): string | null {
  if (!input) return null;
  if (typeof input === "string") {
    if (input.startsWith("data:")) {
      const [, data] = input.split(",");
      return data ?? null;
    }
    return input;
  }
  if (Array.isArray(input)) {
    return arrayBufferToBase64(Uint8Array.from(input as number[]));
  }
  if (input instanceof ArrayBuffer) {
    return arrayBufferToBase64(new Uint8Array(input));
  }
  if (ArrayBuffer.isView(input)) {
    return arrayBufferToBase64(new Uint8Array(input.buffer));
  }
  return null;
}

function arrayBufferToBase64(buffer: Uint8Array) {
  let binary = "";
  buffer.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary);
}
