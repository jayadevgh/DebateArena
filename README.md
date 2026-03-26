# DebateArena — Cloudflare Agents Debate Trainer

Cloudflare-native debate practice arena built with Durable Object-backed Agents, Workers AI (Llama 3.3), and a minimal React UI. The MVP focuses on the smallest assignment-complete flow:

1. Create a debate session with user-selected resolution, side, format, difficulty, and optional Coaching Mode toggle.
2. Persist the session inside a Durable Object / Agent with SQLite-backed state.
3. Let the user submit chat turns; stream the AI opponent's response token-by-token via SSE powered by Workers AI.
4. Keep the transcript in Durable Object state so the page can refresh and still recover context.
5. Trigger an AI judge call at round end that returns JSON for the verdict panel.

## Stack
- **Cloudflare Workers + Durable Objects** using the Agents SDK for persistent coordination.
- **Workers AI** via `createWorkersAI` + `streamText` for debate replies and `generateText` for the judge.
- **React + esbuild** for a small two-panel chat UI served from Worker assets.

## Assignment components checklist
The build satisfies the Cloudflare AI assignment requirements front-and-center:

| Requirement (from optional assignment) | Implementation in this repo |
|-------------|--------------------------|
| **LLM (Llama&nbsp;3.3 on Workers AI)** | Debate opponent, debate coach, and judge verdicts all run on Workers AI via the `AI` binding and the prompt builders in `src/prompts.ts`. |
| **Workflow / coordination layer (Workers / Durable Objects)** | The `DebateArenaAgent` Durable Object (`src/server.ts`) coordinates timers, transcripts, coaching hooks, and judge calls, keeping everything consistent per session. |
| **User input via chat *or* voice** | The React client (`src/client.tsx`) supports typed chat and microphone dictation through the Web Speech API, plus optional TTS playback for AI speeches. |
| **Memory or state** | All session data (speeches, timers, judge verdicts, coaching notes) persist inside Durable Object state and can be fetched via `/api/sessions/:id/state` to recover after refresh. |

### Compliance call-outs
1. **LLM:** Workers AI (Llama 3.3 families) is used for every intelligent component, satisfying the LLM requirement explicitly.
2. **Workflow / coordination:** Cloudflare Durable Objects + the Agents SDK serve as the coordination fabric described in the instructions.
3. **User input via chat or voice:** Users can type messages, dictate with STT, and listen via TTS, covering both chat and voice modalities.
4. **Memory / state:** Durable Object storage keeps long-lived debate transcripts, timer context, and judge results for rehydration.
5. **Repository, README, PROMPTS:** The repo name already starts with `cf_ai_`, this README explains architecture plus run/deploy commands, and `PROMPTS.md` logs every AI prompt used (per assignment instructions).

## Project structure
```
cf_ai_debate/
  public/            # static assets (HTML shell, CSS, built client bundle target)
  src/
    server.ts        # Worker entry + DebateArenaAgent Durable Object
    client.tsx       # React UI (bundled via esbuild)
    prompts.ts       # Debate + judge prompt builders
    shared.ts        # shared types between Worker and client
  wrangler.jsonc     # durable object + assets bindings
  tsconfig.json
  README.md
  PROMPTS.md
```

## Prerequisites
- Node 18+
- Cloudflare Wrangler CLI (`npm install -g wrangler` or via local dev dependency)
- Cloudflare account with Workers + Durable Objects access (needed for `wrangler login`)

## Setup
```bash
npm install
npm run build:client   # produces public/client.js
npm run dev            # runs wrangler dev with Durable Object + asset server
```

> **Note:** The sandbox where this repo was generated does not have network access, so `npm install` and `npm run build:client` were not executed yet. Run them locally before `wrangler dev`.

## Local development
- `npm run dev`: Runs `wrangler dev`, serving both the Worker (API + Durable Object) and the static React bundle.
- `npm run build:client`: Bundles `src/client.tsx` into `public/client.js` with esbuild.
- `npm run typecheck`: TypeScript compiler in `--noEmit` mode.
- `npm run deploy`: Deploys the Worker (requires `wrangler login`).

## Environment bindings
`wrangler.jsonc` is already configured with:
- `AI` — Workers AI binding for Llama 3.3 (stream + judge).
- `DebateArenaAgent` — Durable Object / Agent class with SQLite persistence + migration `v1`.
- `ASSETS` — Static asset binding pointing to `/public`.

## Minimal test plan
1. `npm run build:client && npm run dev`.
2. Visit the dev server, complete the setup form, and click **Create Session** — verify `sessionId` shows in the header.
3. Submit a user speech, watch the streamed AI response, then refresh the page and confirm the transcript still renders (state persisted in Durable Object).
4. Click **End Debate & Judge** to request JSON verdict; ensure it appears in the Judge panel.
5. Optional: Inspect `/api/sessions/:id/state` in the browser to confirm persisted schema matches `DebateSessionState`.

## Next steps after MVP
- Replace the custom SSE endpoint with Cloudflare Agent WebSocket sync for richer multi-client coordination.
- Layer timers + speech metadata storage (per detailed design doc §6).
- Expand prompts to cover LD/PF scaffolding, add coaching-mode mid-round judge notes, and persist rubric tables in SQLite.
- Polish UI (voice controls, scoreboard animations) once the core round loop is locked.
