import { env, runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";
import {
  EMPTY_NARRATIVE,
  UNKNOWN,
  collectPostmortemFacts,
  formatDuration,
  renderPostmortem
} from "../src/postmortem";
import type { CreateIncidentInput, OncallAgent } from "../src/server";
import type { Incident } from "../src/shared";

const base: Incident = {
  id: "INC-7K2Q",
  title: "payments-api p99 latency spike",
  service: "payments-api",
  severity: "SEV2",
  category: "latency",
  status: "resolved",
  createdAt: "2026-12-23T14:02:00.000Z",
  triageStatus: "done",
  timeline: [
    { at: "2026-12-23T14:02:00.000Z", kind: "alert", text: "p99 4.8s, Redis CPU 97%", author: "engineer" },
    { at: "2026-12-23T14:20:00.000Z", kind: "action", text: "Rolled back to v2.30", author: "engineer" },
    { at: "2026-12-23T15:10:00.000Z", kind: "status", text: "Status changed to resolved (cause: Redis evictions)", author: "engineer" }
  ]
};

describe("postmortem rendering", () => {
  it("computes duration from first alert to resolved and keeps the ID in the title", () => {
    const facts = collectPostmortemFacts(base, [
      { id: 1, service: "payments-api", kind: "resolution", incident_id: "INC-7K2Q", cause: "Redis evictions", fix: "Rollback", text: "", created_at: "" }
    ]);
    expect(facts.durationMinutes).toBe(68);
    expect(formatDuration(68)).toBe("1 h 8 min");

    const md = renderPostmortem(facts, EMPTY_NARRATIVE);
    expect(md.startsWith("# INC-7K2Q postmortem: payments-api p99 latency spike")).toBe(true);
    for (const h of ["Summary", "Impact", "Timeline (UTC)", "Root cause", "Trigger", "Detection", "Resolution", "What went well", "What went poorly", "Action items"]) {
      expect(md).toContain(`## ${h}`);
    }
    expect(md).toContain("1 h 8 min (first alert 2026-12-23 14:02 UTC to resolved 2026-12-23 15:10 UTC)");
    expect(md).toContain("| 2026-12-23 14:20 UTC | action | Rolled back to v2.30 | engineer |");
    expect(md).toContain("Cause recorded at resolution: Redis evictions");
    expect(md).toContain("Owner: TBD");
    expect(md).toContain(UNKNOWN); // empty narrative falls back to the placeholder
  });

  it("marks duration unknown while the incident is open", () => {
    const open: Incident = { ...base, status: "investigating", timeline: base.timeline.slice(0, 2) };
    const md = renderPostmortem(collectPostmortemFacts(open, []), EMPTY_NARRATIVE);
    expect(md).toContain(`**Duration:** ${UNKNOWN} (incident not resolved yet)`);
  });
});

describe("draftPostmortem on the agent", () => {
  type PmAgent = Pick<OncallAgent, "state" | "draftPostmortem"> & {
    env: { AI: unknown };
    createIncident(input: CreateIncidentInput): Incident;
  };

  it("merges the model's narrative with code-rendered facts", async () => {
    const stub = await getAgentByName(env.OncallAgent, `pm-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: OncallAgent) => {
      const agent = instance as unknown as PmAgent;
      // Fake Workers AI: returns a valid narrative in JSON mode.
      agent.env.AI = {
        run: async () => ({
          response: {
            summary: "auth-service TLS cert expired and logins failed.",
            rootCause: "Certificate renewal was not automated.",
            trigger: "",
            detection: "Prometheus TLS handshake alert.",
            resolution: "",
            wentWell: ["Alert fired quickly", ",Rollback was fast"],
            wentPoorly: [],
            actionItems: [{ action: "Automate cert renewal", priority: "P1" }]
          }
        })
      };
      const { id } = agent.createIncident({ title: "Cert expiry", service: "auth-service", alertText: "x509 expired", author: "engineer" });
      const md = (await agent.draftPostmortem(id)) ?? "";
      expect(md).toContain(`# ${id} postmortem: Cert expiry`);
      expect(md).toContain("auth-service TLS cert expired and logins failed.");
      expect(md).toContain("- [ ] Automate cert renewal (Owner: TBD, Priority: P1)");
      expect(md).toContain("- Rollback was fast"); // stray leading comma from the model is stripped
      expect(md).toContain(`## Trigger\n\n${UNKNOWN}`); // empty section -> placeholder
      expect(agent.state.incidents[id].postmortem).toBe(md);
      expect(agent.state.incidents[id].timeline.at(-1)?.text).toBe("Postmortem drafted (draft, incident not resolved)");
    });
  });

  it("falls back to the facts-only template when the model fails", async () => {
    const stub = await getAgentByName(env.OncallAgent, `pm-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: OncallAgent) => {
      const agent = instance as unknown as PmAgent;
      agent.env.AI = { run: async () => ({ response: "not json" }) };
      const { id } = agent.createIncident({ title: "Replica lag", service: "orders-db", alertText: "lag 900s", author: "engineer" });
      const md = (await agent.draftPostmortem(id)) ?? "";
      expect(md).toContain(`# ${id} postmortem: Replica lag`);
      expect(md).toContain(`## Summary\n\n${UNKNOWN}`);
    });
  });
});
