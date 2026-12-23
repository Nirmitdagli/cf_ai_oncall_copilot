import { stepCountIs, streamText, tool } from "ai";
import { createWorkersAI } from "workers-ai-provider";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { chatModel } from "../src/server";

// Regression test for the deployed-smoke-test bug: streamed Llama tool-call deltas
// arrived duplicated, so tool input was broken JSON and no tool ran. chatModel must
// call Workers AI without streaming and still give streamText a complete tool call.
describe("chatModel", () => {
  it("calls Workers AI without streaming and executes tool calls with intact input", async () => {
    const calls: Array<{ stream: unknown }> = [];
    let turn = 0;
    const fakeAI = {
      run: async (_model: string, inputs: { stream?: unknown }) => {
        calls.push({ stream: inputs.stream });
        turn += 1;
        if (turn === 1) {
          return {
            response: null,
            tool_calls: [
              {
                name: "openIncident",
                arguments: { alertText: "PagerDuty CRITICAL: payments-api p99 4.8s", service: "payments-api", title: "payments-api latency" }
              }
            ]
          };
        }
        return { response: "Opened the incident; triage is running." };
      }
    } as unknown as Ai;

    const received: unknown[] = [];
    const result = streamText({
      model: chatModel(createWorkersAI({ binding: fakeAI })),
      prompt: "PagerDuty CRITICAL: payments-api p99 4.8s",
      tools: {
        openIncident: tool({
          inputSchema: z.object({ alertText: z.string(), service: z.string(), title: z.string() }),
          execute: async (input) => {
            received.push(input);
            return { incidentId: "INC-TEST" };
          }
        })
      },
      stopWhen: stepCountIs(3)
    });

    expect(await result.text).toContain("triage is running");
    expect(received).toEqual([
      { alertText: "PagerDuty CRITICAL: payments-api p99 4.8s", service: "payments-api", title: "payments-api latency" }
    ]);
    expect(calls.length).toBe(2);
    expect(calls.every((c) => !c.stream)).toBe(true);
  });
});
