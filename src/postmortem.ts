import { z } from "zod";
import type { Incident, ServiceMemoryRow, TimelineEntry } from "./shared";

/**
 * Postmortems are assembled in two parts:
 *  - Facts (header, impact duration, UTC timeline, status changes, resolution) are
 *    rendered by code straight from the stored incident, so no number is ever invented.
 *  - Narrative sections are written by Llama 3.3 in JSON mode from those same facts,
 *    validated with zod, and replaced with a placeholder when missing.
 */

export const UNKNOWN = "Unknown – fill in";

export interface PostmortemFacts {
  id: string;
  title: string;
  service: string;
  severity: string;
  category: string;
  status: string;
  firstAlertAt: string | null;
  resolvedAt: string | null;
  durationMinutes: number | null;
  blastRadius: string | null;
  timeline: TimelineEntry[];
  statusChanges: TimelineEntry[];
  triage: Incident["triage"] | null;
  resolution: { cause: string | null; fix: string | null } | null;
}

export const PostmortemNarrativeSchema = z.object({
  summary: z.string().max(800),
  rootCause: z.string().max(600),
  trigger: z.string().max(400),
  detection: z.string().max(400),
  resolution: z.string().max(600),
  wentWell: z.array(z.string().max(200)).max(5),
  wentPoorly: z.array(z.string().max(200)).max(5),
  actionItems: z
    .array(z.object({ action: z.string().min(1).max(200), priority: z.enum(["P1", "P2", "P3"]) }))
    .max(6)
});
export type PostmortemNarrative = z.infer<typeof PostmortemNarrativeSchema>;

export const EMPTY_NARRATIVE: PostmortemNarrative = {
  summary: "",
  rootCause: "",
  trigger: "",
  detection: "",
  resolution: "",
  wentWell: [],
  wentPoorly: [],
  actionItems: []
};

/** Build postmortem facts only from the stored incident and its resolution memory row. */
export function collectPostmortemFacts(incident: Incident, memory: ServiceMemoryRow[]): PostmortemFacts {
  const firstAlert = incident.timeline.find((t) => t.kind === "alert");
  const statusChanges = incident.timeline.filter((t) => t.kind === "status");
  const resolvedEntry =
    incident.status === "resolved"
      ? [...statusChanges].reverse().find((t) => t.text.startsWith("Status changed to resolved"))
      : undefined;
  const firstAlertAt = firstAlert?.at ?? null;
  const resolvedAt = resolvedEntry?.at ?? null;
  const durationMinutes =
    firstAlertAt && resolvedAt
      ? Math.max(0, Math.round((Date.parse(resolvedAt) - Date.parse(firstAlertAt)) / 60000))
      : null;
  const row = memory.find((m) => m.kind === "resolution" && m.incident_id === incident.id);

  return {
    id: incident.id,
    title: incident.title,
    service: incident.service,
    severity: incident.severity,
    category: incident.category,
    status: incident.status,
    firstAlertAt,
    resolvedAt,
    durationMinutes,
    blastRadius: incident.triage?.classification.blastRadius || null,
    timeline: incident.timeline,
    statusChanges,
    triage: incident.triage ?? null,
    resolution: row ? { cause: row.cause, fix: row.fix } : null
  };
}

const utc = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

export function formatDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h ? `${h} h ${m} min` : `${m} min`;
}

const orUnknown = (s: string | null | undefined) => (s && s.trim() && !/^unknown\.?$/i.test(s.trim()) ? s.trim() : UNKNOWN);
/** Llama sometimes prefixes list items with stray commas or bullets: strip them. */
const cleanItem = (s: string) => s.replace(/^[\s,;\-*•]+/, "").trim();
const bullets = (items: string[]) => {
  const clean = items.map(cleanItem).filter(Boolean);
  return clean.length ? clean.map((i) => `- ${i}`).join("\n") : `- ${UNKNOWN}`;
};
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

/** Render the blameless postmortem Markdown. Facts come from code; narrative from the model. */
export function renderPostmortem(f: PostmortemFacts, n: PostmortemNarrative): string {
  const duration =
    f.durationMinutes !== null && f.firstAlertAt && f.resolvedAt
      ? `${formatDuration(f.durationMinutes)} (first alert ${utc(f.firstAlertAt)} to resolved ${utc(f.resolvedAt)})`
      : `${UNKNOWN} (incident not resolved yet)`;

  const timelineRows = f.timeline.map((t) => `| ${utc(t.at)} | ${t.kind} | ${cell(t.text)} | ${cell(t.author)} |`);
  const resolution =
    f.resolution && (f.resolution.cause || f.resolution.fix)
      ? [n.resolution.trim(), f.resolution.fix ? `Fix recorded at resolution: ${f.resolution.fix}` : ""]
          .filter(Boolean)
          .join("\n\n")
      : orUnknown(n.resolution);
  const rootCause = f.resolution?.cause
    ? [`Cause recorded at resolution: ${f.resolution.cause}`, n.rootCause.trim()].filter(Boolean).join("\n\n")
    : orUnknown(n.rootCause);
  const actions = n.actionItems.length
    ? n.actionItems.map((a) => `- [ ] ${cleanItem(a.action)} (Owner: TBD, Priority: ${a.priority})`).join("\n")
    : `- [ ] ${UNKNOWN} (Owner: TBD, Priority: TBD)`;

  return `# ${f.id} postmortem: ${f.title}

**Service:** ${f.service} · **Severity:** ${f.severity} · **Category:** ${f.category} · **Status:** ${f.status}

_Blameless postmortem. Facts come from the stored incident record; review every "${UNKNOWN}"._

## Summary

${orUnknown(n.summary)}

## Impact

- **Duration:** ${duration}
- **Blast radius:** ${orUnknown(f.blastRadius)}
- **Severity:** ${f.severity}

## Timeline (UTC)

| Time (UTC) | Kind | Event | By |
| --- | --- | --- | --- |
${timelineRows.join("\n")}

## Root cause

${rootCause}

## Trigger

${orUnknown(n.trigger)}

## Detection

${orUnknown(n.detection)}

## Resolution

${resolution}

## What went well

${bullets(n.wentWell)}

## What went poorly

${bullets(n.wentPoorly)}

## Action items

${actions}
`;
}

/** The model sees only stored facts, never chat history. */
export function factsForModel(f: PostmortemFacts): string {
  return JSON.stringify({
    id: f.id,
    title: f.title,
    service: f.service,
    severity: f.severity,
    category: f.category,
    status: f.status,
    durationMinutes: f.durationMinutes,
    blastRadius: f.blastRadius,
    timeline: f.timeline.map((t) => ({ at: t.at, kind: t.kind, text: t.text })),
    triage: f.triage,
    resolution: f.resolution
  });
}
