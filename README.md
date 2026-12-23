# cf_ai_oncall_copilot

**On-call Copilot** is an AI incident-response assistant built on Cloudflare. Paste a production
alert into the chat and it:

- opens an incident and starts a durable triage Workflow, without making you wait;
- fills in severity, likely causes and 5 next steps live, in every open tab;
- logs what you do on the incident timeline;
- asks for your approval before any status change (mitigated or resolved);
- remembers each resolution per service (and notes you approve) and cites them the next time that service breaks;
- drafts a blameless postmortem you can export as Markdown.

**Live demo:** https://cf-ai-oncall-copilot.daglinirmit.workers.dev/?room=demo (pick your own `?room=` name to get a clean room).

How it fits together, and a hop-by-hop walkthrough of one alert: [ARCHITECTURE.md](ARCHITECTURE.md).
The review findings and fixes: [REVIEW.md](REVIEW.md). Every prompt used to build it: [PROMPTS.md](PROMPTS.md).

## How the four Cloudflare requirements are met

| Requirement | How |
| --- | --- |
| **LLM** | Llama 3.3 70B on Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`). Chat uses streamed tool calling through `workers-ai-provider` and the AI SDK. Triage steps and the postmortem use Workers AI JSON mode with a schema, validated by zod. |
| **Workflow / coordination** | `TriageWorkflow` (Cloudflare Workflows), started from the Agent with `runWorkflow`. Steps: `load-memory`, `classify`, `hypotheses`, `next-steps`, `post-summary`. Each step retries 3 times with exponential backoff and a 2 minute timeout. It writes back to the Agent after every step through idempotent RPCs, so the UI fills in live. |
| **User input (chat)** | React app on Workers static assets. Chat, live state and approvals share one WebSocket per tab (`useAgent`, `useAgentChat`). Resolving an incident shows an Approve / Deny card (human in the loop). |
| **Memory / state** | `OncallAgent`, a Durable Object per room. It holds chat history, live incident state (synced to every tab, read-only for browsers) and SQLite tables: `service_memory` (resolutions and notes per service, used by triage) and `incident_archive` (older resolved incidents). |

## Run locally

Requirements: Node.js 20+ and a Cloudflare account (free plan works). Workers AI always runs
remotely, so you must be logged in even for local development.

```bash
npm install
npx wrangler login
npm run dev
```

Open the URL Vite prints (usually http://localhost:5173). Add `?room=<name>` to use a separate
room; names are 1 to 63 lowercase letters, digits or dashes.

Optional shared key for local testing: copy `.dev.vars.example` to `.dev.vars`, set `ROOM_KEY`, and
open `http://localhost:5173/?room=demo&key=<value>`.

## Deploy

```bash
npx wrangler login        # once
npm run deploy            # builds the client, deploys Worker, Durable Object, Workflow and assets
```

Wrangler prints the `https://cf-ai-oncall-copilot.<your-subdomain>.workers.dev` URL. To watch
Workflow steps and errors while you use it:

```bash
npx wrangler tail cf-ai-oncall-copilot --format pretty
```

To require a shared key on the deployed app (recommended for anything you share):

```bash
npx wrangler secret put ROOM_KEY
```

Then open `<URL>/?room=<name>&key=<value>`. Without `ROOM_KEY`, rooms are open (see Known limits).

## Commands

```bash
npm run dev       # local dev (needs wrangler login for Workers AI)
npm test          # Vitest inside the Workers runtime (offline, no login needed)
npm run check     # TypeScript type check
npm run types     # regenerate env.d.ts after changing wrangler.jsonc
npm run deploy    # build and deploy
```

## Demo script (about 3 minutes)

1. Open `<URL>/?room=demo`. Open the same URL in a second tab and keep both visible.
2. Click the **payments-api latency + Redis** sample, or paste:
   `payments-api p99 4.8s, 5xx 12%, started after deploy v2.31.0, Redis CPU 95%`
3. The reply arrives in seconds with `INC-XXXX`, while triage keeps running: classification, then
   likely causes with confidence badges, then 5 next steps, then a 3-line summary in the chat.
   The second tab updates at the same time.
4. Type `rolled back to v2.30.0`. It appears on the timeline as an action.
5. Type `resolved, cause was Redis eviction storm after v2.31.0 cache change, fix was rollback plus maxmemory bump`.
   An **Approve / Deny** card appears. Click **Approve**. The status changes to resolved and the
   resolution is saved to memory.
6. Type `draft the postmortem`. It appears in the panel labeled **Final**. Duration, the UTC
   timeline, cause and fix come from the stored record; anything unknown says "Unknown – fill in".
   Click **Export .md** or **Copy**.

## Memory-recall demo

This shows memory working across incidents:

1. Do steps 2 to 5 above, so `payments-api` has one resolved incident (call it `INC-AAAA`) with its
   cause and fix saved.
2. Paste a new alert for the same service, for example:
   `payments-api p99 3.9s and rising, Redis evictions spiking, deploy v2.32.0 rolled out 10 min ago`
3. The `load-memory` step loads `INC-AAAA`'s resolution. In **Likely causes**, a hypothesis
   carries a **From history** badge listing `INC-AAAA`, and the chat summary ends with
   `Based on INC-AAAA.` Click the badge to jump to the old incident.
4. Optional: type `remember that payments-api depends on the shared Redis cluster in us-east` and
   approve the memory card. The next triage for that service can cite it as `note-N`.

Only refs that were actually loaded count: if the model invents a reference, it is dropped before saving.

## Known limits

- **Rooms are open by default.** Anyone who knows the URL and room name can read and write that
  room. Set `ROOM_KEY` for a shared password. It is one key for all rooms, not per-user identity;
  put Cloudflare Access in front for real accounts.
- **One model, no fallback.** If Workers AI is down or rate-limited, triage steps retry 3 times
  and then the incident shows "Triage failed". Chat returns an error. Nothing is lost.
- **Llama can be wrong.** Triage is a starting point. Output is schema-checked, and resolving
  always needs a human click, but causes and next steps are suggestions.
- **Bounded history.** The model sees the last 40 chat messages; incident facts come from tools,
  not the transcript. Live state keeps open incidents plus the 25 newest resolved ones; older ones
  are archived in SQL. They're still reachable by ID ("show INC-XXXX") but not listed in the UI.
  Timelines keep the original alert plus the latest 199 entries.
- **Memory is per room.** `payments-api` memory in room `a` is not visible in room `b`. Only the 5
  newest memory rows for a service go into triage.
- **Not tested at scale.** One Durable Object per room handles a team's on-call traffic, not
  thousands of concurrent writers in one room.
- **Workflow retries can repeat a model call.** If a step's write succeeded but the step failed
  afterwards, the retry calls the model again and the newer answer wins. State stays consistent;
  the chat summary still posts once.

## Stack (pinned)

| Package | Version | Note |
| --- | --- | --- |
| agents | 0.38.1 | |
| @cloudflare/ai-chat | 0.13.0 | |
| ai | 7.1.18 | |
| workers-ai-provider | 4.0.1 | |
| wrangler | 4.177.0 | |
| vite | 8.4.5 | |
| @cloudflare/vite-plugin | 1.72.3 | 1.x still reads `wrangler.jsonc`; 2.x requires `cloudflare.config.ts` |
| vitest | 4.1.12 | |
| @cloudflare/vitest-plugin | 1.13.2 | renamed `@cloudflare/vitest-pool-workers` (deprecated; bundles a runtime older than this compatibility date) |
| tailwindcss | 4.3.5 | |

`.npmrc` sets `legacy-peer-deps=true` to work around an npm 10 resolver crash with this
dependency set; the optional peers that are actually needed (`@modelcontextprotocol/client`,
`@babel/core`, `@ai-sdk/react`) are listed explicitly in `package.json`.

## Layout

```
wrangler.jsonc          AI, OncallAgent Durable Object, TRIAGE_WORKFLOW, static assets
src/shared.ts           Types, limits and room validation shared by Worker and client
src/prompts.ts          Every LLM prompt (also copied into PROMPTS.md)
src/server.ts           OncallAgent: state, archive, memory, Workflow RPCs, chat + tools; checkAccess
src/triage-workflow.ts  TriageWorkflow: 5 durable steps
src/postmortem.ts       Postmortem facts (code) + narrative (model, zod) renderer
src/llm.ts              Workers AI JSON-mode helper
src/app.tsx             React UI: filters, incident detail, chat, approval card
src/env-secrets.d.ts    Optional ROOM_KEY secret merged into the generated Env
test/                   15 Vitest tests in the Workers runtime
scripts/smoke.md        Smoke test checklist and run log
ARCHITECTURE.md         Components, sequence diagram, one-alert walkthrough, security model
REVIEW.md               Review findings and fixes
PROMPTS.md              Every prompt given to the AI coding assistant, plus the runtime prompts
```
