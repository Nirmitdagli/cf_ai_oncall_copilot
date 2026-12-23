# Architecture

On-call Copilot has five moving parts, all on Cloudflare:

| Part | What it is | Owns |
| --- | --- | --- |
| Browser | React app served from Workers static assets (`src/app.tsx`) | Nothing durable. Renders state, sends chat messages and approvals |
| WebSocket | One connection per tab to `/agents/oncall-agent/<room>` (`useAgent` + `useAgentChat`) | Carries chat streams, state broadcasts and RPC calls both ways |
| `OncallAgent` | Durable Object, one instance per room (`src/server.ts`) | Chat history, live incident state, SQL memory, starting Workflows |
| Llama 3.3 | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` on Workers AI | Nothing. Stateless model calls: streamed chat with tools, and JSON-mode calls |
| `TriageWorkflow` | Cloudflare Workflow (`src/triage-workflow.ts`) | Its own step results. Writes back to the Agent only through idempotent RPCs |
| SQL memory | SQLite inside the Durable Object | `service_memory` (resolutions and notes per service), `incident_archive` (old resolved incidents) |

## Who talks to whom

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser (React)
    participant W as Worker fetch + checkAccess
    participant A as OncallAgent DO (room)
    participant L as Llama 3.3 (Workers AI)
    participant F as TriageWorkflow
    participant S as SQL (in the DO)

    B->>W: WebSocket /agents/oncall-agent/<room>?key=...
    W->>W: checkAccess: room name valid? ROOM_KEY matches?
    W->>A: upgrade forwarded (routeAgentRequest)
    A-->>B: current state + chat history

    B->>A: chat message (useAgentChat.sendMessage)
    A->>L: streamText(system, last 40 messages, 7 tools)
    L-->>A: tool call openIncident(alertText, service, title)
    A->>A: createIncident -> putIncident -> setState
    A-->>B: state broadcast (incident appears)
    A->>F: runWorkflow("TRIAGE_WORKFLOW", {room, incidentId}, {id: runId})
    A-->>L: tool result {incidentId, "started in background"}
    L-->>A: reply text (streamed)
    A-->>B: streamed reply chunks

    F->>A: step load-memory: getIncidentSnapshot, getServiceMemory
    A->>S: SELECT service_memory WHERE service = ?
    F->>L: step classify (JSON mode, zod)
    F->>A: applyTriageStep(classification)
    A-->>B: state broadcast (severity badge)
    F->>L: step hypotheses (with <memory> refs)
    F->>A: applyTriageStep(hypotheses, memoryUsed)
    A-->>B: state broadcast (likely causes)
    F->>L: step next-steps
    F->>A: applyTriageStep(nextSteps, done)
    F->>A: step post-summary: postChatMessage(summary, runId)
    A-->>B: summary message in chat

    B->>A: "resolved, cause X, fix Y"
    A->>L: streamText
    L-->>A: tool call setStatus(resolved) needs approval
    A-->>B: Approve / Deny card
    B->>A: addToolApprovalResponse(approved)
    A->>S: INSERT OR IGNORE resolution row
    A->>S: archive resolved incidents beyond 25
```

## The rules that keep it correct

- **One Durable Object per room.** `?room=payments-team` maps to the DO named `payments-team`. Everything for that room (chat, incidents, memory) is in one place, single-threaded, so there are no cross-request races.
- **Only the server changes state.** `validateStateChange` rejects client writes. All changes go through a few private mutators (`putIncident`, `appendTimeline`, `setIncidentStatus` and so on), and each one ends in `setState`, which broadcasts to every open tab.
- **State stays small.** State is sent to every client on every change, so it holds open incidents plus the 25 most recent resolved ones. Older resolved incidents move to `incident_archive`. Timelines keep the original alert plus the latest 199 entries, and alert text is capped at 4,000 characters.
- **Memory is SQL, not state.** Resolutions and notes live in `service_memory`. Only the newest 5 rows for the service are loaded into triage.
- **The Workflow is durable and replay-safe.** Step names are fixed strings. Every step that writes calls an idempotent Agent RPC: duplicates and writes from an older run (`runId` mismatch) are ignored. The chat summary is posted in its own step and keyed by the run ID, so it can't post twice.
- **The model never writes facts directly.** Triage steps use Workers AI JSON mode with a schema, then zod validation; invalid output throws and the step retries (3 times, exponential backoff). Postmortem facts (duration, timeline, cause, fix) are rendered by code; the model writes only narrative.
- **Humans approve every status change and every memory write.** `rememberServiceNote` also needs approval, because a note shapes every future triage for that service.
- **Status changes in detail.** `setStatus` always uses `needsApproval`, so nothing is mitigated, resolved or written to memory until someone clicks Approve. After it opens an incident, the model gets no more tools for the rest of that turn (`prepareStep`), so it can't log actions or change status on its own (a guardrail added after the deployed smoke test showed Llama doing both on its own).

## Walkthrough: pasting one alert

What happens when you paste `payments-api p99 4.8s, 5xx 12%, started after deploy v2.31.0, Redis CPU 95%` and press Enter, naming the function at each hop.

**In the browser**

1. Each keypress only runs `setInput` (React state in `OncallRoom`). No network calls and no model calls while you type.
2. Enter runs the textarea's `onKeyDown`, then the form `onSubmit`, then `send(text)`. `send` trims the text, ignores it if a reply is still streaming, and calls `sendMessage({ role: "user", parts: [...] })` from `useAgentChat`.
3. `useAgentChat` sends the message as a chat request frame over the room's existing WebSocket. That socket was opened by `useAgent`, and `checkAccess` already validated the room name and optional `ROOM_KEY` when it connected.

**In the Agent, chat turn**

4. `AIChatAgent` (the base class of `OncallAgent`) receives the frame, appends the message to `this.messages`, persists it to the DO's SQLite, and calls `OncallAgent.onChatMessage`.
5. `onChatMessage` builds the system prompt with `buildSystemPrompt` (current time plus the list of open incidents). It converts the last 40 messages with `convertToModelMessages`, trims old tool payloads with `pruneMessages`, and calls `streamText` with Llama 3.3, the 7 tools, `maxOutputTokens: 1024` and `stopWhen: stepCountIs(6)`.
6. Llama returns a tool call: `openIncident({ alertText, service: "payments-api", title: "payments-api p99 latency and 5xx after v2.31.0" })`. The AI SDK validates the arguments against the tool's zod schema.
7. The tool's `execute` runs `createIncident`. That calls `normalizeService` (lowercase, trimmed) and `randomIncidentId` (for example `INC-7K2Q`), caps the alert text, and calls `putIncident`, which calls `setState`. Every open tab receives the new state, and `IncidentList` shows the incident with status investigating.
8. `execute` then calls `startTriage(incidentId)`. It makes a run ID (`triage-INC-7K2Q-ab12cd34`), records it with `setTriageStatus(..., "running", runId)` so the UI shows skeletons, and calls `runWorkflow("TRIAGE_WORKFLOW", { room, incidentId }, { id: runId })`. This returns as soon as the run is queued; the chat does not wait for triage.
9. The tool result `{ incidentId, triage: "started in background" }` goes back to Llama, which writes a short reply ("Opened INC-7K2Q, triage is running"). `toUIMessageStreamResponse` streams it over the WebSocket, `useAgentChat` updates `messages`, and the reply renders with an `openIncident ✓` chip.

**In the Workflow, running beside the chat**

10. `TriageWorkflow.run` starts. Step `load-memory`: `getAgentByName(env.OncallAgent, room)` returns a stub for the same DO, then `getIncidentSnapshot` and `getServiceMemory("payments-api")` run `SELECT ... FROM service_memory ... LIMIT 5`. The step returns the alert, service and memory rows, which the Workflow stores durably.
11. Step `classify`: `askJson` calls `env.AI.run(MODEL, { response_format: { type: "json_schema", ... } })` with `CLASSIFY_PROMPT`, and `ClassificationSchema.parse` validates the result (for example SEV2, latency). Then `applyTriageStep(incidentId, { runId, classification })`. Inside the Agent it checks the incident exists, the run isn't stale and triage isn't final, merges the result, updates the incident's severity and category, and calls `setState`. The SEV badge appears in every tab.
12. Step `hypotheses`: `askJson` with `HYPOTHESES_PROMPT`. The memory rows are listed in a `<memory>` block as `ref=INC-...` or `ref=note-N`. Any `memoryRefs` the model returns that weren't loaded are dropped. `applyTriageStep` saves up to 3 causes with confidence badges and `memoryUsed`; if a past incident was cited, a **From history** badge appears.
13. Step `next-steps`: `askJson` with `NEXT_STEPS_PROMPT` returns exactly 5 steps. `applyTriageStep(..., { nextSteps, done: true })` sets triage to done and appends one timeline entry: "Triage complete: SEV2 latency. Most likely cause: ...".
14. Step `post-summary` builds the 3-line summary from the earlier steps' outputs and calls `postChatMessage(summary, runId)`. The message ID is `wf-<runId>`, so a retry is a no-op. `persistMessages` saves the message and broadcasts it, and the summary appears in the chat.
15. If any step still fails after 3 retries, the `catch` runs step `mark-failed`, which calls `markTriageFailed`. The incident shows "Triage failed: reason", and the chat keeps working.

## Security model

- **Anyone with the URL can join a room by default.** Room names are not secrets. For a shared deployment, set a key with `npx wrangler secret put ROOM_KEY` and open the app with `?key=<value>`. `checkAccess` runs for every WebSocket and HTTP request to `/agents/*` and compares SHA-256 digests in constant time. The browser moves the key into `sessionStorage` and removes it from the address bar. This is a shared password, not per-user auth; put Cloudflare Access in front for real identity.
- **Room names are validated** (`^[a-z0-9][a-z0-9-]{0,62}$`) on the server and in the client.
- **Browser input is checked.** Callable RPCs (`lookupMemory`) validate their arguments with zod. Tool arguments are validated by their zod schemas.
- **Prompt injection.** Alert text and memory are wrapped in tags and the prompts say to treat them as data. The model can't change state except through the 7 tools, and resolving needs a human click.
- **No secrets in code.** `ROOM_KEY` is a Wrangler secret (`.dev.vars` locally, which is git-ignored). The Workers AI binding needs no key.
