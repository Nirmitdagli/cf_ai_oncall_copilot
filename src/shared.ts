// Types shared by the Worker (OncallAgent + TriageWorkflow) and the React client.

/** Incident IDs look like "INC-7K2Q": the prefix plus 4 uppercase alphanumerics. */
export type IncidentId = `INC-${string}`;

export type Severity = "SEV1" | "SEV2" | "SEV3" | "SEV4";

export type IncidentStatus = "investigating" | "mitigated" | "resolved";

export type TriageStatus = "idle" | "running" | "done" | "failed";

export type TimelineKind = "alert" | "action" | "note" | "status" | "ai";

export interface TimelineEntry {
  /** ISO 8601 timestamp. */
  at: string;
  kind: TimelineKind;
  text: string;
  /** Who wrote the entry: an engineer's name, "copilot", or "system". */
  author: string;
}

export const CATEGORIES = [
  "latency",
  "errors",
  "deploy",
  "capacity",
  "dependency",
  "security",
  "other"
] as const;
export type Category = (typeof CATEGORIES)[number];

export interface Classification {
  severity: Severity;
  category: Category;
  blastRadius: string;
}

export type Confidence = "low" | "med" | "high";

export interface Hypothesis {
  cause: string;
  evidence: string[];
  confidence: Confidence;
  /** Memory references this hypothesis relied on: incident IDs ("INC-3ABC") or note IDs ("note-12"). */
  memoryRefs: string[];
}

export interface Triage {
  classification: Classification;
  hypotheses: Hypothesis[];
  nextSteps: string[];
  /** Exact memory references (incident IDs / note IDs) this triage run relied on. */
  memoryUsed: string[];
}

export interface Incident {
  id: IncidentId;
  title: string;
  service: string;
  severity: Severity;
  category: Category | "unknown";
  status: IncidentStatus;
  /** ISO 8601 timestamp. */
  createdAt: string;
  timeline: TimelineEntry[];
  triage?: Triage;
  triageStatus: TriageStatus;
  /** Workflow instance ID of the current triage run; writes from older runs are ignored. */
  triageRunId?: string;
  triageError?: string;
  /** Markdown. */
  postmortem?: string;
}

/** A partial triage result written by one Workflow step. */
export interface TriageStepUpdate {
  /** Workflow instance ID that produced this update. */
  runId?: string;
  classification?: Classification;
  hypotheses?: Hypothesis[];
  nextSteps?: string[];
  memoryUsed?: string[];
  /** Set by the final step: marks triage done. */
  done?: boolean;
}

/** Result of an RPC write, so callers (and tests) can see whether it applied. */
export type WriteResult =
  | { applied: true }
  | { applied: false; reason: "not-found" | "stale-run" | "already-final" | "duplicate" };

export interface ServiceMemoryRow {
  id: number;
  service: string;
  kind: "resolution" | "note";
  incident_id: string | null;
  cause: string | null;
  fix: string | null;
  text: string;
  created_at: string;
}

export interface AgentState {
  incidents: Record<string, Incident>;
}

/** Memory reference used in Triage.memoryUsed / Hypothesis.memoryRefs. */
export function memoryRefOf(row: Pick<ServiceMemoryRow, "id" | "kind" | "incident_id">): string {
  return row.kind === "resolution" && row.incident_id ? row.incident_id : `note-${row.id}`;
}

export const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

/**
 * Room names become Durable Object names and URL segments, so keep them boring:
 * lowercase letters, digits and dashes, 1 to 63 characters, starting with a letter or digit.
 */
export const ROOM_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function isValidRoom(name: string): boolean {
  return ROOM_PATTERN.test(name);
}

/** Size limits that keep Agent state, Workflow payloads and model context bounded. */
export const LIMITS = {
  /** Resolved incidents kept in live state; older ones move to the incident_archive SQL table. */
  resolvedInState: 25,
  /** Timeline entries kept per incident (the first alert is always kept). */
  timelineEntries: 200,
  /** Characters of alert text stored and sent to the model. */
  alertChars: 4000,
  /** Most recent chat messages sent to the model on each turn. */
  chatHistoryMessages: 40,
  /** Output token cap for chat replies (Workers AI defaults to 256 when unset). */
  chatMaxOutputTokens: 1024
} as const;
