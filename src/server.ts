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
  JudgeResult,
  DebateSpeaker,
  PlayerRubricItem,
  JudgeKeyArgument,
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

type SessionConfigPayload = {
  sessionId?: string;
  resolution: string;
  format: DebateFormat;
  side: DebateSide;
  difficulty: Difficulty;
  coachingMode: boolean;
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
    status: "setup",
    speeches: [],
    judgeResult: null,
  };

  createSession(input: SessionConfigPayload) {
    const next: DebateSessionState = {
      sessionId: input.sessionId ?? randomId(),
      resolution: input.resolution.trim(),
      format: input.format,
      side: input.side,
      difficulty: input.difficulty,
      coachingMode: input.coachingMode,
      status: "live",
      speeches: [],
      judgeResult: null,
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

  async addUserSpeech(input: { content: string; timeAllottedSeconds?: number }) {
    const speech: Speech = {
      id: randomId(),
      speaker: "user",
      content: input.content,
      createdAt: Date.now(),
      timeAllottedSeconds: input.timeAllottedSeconds,
    };

    this.setState({
      ...this.state,
      speeches: [...this.state.speeches, speech],
    });

    if (this.state.coachingMode) {
      await this.addCoachingNote("user", speech);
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

    try {
      const response = await this.env.AI.run(WORKERS_AI_JUDGE_MODEL, {
        prompt,
        max_tokens: 1800,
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
      const reference = extractWorkersAiReference(error);
      console.error("Judge generation failed", { error, reference });
      const message = reference
        ? `Judge model currently unavailable. Reference: ${reference}`
        : error instanceof Error
          ? error.message
          : "Judge model currently unavailable. Please try again.";
      throw new Error(message);
    }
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
      const aiSpeech: Speech = {
        id: randomId(),
        speaker: "ai",
        content,
        createdAt: Date.now(),
        timeAllottedSeconds: options?.timeAllottedSeconds,
      };

      this.setState({
        ...this.state,
        speeches: [...this.state.speeches, aiSpeech],
      });

      if (this.state.coachingMode) {
        await this.addCoachingNote("ai", aiSpeech);
      }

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
      await this.addUserSpeech({
        content: body.content,
        timeAllottedSeconds: body.sessionConfig?.timeAllottedSeconds ?? body.timeAllottedSeconds,
      });

      try {
        const aiSpeech = await this.generateAiReply(body.content, {
          timeAllottedSeconds: body.sessionConfig?.timeAllottedSeconds ?? body.timeAllottedSeconds,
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
    const routed = await routeAgentRequest(request, env);
    if (routed) return routed;

    const url = new URL(request.url);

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

    const sessionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/(state|chat|judge)$/);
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
      result.rubrics[speaker].push({
        criterion: formatCriterion(criterionRaw),
        score: Number.isFinite(score) ? score : 0,
        note,
      });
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
        result.takeaways.push(payload.trim());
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
