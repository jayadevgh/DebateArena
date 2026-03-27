export type DebateFormat = "freeform" | "ld" | "pf";
export type DebateSide = "pro" | "con";
export type Difficulty = "beginner" | "intermediate" | "advanced";
export type DebateMode = "ai" | "friend";
export type ParticipantRole = "pro" | "con" | "audience";

export type DebateSpeaker = "side1" | "side2";

export interface PlayerRubricItem {
  criterion: string;
  score: number;
  note: string;
}

export interface JudgeKeyArgument {
  speaker: DebateSpeaker;
  label: string;
  status: "Dropped" | "Answered" | "Contested" | "Extended";
  note: string;
}

export interface JudgeResult {
  winner: DebateSpeaker;
  rfd: string;
  speakerPoints: Record<DebateSpeaker, number>;
  rubrics: Record<DebateSpeaker, PlayerRubricItem[]>;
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

export interface SessionParticipant {
  clientId: string;
  role: ParticipantRole;
  joinedAt: number;
  name?: string;
}

export interface LiveDraft {
  role: ParticipantRole;
  content: string;
  updatedAt: number;
}

export interface DebateSessionState {
  sessionId: string;
  resolution: string;
  format: DebateFormat;
  side: DebateSide;
  difficulty: Difficulty;
  coachingMode: boolean;
  mode: DebateMode;
  speechSeconds: number;
  timer: {
    remaining: number;
    running: boolean;
    startedBy: ParticipantRole | null;
  };
  status: "setup" | "live" | "ended";
  speeches: Speech[];
  judgeResult?: JudgeResult | null;
  participants: SessionParticipant[];
  currentTurn: ParticipantRole;
  draft?: LiveDraft | null;
  liveDrafts?: Partial<Record<ParticipantRole, string>>;
}
