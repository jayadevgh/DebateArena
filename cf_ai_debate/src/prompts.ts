import type { DebateSessionState, Difficulty } from "./shared";

const BASE_WORDS_PER_MINUTE = 120;
const MIN_TARGET_WORDS = 80;
const MAX_TARGET_WORDS = 1200;
const DIFFICULTY_WORD_MODIFIER: Record<Difficulty, number> = {
  beginner: 0.8,
  intermediate: 1,
  advanced: 1.2,
};

export function buildDebateSystemPrompt(
  state: DebateSessionState,
  timeAllottedSeconds?: number
) {
  const targetWords = getTargetWordCount(state, timeAllottedSeconds);
  return `
You are a competitive debate opponent.

Resolution: ${state.resolution}
Format: ${state.format}
User side: ${state.side}
Difficulty: ${state.difficulty}

Rules:
- Argue the opposite side from the user.
- Be substantive, direct, and persuasive.
- Respond to the user's most recent point first.
- Target roughly ${targetWords} words (±10%) to match the allotted speaking time.
- Do not mention being an AI unless asked.
- End with one sharp clash point the user should answer next.
`.trim();
}

export function buildJudgePrompt(state: DebateSessionState) {
  const transcript = state.speeches
    .map((s) => `${s.speaker.toUpperCase()}: ${s.content}`)
    .join("\n\n");

  return `
You are an AI debate judge.

Return valid JSON only. No markdown. No prose outside JSON.

Use exactly this schema:
{
  "winner": "user" | "ai",
  "rfd": "string",
  "speakerPoints": { "user": number, "ai": number },
  "rubric": [
    { "criterion": "string", "score": number, "note": "string" },
    { "criterion": "string", "score": number, "note": "string" },
    { "criterion": "string", "score": number, "note": "string" }
  ],
  "keyArguments": [
    { "label": "string", "status": "Dropped" | "Answered" | "Contested" | "Extended", "note": "string" }
  ],
  "coachingTakeaways": ["string", "string", "string"]
}

Additional constraints:
- rfd must be no more than 120 words.
- Each rubric note must be one sentence, max 12 words.
- Each keyArguments note must be one sentence, max 12 words.
- Each coachingTakeaways entry must be max 12 words.
- Use ASCII quotes only.
- No extra keys. Finish the JSON object completely before stopping.

Resolution: ${state.resolution}
Format: ${state.format}
Difficulty: ${state.difficulty}

Transcript:
${transcript}
`.trim();
}

export function buildCoachingPrompt(state: DebateSessionState, mode: "user" | "ai") {
  const transcript = state.speeches
    .map((s) => `${s.speaker.toUpperCase()}: ${s.content}`)
    .join("\n\n");

  const focus =
    mode === "user"
      ? "You are coaching the human debater based on their most recent speech."
      : "You are coaching the human debater immediately after the AI's latest speech.";

  const directive =
    mode === "user"
      ? `Provide actionable advice on how they could have improved that speech and what to do next.`
      : `Suggest concrete directions, questions, or lines of attack the user can take in the upcoming speech to counter the AI.`;

  return `
You are an expert debate coach.
${focus}
${directive}

Return strict JSON:
{
  "tips": ["string", "string", "string"],
  "nextAction": "string"
}

Resolution: ${state.resolution}
Format: ${state.format}
Difficulty: ${state.difficulty}

Transcript:
${transcript}
`.trim();
}

function getTargetWordCount(state: DebateSessionState, timeAllottedSeconds?: number) {
  const seconds = typeof timeAllottedSeconds === "number" ? timeAllottedSeconds : 120;
  const cappedSeconds = Math.min(600, Math.max(60, seconds));
  const minutes = cappedSeconds / 60;
  const modifier = DIFFICULTY_WORD_MODIFIER[state.difficulty] ?? 1;
  const estimate = minutes * BASE_WORDS_PER_MINUTE * modifier;
  return Math.max(MIN_TARGET_WORDS, Math.min(MAX_TARGET_WORDS, Math.round(estimate)));
}
