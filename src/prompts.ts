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
  const freeFormAddendum =
    state.format === "freeform"
      ? `
Style guidance for free-form debates:
- Keep it conversational and accessible; you do not need to cite specific articles.
- Treat widely-known facts or reasonable illustrative examples as sufficient evidence.
- Focus on clash, framing, and persuasion more than formal card cutting.
- Use natural language, tell short stories, and lean on common sense comparisons.
- Only reference detailed studies when it truly helps your point.`
      : "";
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
${freeFormAddendum}
`.trim();
}

export function buildJudgePrompt(state: DebateSessionState) {
  const transcript = state.speeches
    .map((s) => `${s.speaker.toUpperCase()}: ${s.content}`)
    .join("\n\n");
  const freeFormJudgeAddendum =
    state.format === "freeform"
      ? `
Free-form grading emphasis:
- Accept conversational, common-knowledge claims as sufficient support unless wildly implausible.
- Reward clear clash, framing, and persuasiveness more than citation density.
- Do not penalize speakers for missing statistics when the reasoning still holds together.`
      : "";

  return `
You are an AI debate judge.

Return the decision using ONLY the tagged line format below. No JSON. No markdown. No additional commentary.

Format (one item per line, in this exact order):
WINNER: side1 or side2
RFD: <single paragraph, max 120 words>
SPK_SIDE1: <integer 20-30>
SPK_SIDE2: <integer 20-30>
RUBRIC_SIDE1_CLASH: <score 1-10> | <<=12 word note>
RUBRIC_SIDE1_EVIDENCE: <score 1-10> | <<=12 word note>
RUBRIC_SIDE1_ORGANIZATION: <score 1-10> | <<=12 word note>
RUBRIC_SIDE2_CLASH: <score 1-10> | <<=12 word note>
RUBRIC_SIDE2_EVIDENCE: <score 1-10> | <<=12 word note>
RUBRIC_SIDE2_ORGANIZATION: <score 1-10> | <<=12 word note>
ARG_1: <side1|side2> | <label> | <Dropped/Answered/Contested/Extended> | <<=12 word note>
ARG_2: <side1|side2> | <label> | <Dropped/Answered/Contested/Extended> | <<=12 word note>
ARG_3: <side1|side2> | <label> | <Dropped/Answered/Contested/Extended> | <<=12 word note>
TAKEAWAY_1: <<=12 word advice>
TAKEAWAY_2: <<=12 word advice>
TAKEAWAY_3: <<=12 word advice>

Do not omit any lines. Do not add extra lines. Use ASCII characters only.
If a note would exceed the limit, shorten it rather than spilling onto another line.
${freeFormJudgeAddendum}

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
