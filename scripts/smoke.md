# Smoke test checklist

**Deployed URL:** https://cf-ai-oncall-copilot.daglinirmit.workers.dev (Cloudflare Workers Builds from `main`; every push redeploys)

Status key: ✅ verified · ⏳ pending (needs a logged-in Cloudflare account) · ❌ failed

## Run log (Dec 23 2026, build sandbox without Cloudflare credentials)

| # | Command | Result | Cause / fix |
| --- | --- | --- | --- |
| 1 | `npm run dev` | ❌ `Failed to start the remote proxy session ... it's necessary to set a CLOUDFLARE_API_TOKEN` | Workers AI is remote-only, so dev needs `npx wrangler login`. Not a code bug. Verified separately with the AI binding removed: page loads (200), agent WebSocket and RPC respond. |
| 2 | `npm test` | ✅ 8/8 passed (first run also passed but printed "Binding AI needs to be run remotely" from the postmortem test) | Test now injects a fake Workers AI binding: one test covers the model path, one the fallback. Re-run clean. |
| 3 | `npx tsc --noEmit` | ✅ no errors (app and test tsconfig) | |
| 4 | `npm run deploy` | ❌ `In a non-interactive environment, it's necessary to set a CLOUDFLARE_API_TOKEN` | Deploying needs the account owner's login. Run on a machine with `npx wrangler login`. Build step before deploy succeeded. |

### Re-run after the review fixes (Prompt 8)

| # | Command | Result | Cause / fix |
| --- | --- | --- | --- |
| 5 | `npx tsc --noEmit` (app and test) | ❌ then ✅ | `crypto.subtle.timingSafeEqual` is missing from the DOM `SubtleCrypto` type the client tsconfig pulls in. Replaced with a constant-time compare of the two SHA-256 digests. |
| 6 | `npm test` | ✅ 15/15 | 7 new tests in `test/hardening.test.ts`. |
| 7 | `npm run build` | ✅ | Chunk-size warning only (client bundle over 500 kB). |
| 8 | `npm run deploy` | ❌ `it's necessary to set a CLOUDFLARE_API_TOKEN` | Same as #4: needs the account owner's `wrangler login`. |

## Verified locally

- ✅ Type check and production build pass.
- ✅ Unit tests: incident lifecycle, resolution memory row, idempotent `applyTriageStep`, stale-run rejection, idempotent `postChatMessage`, postmortem rendering (duration, UTC timeline, placeholders, ID in title), `draftPostmortem` with model and fallback.
- ✅ UI renders at 1280px and 390px (headless Chrome, demo data), no console errors.
- ✅ Browsers cannot write agent state (`validateStateChange`).

## Deployed run (Dec 23 2026, live URL, Chrome, two tabs on the same room)

| # | Check | Result |
| --- | --- | --- |
| 1 | Sample alert opens an incident | ❌ first try: tool parts stuck in `input-streaming`; persisted input showed duplicated streamed arguments (`"PagerPagerDDutyuty..."`). Fixed by calling Llama without streaming + `simulateStreamingMiddleware` (REVIEW #12). ✅ after the fix. |
| 2 | Model stays in its lane after opening | ❌ it logged an invented action and set `mitigated` on its own. Fixed: tools off for the rest of the turn after `openIncident`, every status change needs approval (REVIEW #13). ✅ after the fix: one `openIncident` call, then the ID. |
| 3 | Triage fills in live (classification, causes with confidence, 5 next steps) and posts a summary | ✅ `INC-5XTR · SEV2 · latency. Top cause: ... First step: ...` |
| 4 | Second tab on the same room updates live | ✅ incident, triage, status and postmortem appeared without reload |
| 5 | "rolled back payments-api to v2.30.0" logs an action | ✅ (an identical re-log is now ignored, REVIEW #15) |
| 6 | Resolve needs approval, then saves cause and fix | ✅ card showed cause and fix; status `resolved` after Approve; a model-suggested `mitigated` waited as a card and was denied |
| 7 | "draft the postmortem" | ✅ labeled **Final**; real duration and UTC timeline; "Cause/Fix recorded at resolution" from the record; stray commas in model bullets fixed (REVIEW #14) |
| 8 | Memory recall: second payments-api alert in the same room | ✅ hypotheses showed **From history: note-2, INC-NF9F**; summary ended `Based on note-2, INC-NF9F.` |
| 9 | Export .md / Copy | ⏳ not clicked on the live site (it would download a file to the owner's machine); covered by unit tests and the earlier local UI check |
| 10 | Workflow step logs | ✅ Workers Observability shows the requests; Workflow steps ran (triage results arrived step by step) |

## Deployed checks ⏳

Run after `npx wrangler login && npm run deploy`, with `npx wrangler tail cf-ai-oncall-copilot --format pretty` open in a second terminal.

1. ⏳ Open `<URL>/?room=smoke` and click the **payments-api latency + Redis** sample.
   - Expect: `openIncident` ✓ in chat within seconds; incident appears on the left.
2. ⏳ Triage fills in step by step: Classification, then Likely causes, then Next steps (skeletons in between).
   - Expect in `wrangler tail`: Workflow steps `load-memory`, `classify`, `hypotheses`, `next-steps`, `post-summary`.
   - Expect: 3-line summary message in chat (`INC-XXXX · SEV2 · latency ...`).
3. ⏳ Send "rolled back to v2.30". Expect: an `action` entry on the timeline.
4. ⏳ Send "resolved, cause was Redis eviction storm, fix was rollback and maxmemory bump".
   - Expect: Approve / Deny card first. Click **Approve**.
   - Expect: status chip `resolved`, a `status` timeline entry.
5. ⏳ Send "draft the postmortem". Expect: Postmortem section labeled **Final**.
6. ⏳ Click **Export .md**. Expect: `INC-XXXX-postmortem.md` downloads; first line is `# INC-XXXX postmortem: ...`.
7. ⏳ Click **Copy**. Expect: button shows "Copied".
8. ⏳ Second tab on the same `?room=smoke`: every change above appears live without reload.
9. ⏳ Paste a second payments-api alert. Expect: a hypothesis with a **From history** badge listing the first incident; clicking it selects that incident.
10. ⏳ Open `<URL>/?room=Bad Room`. Expect: "Invalid room name" page, no connection.
11. ⏳ After `npx wrangler secret put ROOM_KEY`: `<URL>/?room=smoke` stays on "Reconnecting" (401 in `wrangler tail`); `<URL>/?room=smoke&key=<value>` connects, and `key` disappears from the address bar.
