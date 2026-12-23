import { env, runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";
import { checkAccess, type CreateIncidentInput, type OncallAgent } from "../src/server";
import { LIMITS, type Incident } from "../src/shared";

// Private members reached through a test-only view.
type AgentInternals = Pick<OncallAgent, "state" | "messages" | "postChatMessage" | "getIncidentSnapshot" | "lookupMemory"> & {
  createIncident(input: CreateIncidentInput): Incident;
  appendTimeline(id: string, kind: string, text: string, author: string): unknown;
  setIncidentStatus(id: string, status: string, opts: { author: string; cause?: string; fix?: string }): unknown;
  resolveTarget(id?: string, opts?: { restore: boolean }): Incident | { error: string };
};

const room = (name: string) => getAgentByName(env.OncallAgent, name);
const input = (n: number): CreateIncidentInput => ({
  title: `incident ${n}`,
  service: "payments-api",
  alertText: `alert ${n}`,
  author: "test"
});

describe("state size limits", () => {
  it("keeps only the newest resolved incidents in state and archives the rest to SQL", async () => {
    await runInDurableObject(await room(`archive-${crypto.randomUUID()}`), async (instance: OncallAgent) => {
      const agent = instance as unknown as AgentInternals;
      const total = LIMITS.resolvedInState + 2;
      const ids: string[] = [];
      for (let n = 0; n < total; n++) {
        const inc = agent.createIncident(input(n));
        ids.push(inc.id);
        agent.setIncidentStatus(inc.id, "resolved", { author: "test", cause: "c", fix: "f" });
      }
      const open = agent.createIncident(input(999));

      const live = Object.keys(agent.state.incidents);
      expect(live).toHaveLength(LIMITS.resolvedInState + 1);
      expect(live).toContain(open.id); // open incidents are never archived

      const archived = ids.filter((id) => !live.includes(id));
      expect(archived).toHaveLength(2);

      // Reads see archived incidents without moving them back.
      const snap = await agent.getIncidentSnapshot(archived[0]);
      expect(snap?.title).toBeDefined();
      expect(agent.resolveTarget(archived[0], { restore: false })).toMatchObject({ id: archived[0] });
      expect(agent.state.incidents[archived[0]]).toBeUndefined();

      // A write target restores it into state.
      expect(agent.resolveTarget(archived[0])).toMatchObject({ id: archived[0] });
      expect(agent.state.incidents[archived[0]]).toBeDefined();
    });
  });

  it("caps the timeline but always keeps the original alert", async () => {
    await runInDurableObject(await room(`timeline-${crypto.randomUUID()}`), async (instance: OncallAgent) => {
      const agent = instance as unknown as AgentInternals;
      const inc = agent.createIncident(input(1));
      for (let n = 0; n < LIMITS.timelineEntries + 20; n++) agent.appendTimeline(inc.id, "note", `note ${n}`, "test");
      const timeline = agent.state.incidents[inc.id].timeline;
      expect(timeline).toHaveLength(LIMITS.timelineEntries);
      expect(timeline[0]).toMatchObject({ kind: "alert", text: "alert 1" });
      expect(timeline.at(-1)?.text).toBe(`note ${LIMITS.timelineEntries + 19}`);
    });
  });

  it("records an identical engineer action once, and an identical service note once", async () => {
    await runInDurableObject(await room(`dedupe-${crypto.randomUUID()}`), async (instance: OncallAgent) => {
      const agent = instance as unknown as AgentInternals & {
        addServiceNote(service: string, text: string): { applied: boolean };
        getServiceMemory(service: string): Promise<unknown[]>;
      };
      const inc = agent.createIncident(input(1));
      expect(agent.appendTimeline(inc.id, "action", "rolled back to v2.30.0", "test")).toEqual({ applied: true });
      expect(agent.appendTimeline(inc.id, "action", "Rolled back to v2.30.0 ", "test")).toEqual({ applied: false, reason: "duplicate" });
      expect(agent.state.incidents[inc.id].timeline.filter((t) => t.kind === "action")).toHaveLength(1);
      expect(agent.addServiceNote("payments-api", "uses shared Redis").applied).toBe(true);
      expect(agent.addServiceNote("Payments-API", "uses shared Redis").applied).toBe(false);
      expect(await agent.getServiceMemory("payments-api")).toHaveLength(1);
    });
  });

  it("truncates very long alert text", async () => {
    await runInDurableObject(await room(`alert-${crypto.randomUUID()}`), async (instance: OncallAgent) => {
      const agent = instance as unknown as AgentInternals;
      const inc = agent.createIncident({ ...input(1), alertText: "x".repeat(LIMITS.alertChars + 500) });
      expect(inc.timeline[0].text.length).toBeLessThanOrEqual(LIMITS.alertChars + 20);
      expect(inc.timeline[0].text.endsWith("[truncated]")).toBe(true);
    });
  });
});

describe("idempotency and input validation", () => {
  it("postChatMessage with a run key posts once even if the text differs on retry", async () => {
    await runInDurableObject(await room(`post-${crypto.randomUUID()}`), async (instance: OncallAgent) => {
      const agent = instance as unknown as AgentInternals;
      expect(await agent.postChatMessage("summary v1", "run-1")).toEqual({ applied: true });
      expect(await agent.postChatMessage("summary v2", "run-1")).toEqual({ applied: false, reason: "duplicate" });
      expect(agent.messages.filter((m) => m.id === "wf-run-1")).toHaveLength(1);
    });
  });

  it("lookupMemory rejects malformed browser input", async () => {
    await runInDurableObject(await room(`lookup-${crypto.randomUUID()}`), async (instance: OncallAgent) => {
      const agent = instance as unknown as AgentInternals;
      const bad = [42, null] as unknown as string[];
      expect(await agent.lookupMemory(bad)).toEqual([]);
      expect(await agent.lookupMemory(Array.from({ length: 11 }, (_, i) => `note-${i}`))).toEqual([]);
    });
  });
});

describe("checkAccess", () => {
  const req = (q = "") => new Request(`https://example.com/agents/oncall-agent/demo${q}`);

  it("rejects bad room names and unknown agents", async () => {
    expect((await checkAccess(req(), "Bad Room!", "OncallAgent", env))?.status).toBe(400);
    expect((await checkAccess(req(), "x".repeat(64), "OncallAgent", env))?.status).toBe(400);
    expect((await checkAccess(req(), "demo", "SomethingElse", env))?.status).toBe(404);
    expect(await checkAccess(req(), "payments-team", "OncallAgent", env)).toBeUndefined();
  });

  it("requires ?key= only when ROOM_KEY is set", async () => {
    const locked = { ...env, ROOM_KEY: "s3cret" };
    expect((await checkAccess(req(), "demo", "OncallAgent", locked))?.status).toBe(401);
    expect((await checkAccess(req("?key=wrong"), "demo", "OncallAgent", locked))?.status).toBe(401);
    expect(await checkAccess(req("?key=s3cret"), "demo", "OncallAgent", locked)).toBeUndefined();
  });
});
