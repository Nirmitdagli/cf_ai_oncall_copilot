import { getAgentByName } from "agents";
import { AgentWorkflow } from "agents/workflows";
import type { AgentWorkflowEvent, AgentWorkflowStep } from "agents/workflows";
import { z } from "zod";
import { askJson } from "./llm";
import { CLASSIFY_PROMPT, HYPOTHESES_PROMPT, NEXT_STEPS_PROMPT } from "./prompts";
import type { OncallAgent } from "./server";
import {
  CATEGORIES,
  LIMITS,
  memoryRefOf,
  type Classification,
  type Hypothesis,
  type ServiceMemoryRow
} from "./shared";

export interface TriageParams {
  room: string;
  incidentId: string;
}

// Step names are fixed strings (deterministic replay). Every step that writes to the
// Agent goes through an idempotent RPC, and all I/O happens inside step.do.
// Step outputs stay small (5 memory rows, alert capped at LIMITS.alertChars).
// Every step: 3 retries with exponential backoff from 5s, 2 minute timeout.
const STEP_CONFIG = {
  retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
  timeout: "2 minutes"
} as const;

// ── Output schemas: Workers AI JSON mode + zod validation ───────────────

const ClassificationSchema = z.object({
  severity: z.enum(["SEV1", "SEV2", "SEV3", "SEV4"]),
  category: z.enum(CATEGORIES),
  blastRadius: z.string().min(1).max(300)
});

const HypothesesSchema = z.object({
  hypotheses: z
    .array(
      z.object({
        cause: z.string().min(1).max(200),
        evidence: z.array(z.string().min(1).max(300)).min(1).max(3),
        confidence: z.enum(["low", "med", "high"]),
        memoryRefs: z.array(z.string()).max(5)
      })
    )
    .min(1)
    .max(3)
});

const NextStepsSchema = z.object({
  nextSteps: z.array(z.string().min(1).max(200)).length(5)
});

export class TriageWorkflow extends AgentWorkflow<OncallAgent, TriageParams> {
  async run(event: AgentWorkflowEvent<TriageParams>, step: AgentWorkflowStep) {
    const { room, incidentId } = event.payload;
    const runId = this.workflowId;
    const agent = () => getAgentByName(this.env.OncallAgent, room);

    try {
      // 1. Load the incident and this service's long-term memory.
      const loaded = await step.do("load-memory", STEP_CONFIG, async () => {
        const stub = await agent();
        const incident = await stub.getIncidentSnapshot(incidentId);
        if (!incident) throw new Error(`Incident ${incidentId} not found`);
        const alert = (incident.timeline.find((t) => t.kind === "alert")?.text ?? incident.title).slice(0, LIMITS.alertChars);
        const memory: ServiceMemoryRow[] = await stub.getServiceMemory(incident.service);
        return { service: incident.service, title: incident.title, alert, memory };
      });

      // 2. Classify severity, category and blast radius.
      const classification = await step.do("classify", STEP_CONFIG, async () => {
        const result: Classification = await askJson(
          this.env.AI,
          CLASSIFY_PROMPT,
          `Service: ${loaded.service}\n<alert>\n${loaded.alert}\n</alert>`,
          ClassificationSchema
        );
        const stub = await agent();
        await stub.applyTriageStep(incidentId, { runId, classification: result });
        return result;
      });

      // 3. Top 3 hypotheses, citing the memory entries they relied on.
      const validRefs = new Set(loaded.memory.map(memoryRefOf));
      const hypotheses = await step.do("hypotheses", STEP_CONFIG, async () => {
        const memoryBlock = loaded.memory.length
          ? loaded.memory.map((m) => `ref=${memoryRefOf(m)} (${m.kind}, ${m.created_at.slice(0, 10)}): ${m.text}`).join("\n")
          : "No past incidents or notes for this service.";
        const out = await askJson(
          this.env.AI,
          HYPOTHESES_PROMPT,
          `Service: ${loaded.service}\nCategory: ${classification.category}\n<alert>\n${loaded.alert}\n</alert>\n<memory>\n${memoryBlock}\n</memory>`,
          HypothesesSchema
        );
        // Drop any ref the model made up: only refs we actually loaded count.
        const result: Hypothesis[] = out.hypotheses.map((h) => ({
          ...h,
          memoryRefs: h.memoryRefs.filter((r) => validRefs.has(r))
        }));
        const memoryUsed = [...new Set(result.flatMap((h) => h.memoryRefs))];
        const stub = await agent();
        await stub.applyTriageStep(incidentId, { runId, hypotheses: result, memoryUsed });
        return result;
      });

      // 4. Exactly 5 next steps: verify, mitigate, diagnose. Marks triage done.
      const nextSteps = await step.do("next-steps", STEP_CONFIG, async () => {
        const out = await askJson(
          this.env.AI,
          NEXT_STEPS_PROMPT,
          `Service: ${loaded.service}\nSeverity: ${classification.severity}\nCategory: ${classification.category}\n` +
            `Hypotheses:\n${hypotheses.map((h, i) => `${i + 1}. ${h.cause} (${h.confidence})`).join("\n")}\n` +
            `<alert>\n${loaded.alert}\n</alert>`,
          NextStepsSchema
        );
        const stub = await agent();
        await stub.applyTriageStep(incidentId, { runId, nextSteps: out.nextSteps, done: true });
        return out.nextSteps;
      });

      // 5. Post the summary in its own step, built only from earlier step outputs,
      // and keyed by the run ID: a retry can never post a second, different summary.
      await step.do("post-summary", STEP_CONFIG, async () => {
        const top = hypotheses[0];
        const refs = [...new Set(hypotheses.flatMap((h) => h.memoryRefs))];
        const summary = [
          `${incidentId} · ${classification.severity} · ${classification.category}.`,
          `Top cause: ${top.cause} (${top.confidence}). First step: ${nextSteps[0]}`,
          refs.length ? `Based on ${refs.join(", ")}.` : ""
        ]
          .filter(Boolean)
          .join("\n");
        const stub = await agent();
        await stub.postChatMessage(summary, runId);
        return summary;
      });
    } catch (err) {
      // Retries are exhausted: record a short reason on the incident and stop.
      const reason = (err instanceof Error ? err.message : String(err)).slice(0, 200);
      await step.do("mark-failed", async () => {
        const stub = await agent();
        await stub.markTriageFailed(incidentId, reason, runId);
      });
      return { failed: true, reason };
    }
    return { failed: false };
  }
}
