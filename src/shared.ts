export type DebateFormat = "freeform" | "ld" | "pf";
export type DebateSide = "pro" | "con" | "aff" | "neg";
export type Difficulty = "beginner" | "intermediate" | "advanced";

export type JudgeWinner = "user" | "ai";

export interface JudgeRubricItem {
  criterion: string;
  score: number;
  note: string;
}

export interface JudgeKeyArgument {
  label: string;
  status: "Dropped" | "Answered" | "Contested" | "Extended";
  note: string;
}

export interface JudgeResult {
  winner: JudgeWinner;
  rfd: string;
  speakerPoints: {
    user: number;
    ai: number;
  };
  rubric: JudgeRubricItem[];
  keyArguments: JudgeKeyArgument[];
  coachingTakeaways: string[];
}

export interface Speech {
  id: string;
  speaker: "user" | "ai" | "judge";
  content: string;
  createdAt: number;
  timeAllottedSeconds?: number;
  speechType?: string;
  referenceSpeechId?: string;
  coachTips?: string[];
  nextAction?: string;
}

export interface DebateSessionState {
  sessionId: string;
  resolution: string;
  format: DebateFormat;
  side: DebateSide;
  difficulty: Difficulty;
  coachingMode: boolean;
  status: "setup" | "live" | "ended";
  speeches: Speech[];
  judgeResult?: JudgeResult | null;
}
