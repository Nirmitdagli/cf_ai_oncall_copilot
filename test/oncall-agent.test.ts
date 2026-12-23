import { env, runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";
import type { CreateIncidentInput, OncallAgent } from "../src/server";
import type { Incident, TriageStepUpdate } from "../src/shared";

// The mutators are private in TypeScript; tests reach them through this view.
type AgentInternals = Pick<
  OncallAgent,
  "state" | "messages" | "applyTriageStep" | "markTriageFailed" | "postChatMessage" | "getServiceMemory"
> & {
  createIncident(input: CreateIncidentInput): Incident;
  appendTimeline(id: string, kind: string, text: string, author: string): unknown;
  setIncidentStatus(
    id: string,
    status: string,
    opts: { author: string; cause?: string; fix?: string }
  ): unknown;
};

async function room(name: string) {
  return getAgentByName(env.OncallAgent, name);
}

describe("OncallAgent incident lifecycle", () => {
  it("create -> timeline -> resolve writes exactly one memory row", async () => {
    const stub = await room(`lifecycle-${crypto.randomUUID()}`);

    await runInDurableObject(stub, async (instance: OncallAgent) => {
      const agent = instance as unknown as AgentInternals;

      const incident = agent.createIncident({
        title: "Checkout 5xx spike",
        service: "  Payments-API ",
        alertText: "5xx rate 12% after deploy v2.31.0",
        author: "nims"
      });
      expect(incident.id).toMatch(/^INC-[A-Z2-9]{4}$/);
      expect(incident.service).toBe("payments-api");
      expect(incident.status).toBe("investigating");
      expect(incident.triageStatus).toBe("idle");

      agent.appendTimeline(incident.id, "action", "Rolled back to v2.30.0", "nims");
      agent.setIncidentStatus(incident.id, "resolved", {
        author: "nims",
        cause: "Redis eviction storm",
        fix: "Rollback and raised maxmemory"
      });
      // A retried resolve must not add a second timeline entry or memory row.
      agent.setIncidentStatus(incident.id, "resolved", { author: "nims" });

      const saved = agent.state.incidents[incident.id];
      expect(saved.status).toBe("resolved");
      expect(saved.timeline.map((t) => t.kind)).toEqual(["alert", "action", "status"]);

      // Memory is keyed by the normalized service name.
      const memory = await agent.getServiceMemory("PAYMENTS-api");
      expect(memory).toHaveLength(1);
      expect(memory[0]).toMatchObject({
        service: "payments-api",
        kind: "resolution",
        incident_id: incident.id,
        cause: "Redis eviction storm",
        fix: "Rollback and raised maxmemory"
      });
    });
  });
});

describe("OncallAgent RPC idempotency", () => {
  it("applyTriageStep twice leaves the same state as once", async () => {
    const stub = await room(`idem-${crypto.randomUUID()}`);

    await runInDurableObject(stub, async (instance: OncallAgent) => {
      const agent = instance as unknown as AgentInternals;
      const { id } = agent.createIncident({
        title: "Auth pods OOMKilled",
        service: "auth-service",
        alertText: "CrashLoopBackOff, OOMKilled",
        author: "nims"
      });

      const step: TriageStepUpdate = {
        runId: "run-1",
        classification: { severity: "SEV2", category: "capacity", blastRadius: "40% of logins fail" }
      };
      expect(await agent.applyTriageStep(id, step)).toEqual({ applied: true });
      const afterOnce = structuredClone(agent.state.incidents[id]);

      await agent.applyTriageStep(id, step); // retried Workflow step
      expect(agent.state.incidents[id]).toEqual(afterOnce);
      expect(afterOnce.severity).toBe("SEV2");
      expect(afterOnce.triageStatus).toBe("running");

      // The final step, retried: "Triage complete" is logged exactly once.
      const final: TriageStepUpdate = { runId: "run-1", nextSteps: ["Check memory limits"], done: true };
      await agent.applyTriageStep(id, final);
      const afterDone = structuredClone(agent.state.incidents[id]);
      await agent.applyTriageStep(id, final);
      expect(agent.state.incidents[id]).toEqual(afterDone);
      expect(afterDone.triageStatus).toBe("done");
      expect(afterDone.timeline.filter((t) => t.kind === "ai")).toHaveLength(1);
    });
  });

  it("ignores stale runs and unknown incidents", async () => {
    const stub = await room(`stale-${crypto.randomUUID()}`);

    await runInDurableObject(stub, async (instance: OncallAgent) => {
      const agent = instance as unknown as AgentInternals;
      const { id } = agent.createIncident({
        title: "Replica lag",
        service: "orders-db",
        alertText: "Replica lag 900s",
        author: "nims"
      });

      await agent.applyTriageStep(id, { runId: "run-2", nextSteps: ["Check replica"] });
      const before = structuredClone(agent.state.incidents[id]);

      expect(await agent.applyTriageStep(id, { runId: "run-1", nextSteps: ["old"] })).toEqual({
        applied: false,
        reason: "stale-run"
      });
      expect(await agent.markTriageFailed(id, "timeout", "run-1")).toEqual({
        applied: false,
        reason: "stale-run"
      });
      expect(agent.state.incidents[id]).toEqual(before);

      expect(await agent.applyTriageStep("INC-NONE", { nextSteps: ["x"] })).toEqual({
        applied: false,
        reason: "not-found"
      });
    });
  });

  it("postChatMessage is idempotent", async () => {
    const stub = await room(`chat-${crypto.randomUUID()}`);

    await runInDurableObject(stub, async (instance: OncallAgent) => {
      expect(await instance.postChatMessage("Triage complete for INC-TEST")).toEqual({ applied: true });
      expect(await instance.postChatMessage("Triage complete for INC-TEST")).toEqual({
        applied: false,
        reason: "duplicate"
      });
      expect(instance.messages).toHaveLength(1);
    });
  });
});
