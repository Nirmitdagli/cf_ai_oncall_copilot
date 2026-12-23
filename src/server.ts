import { callable, routeAgentRequest } from "agents";
import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import {
  convertToModelMessages,
  pruneMessages,
  simulateStreamingMiddleware,
  stepCountIs,
  streamText,
  tool,
  wrapLanguageModel,
  type UIMessage
} from "ai";
import { createWorkersAI } from "workers-ai-provider";
import { z } from "zod";
import { askJson } from "./llm";
import {
  EMPTY_NARRATIVE,
  PostmortemNarrativeSchema,
  collectPostmortemFacts,
  factsForModel,
  renderPostmortem
} from "./postmortem";
import { POSTMORTEM_PROMPT, buildSystemPrompt } from "./prompts";
import type { TriageParams } from "./triage-workflow";
import { LIMITS, MODEL, isValidRoom } from "./shared";
import type {
  AgentState,
  Category,
  Incident,
  IncidentId,
  IncidentStatus,
  ServiceMemoryRow,
  Severity,
  TimelineEntry,
  TimelineKind,
  Triage,
  TriageStatus,
  TriageStepUpdate,
  WriteResult
} from "./shared";

export { TriageWorkflow } from "./triage-workflow";

/** "Payments-API " and "payments-api" must share one memory. */
export function normalizeService(service: string): string {
  return service.trim().toLowerCase();
}

const ID_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I to avoid misreads

function randomIncidentId(): IncidentId {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return `INC-${Array.from(bytes, (b) => ID_ALPHABET[b % ID_ALPHABET.length]).join("")}`;
}

/** FNV-1a, used to give Workflow chat posts a stable ID so retries do not duplicate them. */
function stableHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

const now = () => new Date().toISOString();

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)} [truncated]`;
}

/** Last time anything happened on an incident (used to pick which resolved ones to archive). */
function lastActivity(incident: Incident): string {
  return incident.timeline[incident.timeline.length - 1]?.at ?? incident.createdAt;
}

/**
 * Chat model. Llama 3.3's streamed tool-call deltas arrive duplicated on Workers AI
 * (found in the deployed smoke test: arguments became "PagerPagerDDutyuty..." and no
 * tool ever ran). So the model is called without streaming, which returns each tool
 * call complete, and simulateStreamingMiddleware replays it as a stream for the UI.
 */
export function chatModel(workersai: ReturnType<typeof createWorkersAI>, sessionAffinity?: string) {
  return wrapLanguageModel({
    model: workersai(MODEL, { sessionAffinity }),
    middleware: simulateStreamingMiddleware()
  });
}

const LookupRefsSchema = z.array(z.string().min(1).max(40)).max(10);

/** Max model/tool round-trips per chat turn: Llama can loop on tool calls. */
const MAX_TOOL_STEPS = 6;
const ENGINEER = "engineer";

export interface CreateIncidentInput {
  title: string;
  service: string;
  alertText: string;
  author: string;
  severity?: Severity;
  category?: Category;
}

/**
 * One OncallAgent (Durable Object) per room, e.g. ?room=payments-team.
 *
 * - Live incident state is in this.state and only changes through the small
 *   private mutators below; each one calls setState so every open browser updates.
 * - Long-term memory is the service_memory SQL table and survives across incidents.
 * - The public RPC methods are what TriageWorkflow calls. Workflow steps can be
 *   retried, so every RPC is idempotent and ignores writes from stale runs.
 */
export class OncallAgent extends AIChatAgent<Env, AgentState> {
  initialState: AgentState = { incidents: {} };

  onStart() {
    this.sql`CREATE TABLE IF NOT EXISTS service_memory (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      service TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('resolution', 'note')),
      incident_id TEXT NULL,
      cause TEXT NULL,
      fix TEXT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (incident_id, kind)
    )`;
    this.sql`CREATE INDEX IF NOT EXISTS idx_service_memory_service ON service_memory (service)`;
    // Resolved incidents beyond LIMITS.resolvedInState live here, so state (sent to
    // every browser on every change) stays small however long the room is used.
    this.sql`CREATE TABLE IF NOT EXISTS incident_archive (
      id TEXT PRIMARY KEY,
      service TEXT NOT NULL,
      last_activity TEXT NOT NULL,
      json TEXT NOT NULL
    )`;
    // Only fast local SQLite work here: no model calls, fetches or Workflow starts.
    this.archiveOldIncidents();
  }

  /** Browsers may read state but never write it: all changes go through the mutators below. */
  validateStateChange(_nextState: AgentState, source: unknown) {
    if (source !== "server") throw new Error("Incident state is read-only for clients");
  }

  // ── Private state mutators (the only code that changes incident state) ──

  private getIncident(id: string): Incident | undefined {
    return this.state.incidents[id];
  }

  private putIncident(incident: Incident) {
    const { timeline } = incident;
    const capped =
      timeline.length > LIMITS.timelineEntries
        ? { ...incident, timeline: [timeline[0], ...timeline.slice(-(LIMITS.timelineEntries - 1))] }
        : incident;
    this.setState({
      ...this.state,
      incidents: { ...this.state.incidents, [incident.id]: capped }
    });
  }

  /** Move resolved incidents beyond LIMITS.resolvedInState (oldest activity first) into SQL. */
  private archiveOldIncidents() {
    const resolved = Object.values(this.state.incidents)
      .filter((i) => i.status === "resolved")
      .sort((a, b) => lastActivity(b).localeCompare(lastActivity(a)));
    const toArchive = resolved.slice(LIMITS.resolvedInState);
    if (toArchive.length === 0) return;
    const incidents = { ...this.state.incidents };
    for (const incident of toArchive) {
      this.sql`INSERT OR REPLACE INTO incident_archive (id, service, last_activity, json)
               VALUES (${incident.id}, ${incident.service}, ${lastActivity(incident)}, ${JSON.stringify(incident)})`;
      delete incidents[incident.id];
    }
    this.setState({ ...this.state, incidents });
  }

  private readArchived(id: string): Incident | undefined {
    const [row] = this.sql<{ json: string }>`SELECT json FROM incident_archive WHERE id = ${id}`;
    return row ? (JSON.parse(row.json) as Incident) : undefined;
  }

  /** Live incident, or an archived one moved back into state so it can be changed again. */
  private getOrRestoreIncident(id: string): Incident | undefined {
    const live = this.getIncident(id);
    if (live) return live;
    const archived = this.readArchived(id);
    if (!archived) return undefined;
    this.sql`DELETE FROM incident_archive WHERE id = ${id}`;
    this.putIncident(archived);
    return archived;
  }

  private createIncident(input: CreateIncidentInput): Incident {
    let id = randomIncidentId();
    while (this.state.incidents[id]) id = randomIncidentId();
    const createdAt = now();
    const incident: Incident = {
      id,
      title: input.title.trim(),
      service: normalizeService(input.service),
      severity: input.severity ?? "SEV3",
      category: input.category ?? "unknown",
      status: "investigating",
      createdAt,
      timeline: [
        { at: createdAt, kind: "alert", text: truncate(input.alertText, LIMITS.alertChars), author: input.author }
      ],
      triageStatus: "idle"
    };
    this.putIncident(incident);
    return incident;
  }

  private appendTimeline(id: string, kind: TimelineKind, text: string, author: string): WriteResult {
    const incident = this.getIncident(id);
    if (!incident) return { applied: false, reason: "not-found" };
    // Llama sometimes re-logs an earlier action on a later turn: an identical
    // engineer action or note is recorded once.
    if (kind === "action" || kind === "note") {
      const key = text.trim().toLowerCase();
      if (incident.timeline.some((t) => t.kind === kind && t.text.trim().toLowerCase() === key)) {
        return { applied: false, reason: "duplicate" };
      }
    }
    const entry: TimelineEntry = { at: now(), kind, text, author };
    this.putIncident({ ...incident, timeline: [...incident.timeline, entry] });
    return { applied: true };
  }

  /**
   * Change status. Setting the status it already has is a no-op, so a retried
   * call cannot add a second timeline entry or a second memory row.
   * Resolving writes one 'resolution' row to long-term service memory.
   */
  private setIncidentStatus(
    id: string,
    status: IncidentStatus,
    opts: { author: string; cause?: string; fix?: string; note?: string }
  ): WriteResult {
    const incident = this.getIncident(id);
    if (!incident) return { applied: false, reason: "not-found" };
    if (incident.status === status) return { applied: false, reason: "duplicate" };

    const detail = [opts.note, opts.cause && `cause: ${opts.cause}`, opts.fix && `fix: ${opts.fix}`]
      .filter(Boolean)
      .join("; ");
    this.putIncident({ ...incident, status });
    this.appendTimeline(id, "status", `Status changed to ${status}${detail ? ` (${detail})` : ""}`, opts.author);

    if (status === "resolved") {
      const text = `${incident.id} "${incident.title}" (${incident.severity}) resolved.` +
        (opts.cause ? ` Cause: ${opts.cause}.` : "") +
        (opts.fix ? ` Fix: ${opts.fix}.` : "");
      this.archiveOldIncidents();
      // UNIQUE(incident_id, kind) + OR IGNORE: resolving, reopening and resolving
      // again never creates a second resolution row for the same incident.
      this.sql`INSERT OR IGNORE INTO service_memory (service, kind, incident_id, cause, fix, text, created_at)
               VALUES (${incident.service}, 'resolution', ${incident.id}, ${opts.cause ?? null}, ${opts.fix ?? null}, ${text}, ${now()})`;
    }
    return { applied: true };
  }

  private setTriage(id: string, triage: Triage): WriteResult {
    const incident = this.getIncident(id);
    if (!incident) return { applied: false, reason: "not-found" };
    this.putIncident({ ...incident, triage });
    return { applied: true };
  }

  private setTriageStatus(id: string, triageStatus: TriageStatus, runId?: string, error?: string): WriteResult {
    const incident = this.getIncident(id);
    if (!incident) return { applied: false, reason: "not-found" };
    this.putIncident({
      ...incident,
      triageStatus,
      triageRunId: runId ?? incident.triageRunId,
      triageError: triageStatus === "failed" ? error : undefined
    });
    return { applied: true };
  }

  private setPostmortem(id: string, markdown: string): WriteResult {
    const incident = this.getIncident(id);
    if (!incident) return { applied: false, reason: "not-found" };
    this.putIncident({ ...incident, postmortem: markdown });
    return { applied: true };
  }

  private addServiceNote(service: string, text: string): WriteResult {
    const svc = normalizeService(service);
    const [dup] = this.sql<{ id: number }>`
      SELECT id FROM service_memory WHERE service = ${svc} AND kind = 'note' AND text = ${text}`;
    if (dup) return { applied: false, reason: "duplicate" };
    this.sql`INSERT INTO service_memory (service, kind, incident_id, cause, fix, text, created_at)
             VALUES (${svc}, 'note', NULL, NULL, NULL, ${text}, ${now()})`;
    return { applied: true };
  }

  /** True when a write comes from a run other than the incident's current one. */
  private isStale(incident: Incident, runId?: string) {
    return Boolean(runId && incident.triageRunId && runId !== incident.triageRunId);
  }

  // ── Public RPC methods called by TriageWorkflow ────────────────────────

  /**
   * Merge one Workflow step's partial triage result. Idempotent: applying the
   * same update twice leaves the same state as applying it once. Ignores
   * updates from a stale run and updates after triage already finished.
   */
  async applyTriageStep(incidentId: string, partial: TriageStepUpdate): Promise<WriteResult> {
    const incident = this.getIncident(incidentId);
    if (!incident) return { applied: false, reason: "not-found" };
    if (this.isStale(incident, partial.runId)) return { applied: false, reason: "stale-run" };
    if (incident.triageStatus === "failed" || (incident.triageStatus === "done" && !partial.done)) {
      return { applied: false, reason: "already-final" };
    }

    const current: Triage = incident.triage ?? {
      classification: {
        severity: incident.severity,
        category: incident.category === "unknown" ? "other" : incident.category,
        blastRadius: ""
      },
      hypotheses: [],
      nextSteps: [],
      memoryUsed: []
    };
    const merged: Triage = {
      classification: partial.classification ?? current.classification,
      hypotheses: partial.hypotheses ?? current.hypotheses,
      nextSteps: partial.nextSteps ?? current.nextSteps,
      memoryUsed: partial.memoryUsed ?? current.memoryUsed
    };
    this.setTriage(incidentId, merged);

    // Classification also updates the incident's headline fields.
    if (partial.classification) {
      const latest = this.getIncident(incidentId)!;
      this.putIncident({
        ...latest,
        severity: partial.classification.severity,
        category: partial.classification.category
      });
    }

    const wasDone = incident.triageStatus === "done";
    if (partial.done && !wasDone) {
      this.setTriageStatus(incidentId, "done", partial.runId);
      const top = merged.hypotheses[0]?.cause;
      this.appendTimeline(
        incidentId,
        "ai",
        `Triage complete: ${merged.classification.severity} ${merged.classification.category}.` +
          (top ? ` Most likely cause: ${top.replace(/[.\s]+$/, "")}.` : ""),
        "copilot"
      );
    } else if (!partial.done && incident.triageStatus !== "running") {
      this.setTriageStatus(incidentId, "running", partial.runId);
    }
    return { applied: true };
  }

  /** Mark a triage run failed. Idempotent; ignored for stale runs or finished triage. */
  async markTriageFailed(incidentId: string, error: string, runId?: string): Promise<WriteResult> {
    const incident = this.getIncident(incidentId);
    if (!incident) return { applied: false, reason: "not-found" };
    if (this.isStale(incident, runId)) return { applied: false, reason: "stale-run" };
    if (incident.triageStatus === "done") return { applied: false, reason: "already-final" };
    if (incident.triageStatus === "failed" && incident.triageError === error) {
      return { applied: false, reason: "duplicate" };
    }
    this.setTriageStatus(incidentId, "failed", runId, error);
    this.appendTimeline(incidentId, "ai", `Triage failed: ${error}`, "copilot");
    return { applied: true };
  }

  /**
   * Post an assistant message into the chat without starting a model turn.
   * The message ID is derived from the text, so a retried call is a no-op.
   */
  async postChatMessage(text: string, messageKey?: string): Promise<WriteResult> {
    // Prefer a caller-supplied key (the Workflow run ID): the same run never posts
    // twice, even if a retried step produced slightly different text.
    const id = `wf-${messageKey ?? stableHash(text)}`;
    if (this.messages.some((m) => m.id === id)) return { applied: false, reason: "duplicate" };
    const message: UIMessage = { id, role: "assistant", parts: [{ type: "text", text }] };
    await this.persistMessages([...this.messages, message]);
    return { applied: true };
  }

  /** Read-only copy of one incident (used by TriageWorkflow). */
  async getIncidentSnapshot(incidentId: string): Promise<Incident | null> {
    return this.getIncident(incidentId) ?? this.readArchived(incidentId) ?? null;
  }

  /** Newest-first memory for a service (names are normalized). */
  async getServiceMemory(service: string, limit = 5): Promise<ServiceMemoryRow[]> {
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    return this.sql<ServiceMemoryRow>`
      SELECT id, service, kind, incident_id, cause, fix, text, created_at
      FROM service_memory
      WHERE service = ${normalizeService(service)}
      ORDER BY id DESC
      LIMIT ${safeLimit}`;
  }

  /** Browser: look up stored memory text for refs like "INC-3ABC" or "note-12". */
  @callable()
  async lookupMemory(refs: string[]): Promise<ServiceMemoryRow[]> {
    // Callable arguments come straight from the browser: validate before use.
    const parsed = LookupRefsSchema.safeParse(refs);
    if (!parsed.success) return [];
    const out: ServiceMemoryRow[] = [];
    for (const ref of parsed.data) {
      const rows = ref.startsWith("note-")
        ? this.sql<ServiceMemoryRow>`SELECT * FROM service_memory WHERE id = ${Number(ref.slice(5)) || -1}`
        : this.sql<ServiceMemoryRow>`SELECT * FROM service_memory WHERE incident_id = ${ref} AND kind = 'resolution'`;
      out.push(...rows);
    }
    return out;
  }

  // ── Triage + targeting helpers ─────────────────────────────────────────

  private openIncidents(): Incident[] {
    return Object.values(this.state.incidents).filter((i) => i.status !== "resolved");
  }

  /** Explicit ID if valid, else the only open incident, else an error the model can relay. */
  private resolveTarget(incidentId?: string, opts: { restore: boolean } = { restore: true }): Incident | { error: string } {
    if (incidentId) {
      const id = incidentId.toUpperCase();
      // Writes bring an archived incident back into state; reads leave it archived.
      const found = opts.restore ? this.getOrRestoreIncident(id) : (this.getIncident(id) ?? this.readArchived(id));
      return found ?? { error: `No incident ${incidentId} in this room.` };
    }
    const open = this.openIncidents();
    if (open.length === 1) return open[0];
    if (open.length === 0) return { error: "There are no open incidents." };
    return { error: `Several incidents are open (${open.map((i) => i.id).join(", ")}). Ask which one.` };
  }

  /** Start a triage Workflow run and return immediately; results arrive via applyTriageStep. */
  private async startTriage(incidentId: string): Promise<string> {
    // Record the run ID before the run starts, so its first write can never be
    // mistaken for a stale run's write.
    const runId = `triage-${incidentId}-${crypto.randomUUID().slice(0, 8)}`;
    const incident = this.getIncident(incidentId);
    if (incident) this.putIncident({ ...incident, triage: undefined, triageError: undefined });
    this.setTriageStatus(incidentId, "running", runId);
    const params: TriageParams = { room: this.name, incidentId };
    try {
      await this.runWorkflow("TRIAGE_WORKFLOW", params, { id: runId });
    } catch (err) {
      await this.markTriageFailed(incidentId, `could not start triage: ${String(err).slice(0, 150)}`, runId);
    }
    return runId;
  }

  /**
   * Build the postmortem only from stored data: the incident (timeline, triage,
   * status changes) and its resolution memory row. Chat history is never used.
   * Facts are rendered by code; the model only writes narrative, validated by zod.
   */
  async draftPostmortem(incidentId: string): Promise<string | null> {
    const incident = this.getOrRestoreIncident(incidentId);
    if (!incident) return null;
    const memory = this.sql<ServiceMemoryRow>`
      SELECT * FROM service_memory WHERE incident_id = ${incident.id} AND kind = 'resolution'`;
    const facts = collectPostmortemFacts(incident, memory);

    let narrative = EMPTY_NARRATIVE;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        narrative = await askJson(
          this.env.AI,
          POSTMORTEM_PROMPT,
          `<incident>\n${factsForModel(facts)}\n</incident>`,
          PostmortemNarrativeSchema,
          1500
        );
        break;
      } catch (err) {
        console.warn(`postmortem narrative attempt ${attempt} failed`, err);
      }
    }

    const markdown = renderPostmortem(facts, narrative);
    this.setPostmortem(incident.id, markdown);
    this.appendTimeline(
      incident.id,
      "ai",
      `Postmortem ${incident.status === "resolved" ? "drafted (final)" : "drafted (draft, incident not resolved)"}`,
      "copilot"
    );
    return markdown;
  }

  async onWorkflowError(_workflowName: string, workflowId: string, error: string) {
    const incident = Object.values(this.state.incidents).find((i) => i.triageRunId === workflowId);
    if (incident) await this.markTriageFailed(incident.id, error.slice(0, 200), workflowId);
  }

  // ── Chat ───────────────────────────────────────────────────────────────

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    // Guardrail found in the deployed smoke test: after opening an incident, Llama
    // sometimes logged actions nobody took and changed the status on its own. In the
    // turn that opens an incident, only reading tools are allowed after it.
    let openedThisTurn = false;
    const blockedAfterOpen = { error: "Not allowed in the turn that opened the incident. Wait for the engineer." };
    const workersai = createWorkersAI({ binding: this.env.AI });
    const system = buildSystemPrompt({
      now: now(),
      openIncidents: this.openIncidents().map(
        (i) => `${i.id} (${i.severity}, ${i.service}, ${i.status}): ${i.title}`
      )
    });

    const result = streamText({
      model: chatModel(workersai, this.sessionAffinity),
      system,
      // Bounded context: only the latest messages, with old tool payloads pruned.
      // Llama 3.3 fp8-fast has a 24k token window; incident facts come from tools, not history.
      messages: pruneMessages({
        messages: await convertToModelMessages(this.messages.slice(-LIMITS.chatHistoryMessages)),
        toolCalls: "before-last-2-messages"
      }),
      maxOutputTokens: LIMITS.chatMaxOutputTokens,
      tools: {
        openIncident: tool({
          description:
            "Open a new incident from a pasted alert or outage report. Starts automated triage in the background and returns the incident ID immediately.",
          inputSchema: z.object({
            alertText: z.string().min(1).describe("The alert or report, verbatim"),
            service: z.string().min(1).describe("Primary affected service parsed from the alert, e.g. payments-api"),
            title: z.string().min(1).max(80).describe("Short incident title, e.g. 'payments-api p99 latency spike'")
          }),
          execute: async ({ alertText, service, title }) => {
            const incident = this.createIncident({ title, service, alertText, author: ENGINEER });
            openedThisTurn = true;
            await this.startTriage(incident.id);
            return { incidentId: incident.id, triage: "started in background" };
          }
        }),

        runTriage: tool({
          description: "Re-run automated triage for an incident (for example after new symptoms).",
          inputSchema: z.object({ incidentId: z.string().optional() }),
          execute: async ({ incidentId }) => {
            const target = this.resolveTarget(incidentId);
            if ("error" in target) return target;
            await this.startTriage(target.id);
            return { incidentId: target.id, triage: "restarted in background" };
          }
        }),

        getIncident: tool({
          description: "Read the current record of an incident: status, triage, timeline. Call this before answering about an incident.",
          inputSchema: z.object({ incidentId: z.string().optional() }),
          execute: async ({ incidentId }) => this.resolveTarget(incidentId, { restore: false })
        }),

        logTimeline: tool({
          description: "Add an action or note to an incident timeline, e.g. 'rolled back to v2.30'.",
          inputSchema: z.object({
            incidentId: z.string().optional(),
            kind: z.enum(["action", "note"]).default("action"),
            text: z.string().min(1).max(500)
          }),
          execute: async ({ incidentId, kind, text }) => {
            if (openedThisTurn) return blockedAfterOpen;
            const target = this.resolveTarget(incidentId);
            if ("error" in target) return target;
            const res = this.appendTimeline(target.id, kind, text, ENGINEER);
            return res.applied
              ? { incidentId: target.id, logged: text }
              : { incidentId: target.id, logged: false, reason: res.reason === "duplicate" ? "already on the timeline" : res.reason };
          }
        }),

        setStatus: tool({
          description:
            "Set incident status, only when the engineer asks. Every status change needs the engineer's approval; 'resolved' also requires cause and fix.",
          inputSchema: z.object({
            incidentId: z.string().optional(),
            status: z.enum(["investigating", "mitigated", "resolved"]),
            cause: z.string().max(300).optional().describe("Root cause (required for resolved)"),
            fix: z.string().max(300).optional().describe("What fixed it (required for resolved)"),
            note: z.string().max(300).optional()
          }),
          // Human in the loop: every status change pauses until the engineer clicks Approve.
          needsApproval: async () => true,
          execute: async ({ incidentId, status, cause, fix, note }) => {
            if (openedThisTurn) return blockedAfterOpen;
            const target = this.resolveTarget(incidentId);
            if ("error" in target) return target;
            if (status === "resolved" && (!cause || !fix)) {
              return { error: "Ask the engineer for both the cause and the fix before resolving." };
            }
            const res = this.setIncidentStatus(target.id, status, { author: ENGINEER, cause, fix, note });
            return { incidentId: target.id, status, ...res };
          }
        }),

        rememberServiceNote: tool({
          description: "Save a durable fact about a service to long-term memory (failure modes, runbook tips, dependencies).",
          inputSchema: z.object({ service: z.string().min(1), note: z.string().min(1).max(500) }),
          // Long-term memory shapes every future triage, so the engineer approves each write.
          needsApproval: async () => true,
          execute: async ({ service, note }) => {
            const res = this.addServiceNote(service, note);
            return { saved: res.applied, service: normalizeService(service) };
          }
        }),

        draftPostmortem: tool({
          description:
            "Draft a blameless Markdown postmortem from the stored incident record (never from chat) and save it to the incident.",
          inputSchema: z.object({ incidentId: z.string().optional() }),
          execute: async ({ incidentId }) => {
            const target = this.resolveTarget(incidentId);
            if ("error" in target) return target;
            const markdown = await this.draftPostmortem(target.id);
            return { incidentId: target.id, saved: Boolean(markdown), note: "Postmortem is in the incident panel." };
          }
        })
      },
      // After a step that opened an incident, the model may only write text: no more
      // tools in this turn (triage runs in the Workflow; the engineer decides the rest).
      prepareStep: ({ steps }) =>
        steps.some((st) => st.toolCalls.some((c) => c.toolName === "openIncident"))
          ? { activeTools: [], toolChoice: "none" }
          : {},
      stopWhen: stepCountIs(MAX_TOOL_STEPS),
      abortSignal: options?.abortSignal
    });

    return result.toUIMessageStreamResponse();
  }
}

// ── Access control for /agents/* (WebSocket and HTTP) ─────────────────────

async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/** Constant-time comparison of two equal-length digests (no early exit). */
function digestsEqual(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ (b[i] ?? 0);
  return diff === 0;
}

/**
 * Rooms are open by default: anyone with the URL can join. If the ROOM_KEY secret
 * is set, every connection must carry ?key=<ROOM_KEY> (compared in constant time).
 */
export async function checkAccess(request: Request, roomName: string, className: string, env: Env) {
  if (className !== "OncallAgent") return new Response("Not found", { status: 404 });
  if (!isValidRoom(roomName)) {
    return new Response("Invalid room name: use 1-63 lowercase letters, digits or dashes", { status: 400 });
  }
  if (env.ROOM_KEY) {
    const given = new URL(request.url).searchParams.get("key") ?? "";
    const [a, b] = await Promise.all([sha256(given), sha256(env.ROOM_KEY)]);
    if (!digestsEqual(a, b)) return new Response("Unauthorized", { status: 401 });
  }
  return undefined;
}

export default {
  async fetch(request: Request, env: Env) {
    const guard = (req: Request, route: { name: string; className: string }) =>
      checkAccess(req, route.name, route.className, env);
    return (
      (await routeAgentRequest(request, env, { onBeforeConnect: guard, onBeforeRequest: guard })) ||
      new Response("Not found", { status: 404 })
    );
  }
} satisfies ExportedHandler<Env>;
