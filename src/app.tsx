import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAgent } from "agents/react";
import { useAgentChat } from "@cloudflare/ai-chat/react";
import { getToolName, isToolUIPart } from "ai";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { OncallAgent } from "./server";
import type {
  AgentState,
  Confidence,
  Incident,
  IncidentStatus,
  ServiceMemoryRow,
  Severity
} from "./shared";
import { isValidRoom } from "./shared";

// ── URL state: room, filters and selection live in the query string ─────

const SEVERITIES: Severity[] = ["SEV1", "SEV2", "SEV3", "SEV4"];
type View = "open" | "resolved" | "all";

interface UrlState {
  room: string;
  sev: Severity[];
  view: View;
  inc: string | null;
}

function readUrl(): UrlState {
  const q = new URLSearchParams(window.location.search);
  const sev = (q.get("sev") ?? "")
    .split(",")
    .filter((s): s is Severity => SEVERITIES.includes(s as Severity));
  const view = q.get("view");
  return {
    room: q.get("room")?.trim().toLowerCase() || "default",
    sev: sev.length ? sev : SEVERITIES,
    view: view === "resolved" || view === "all" ? view : "open",
    inc: q.get("inc")
  };
}

// Optional shared room key (server ROOM_KEY). Read once from ?key=, kept in this
// tab's sessionStorage, and dropped from the address bar so it is not shared by copy-paste.
const KEY_STORAGE = "oncall-room-key";
const roomKey: string | undefined = (() => {
  const fromUrl = new URLSearchParams(window.location.search).get("key") ?? undefined;
  try {
    if (fromUrl) window.sessionStorage.setItem(KEY_STORAGE, fromUrl);
    return fromUrl ?? window.sessionStorage.getItem(KEY_STORAGE) ?? undefined;
  } catch {
    return fromUrl; // storage can be unavailable (private mode, sandboxed frames)
  }
})();

function useUrlState() {
  const [state, setState] = useState<UrlState>(readUrl);
  const update = useCallback((patch: Partial<UrlState>) => {
    setState((prev) => {
      const next = { ...prev, ...patch };
      const q = new URLSearchParams();
      q.set("room", next.room);
      if (next.sev.length !== SEVERITIES.length) q.set("sev", next.sev.join(","));
      if (next.view !== "open") q.set("view", next.view);
      if (next.inc) q.set("inc", next.inc);
      window.history.replaceState(null, "", `?${q.toString()}`);
      return next;
    });
  }, []);
  // Rewrite the URL once on load: normalizes the room and removes ?key=.
  useEffect(() => {
    update({});
  }, [update]);
  return [state, update] as const;
}

// ── Small presentational pieces ─────────────────────────────────────────

const sevStyle: Record<Severity, string> = {
  SEV1: "bg-red-600 text-white",
  SEV2: "bg-orange-500 text-white",
  SEV3: "bg-yellow-300 text-yellow-950",
  SEV4: "bg-zinc-300 text-zinc-800"
};

const statusStyle: Record<IncidentStatus, string> = {
  investigating: "bg-red-50 text-red-700 ring-red-200",
  mitigated: "bg-amber-50 text-amber-800 ring-amber-200",
  resolved: "bg-emerald-50 text-emerald-700 ring-emerald-200"
};

const confidenceStyle: Record<Confidence, string> = {
  high: "bg-emerald-100 text-emerald-800",
  med: "bg-amber-100 text-amber-800",
  low: "bg-zinc-100 text-zinc-700"
};

function SevBadge({ sev }: { sev: Severity }) {
  return <span className={`rounded px-1.5 py-0.5 text-[11px] font-bold ${sevStyle[sev]}`}>{sev}</span>;
}

function StatusChip({ status }: { status: IncidentStatus }) {
  return (
    <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ${statusStyle[status]}`}>{status}</span>
  );
}

function Skeleton({ lines = 2, label }: { lines?: number; label: string }) {
  return (
    <div role="status" aria-label={label} className="space-y-2">
      {Array.from({ length: lines }, (_, i) => (
        <div key={i} className="h-3 animate-pulse rounded bg-zinc-200" style={{ width: `${90 - i * 15}%` }} />
      ))}
    </div>
  );
}

const fmtTime = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

// ── Incident list + filters ─────────────────────────────────────────────

function Filters({
  sev,
  view,
  onChange
}: {
  sev: Severity[];
  view: View;
  onChange: (patch: Partial<UrlState>) => void;
}) {
  return (
    <div className="space-y-2">
      <fieldset className="flex flex-wrap items-center gap-3">
        <legend className="sr-only">Severity</legend>
        {SEVERITIES.map((s) => (
          <label key={s} className="flex items-center gap-1 text-xs">
            <input
              type="checkbox"
              checked={sev.includes(s)}
              onChange={(e) =>
                onChange({ sev: e.target.checked ? [...sev, s].sort() as Severity[] : sev.filter((x) => x !== s) })
              }
            />
            {s}
          </label>
        ))}
      </fieldset>
      <div role="radiogroup" aria-label="Show incidents" className="inline-flex rounded-md ring-1 ring-zinc-300">
        {(["open", "resolved", "all"] as View[]).map((v) => (
          <button
            key={v}
            type="button"
            role="radio"
            aria-checked={view === v}
            onClick={() => onChange({ view: v })}
            className={`px-3 py-1 text-xs capitalize first:rounded-l-md last:rounded-r-md ${
              view === v ? "bg-zinc-900 text-white" : "bg-white hover:bg-zinc-50"
            }`}
          >
            {v}
          </button>
        ))}
      </div>
    </div>
  );
}

function IncidentList({
  incidents,
  selected,
  onSelect
}: {
  incidents: Incident[];
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  if (!incidents.length) {
    return <p className="text-sm text-zinc-500">No incidents match. Paste an alert in the chat to open one.</p>;
  }
  return (
    <ul className="space-y-1" aria-label="Incidents">
      {incidents.map((i) => (
        <li key={i.id}>
          <button
            type="button"
            onClick={() => onSelect(i.id)}
            aria-current={i.id === selected ? "true" : undefined}
            className={`flex w-full flex-wrap items-center gap-2 rounded-md px-2 py-2 text-left text-sm ${
              i.id === selected ? "bg-white shadow ring-1 ring-zinc-300" : "hover:bg-white"
            }`}
          >
            <SevBadge sev={i.severity} />
            <span className="font-mono text-xs">{i.id}</span>
            <span className="min-w-0 flex-1 truncate">{i.title}</span>
            <StatusChip status={i.status} />
          </button>
        </li>
      ))}
    </ul>
  );
}

// ── Incident detail ─────────────────────────────────────────────────────

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section aria-label={title} className="space-y-2">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-zinc-500">{title}</h3>
      {children}
    </section>
  );
}

function IncidentDetail({
  incident,
  knownIds,
  onSelect,
  onShowMemory
}: {
  incident: Incident;
  knownIds: Set<string>;
  onSelect: (id: string) => void;
  onShowMemory: (ref: string) => void;
}) {
  const t = incident.triage;
  const running = incident.triageStatus === "running";
  const openRef = (ref: string) => (knownIds.has(ref) ? onSelect(ref) : onShowMemory(ref));

  return (
    <article aria-label={`Incident ${incident.id}`} className="space-y-5 rounded-lg bg-white p-4 shadow-sm ring-1 ring-zinc-200">
      <header className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <SevBadge sev={incident.severity} />
          <span className="font-mono text-xs">{incident.id}</span>
          <StatusChip status={incident.status} />
        </div>
        <h2 className="text-base font-semibold">{incident.title}</h2>
        <p className="text-xs text-zinc-500">
          {incident.service} · {incident.category} · opened {fmtTime(incident.createdAt)}
        </p>
      </header>

      <div aria-live="polite" className="space-y-5">
        <div className="flex items-center gap-2 text-xs">
          <span className="font-semibold uppercase tracking-wide text-zinc-500">Triage</span>
          {incident.triageStatus === "idle" && <span className="text-zinc-500">not started</span>}
          {running && <span className="text-blue-700">running…</span>}
          {incident.triageStatus === "done" && <span className="text-emerald-700">done</span>}
          {incident.triageStatus === "failed" && (
            <span className="text-red-700">failed: {incident.triageError}</span>
          )}
        </div>

        <Section title="Classification">
          {t?.classification.blastRadius ? (
            <p className="text-sm">
              <SevBadge sev={t.classification.severity} /> <span className="font-medium">{t.classification.category}</span>
              {" · "}
              {t.classification.blastRadius}
            </p>
          ) : running ? (
            <Skeleton label="Classifying" lines={1} />
          ) : (
            <p className="text-sm text-zinc-500">No data.</p>
          )}
        </Section>

        <Section title="Likely causes">
          {t?.hypotheses.length ? (
            <ol className="space-y-3">
              {t.hypotheses.map((h, idx) => (
                <li key={idx} className="space-y-1 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">
                      {idx + 1}. {h.cause}
                    </span>
                    <span className={`rounded px-1.5 py-0.5 text-[11px] ${confidenceStyle[h.confidence]}`}>
                      {h.confidence} confidence
                    </span>
                  </div>
                  <ul className="ml-5 list-disc text-xs text-zinc-600">
                    {h.evidence.map((e, j) => (
                      <li key={j}>{e}</li>
                    ))}
                  </ul>
                  {h.memoryRefs.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1 text-[11px]">
                      <span className="rounded bg-indigo-100 px-1.5 py-0.5 text-indigo-800">From history</span>
                      {h.memoryRefs.map((ref) => (
                        <button
                          key={ref}
                          type="button"
                          onClick={() => openRef(ref)}
                          className="rounded px-1 font-mono text-indigo-700 underline hover:bg-indigo-50"
                          aria-label={`Show ${ref}`}
                        >
                          {ref}
                        </button>
                      ))}
                    </div>
                  )}
                </li>
              ))}
            </ol>
          ) : running ? (
            <Skeleton label="Ranking likely causes" lines={3} />
          ) : (
            <p className="text-sm text-zinc-500">No data.</p>
          )}
        </Section>

        <Section title="Next steps">
          {t?.nextSteps.length ? (
            <ol className="ml-5 list-decimal space-y-1 text-sm">
              {t.nextSteps.map((s, idx) => (
                <li key={idx}>{s}</li>
              ))}
            </ol>
          ) : running ? (
            <Skeleton label="Writing next steps" lines={3} />
          ) : (
            <p className="text-sm text-zinc-500">No data.</p>
          )}
        </Section>
      </div>

      <Section title="Timeline">
        <ol className="space-y-1 text-sm">
          {incident.timeline.map((e, idx) => (
            <li key={idx} className="flex gap-2">
              <time dateTime={e.at} className="shrink-0 font-mono text-xs text-zinc-500">
                {fmtTime(e.at)}
              </time>
              <span className="shrink-0 text-[11px] uppercase text-zinc-500">{e.kind}</span>
              <span className="min-w-0 break-words">
                {e.text} <span className="text-xs text-zinc-400">· {e.author}</span>
              </span>
            </li>
          ))}
        </ol>
      </Section>

      {incident.postmortem && (
        <PostmortemSection
          incidentId={incident.id}
          markdown={incident.postmortem}
          final={incident.status === "resolved"}
        />
      )}
    </article>
  );
}

/** Download text as a file: Blob + object URL, revoked right after the click. */
function downloadMarkdown(filename: string, markdown: string) {
  const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function PostmortemSection({ incidentId, markdown, final }: { incidentId: string; markdown: string; final: boolean }) {
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(markdown);
      setCopied("copied");
    } catch {
      setCopied("failed");
    }
    setTimeout(() => setCopied("idle"), 2000);
  };
  return (
    <section aria-label="Postmortem" className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-zinc-500">Postmortem</h3>
        <span
          className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
            final ? "bg-emerald-100 text-emerald-800" : "bg-amber-100 text-amber-800"
          }`}
        >
          {final ? "Final" : "Draft"}
        </span>
        <div className="ml-auto flex gap-2">
          <button
            type="button"
            onClick={() => downloadMarkdown(`${incidentId}-postmortem.md`, markdown)}
            className="rounded-md bg-zinc-900 px-2 py-1 text-xs text-white"
          >
            Export .md
          </button>
          <button type="button" onClick={copy} className="rounded-md px-2 py-1 text-xs ring-1 ring-zinc-300 hover:bg-zinc-50">
            {copied === "copied" ? "Copied" : copied === "failed" ? "Copy failed" : "Copy"}
          </button>
        </div>
        <span className="sr-only" aria-live="polite">
          {copied === "copied" ? "Postmortem copied to clipboard" : ""}
        </span>
      </div>
      <div className="prose prose-sm max-w-none overflow-x-auto">
        <Markdown remarkPlugins={[remarkGfm]}>{markdown}</Markdown>
      </div>
    </section>
  );
}

function MemoryDialog({ rows, refId, onClose }: { rows: ServiceMemoryRow[] | null; refId: string; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    closeRef.current?.focus();
  }, []);
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Memory ${refId}`}
      className="fixed inset-0 z-10 flex items-center justify-center bg-black/30 p-4"
      onKeyDown={(e) => e.key === "Escape" && onClose()}
    >
      <div className="w-full max-w-md space-y-3 rounded-lg bg-white p-4 shadow-lg">
        <h2 className="font-mono text-sm font-semibold">{refId}</h2>
        {rows === null ? (
          <Skeleton label="Loading memory" />
        ) : rows.length ? (
          rows.map((r) => (
            <p key={r.id} className="text-sm">
              <span className="text-xs text-zinc-500">
                {r.service} · {r.kind} · {r.created_at.slice(0, 10)}
              </span>
              <br />
              {r.text}
            </p>
          ))
        ) : (
          <p className="text-sm text-zinc-500">No stored memory for this reference.</p>
        )}
        <button ref={closeRef} type="button" onClick={onClose} className="rounded-md bg-zinc-900 px-3 py-1 text-sm text-white">
          Close
        </button>
      </div>
    </div>
  );
}

// ── Chat ────────────────────────────────────────────────────────────────

const SAMPLE_ALERTS = [
  {
    label: "payments-api latency + Redis",
    text: "PagerDuty CRITICAL: payments-api p99 latency 4.8s (SLO 800ms) for 10 minutes, 5xx rate 3%. Redis primary CPU 97%, evicted_keys rising, connected_clients 9800."
  },
  {
    label: "checkout 5xx after deploy",
    text: "Datadog monitor: checkout-service 5xx rate 14% (threshold 1%) starting 14:02 UTC, 4 minutes after deploy v2.31.0 finished. Errors: NullPointerException in CartPricingClient."
  },
  {
    label: "auth-service cert expiry",
    text: "Prometheus alert: auth-service TLS handshake failures 62% of requests. x509: certificate has expired or is not yet valid. Cert CN=auth.internal expired 2026-12-23 06:00 UTC."
  }
];

type ApprovalInput = { incidentId?: string; status?: string; cause?: string; fix?: string; service?: string; note?: string };

export default function App() {
  const [url, setUrl] = useUrlState();
  if (!isValidRoom(url.room)) {
    return (
      <main className="mx-auto max-w-md p-8 text-sm text-zinc-700">
        <h1 className="mb-2 text-lg font-semibold text-zinc-900">Invalid room name</h1>
        <p>
          <span className="font-mono">{url.room}</span> is not a valid room. Use 1 to 63 lowercase letters, digits or
          dashes, for example <span className="font-mono">?room=payments-team</span>.
        </p>
      </main>
    );
  }
  return <OncallRoom url={url} setUrl={setUrl} />;
}

function OncallRoom({ url, setUrl }: { url: UrlState; setUrl: (patch: Partial<UrlState>) => void }) {
  const [connected, setConnected] = useState(false);
  const [input, setInput] = useState("");
  const [memoryRef, setMemoryRef] = useState<string | null>(null);
  const [memoryRows, setMemoryRows] = useState<ServiceMemoryRow[] | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  const agent = useAgent<OncallAgent, AgentState>({
    agent: "OncallAgent",
    name: url.room,
    query: roomKey ? { key: roomKey } : undefined,
    onOpen: () => setConnected(true),
    onClose: () => setConnected(false)
  });

  const { messages, sendMessage, addToolApprovalResponse, status, stop } = useAgentChat({ agent });
  const busy = status === "streaming" || status === "submitted";

  const allIncidents = useMemo(
    () =>
      Object.values(agent.state?.incidents ?? {}).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [agent.state]
  );
  const knownIds = useMemo(() => new Set(allIncidents.map((i) => i.id)), [allIncidents]);
  const visible = allIncidents.filter(
    (i) =>
      url.sev.includes(i.severity) &&
      (url.view === "all" || (url.view === "resolved" ? i.status === "resolved" : i.status !== "resolved"))
  );

  // Default selection: the newest incident; follow a newly opened one.
  const selected =
    (url.inc && agent.state?.incidents[url.inc]) || allIncidents.find((i) => i.status !== "resolved") || allIncidents[0];
  const newestId = allIncidents[0]?.id;
  const lastNewest = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (newestId && lastNewest.current && newestId !== lastNewest.current) setUrl({ inc: newestId });
    lastNewest.current = newestId;
  }, [newestId, setUrl]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const showMemory = async (ref: string) => {
    setMemoryRef(ref);
    setMemoryRows(null);
    setMemoryRows(await agent.stub.lookupMemory([ref]));
  };

  const send = (text: string) => {
    const t = text.trim();
    if (!t || busy) return;
    sendMessage({ role: "user", parts: [{ type: "text", text: t }] });
    setInput("");
  };

  return (
    <div className="flex min-h-full flex-col bg-zinc-50 text-zinc-900 lg:grid lg:h-full lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      {/* Left: incidents */}
      <aside aria-label="Incidents panel" className="space-y-4 p-4 lg:overflow-y-auto lg:border-r lg:border-zinc-200">
        <header className="flex items-center justify-between">
          <div>
            <h1 className="text-lg font-semibold">On-call Copilot</h1>
            <p className="text-xs text-zinc-500">
              room <span className="font-mono">{url.room}</span>
            </p>
          </div>
          <span role="status" className={`text-xs ${connected ? "text-emerald-700" : "text-amber-700"}`}>
            ● {connected ? "Connected" : "Reconnecting…"}
          </span>
        </header>
        <Filters sev={url.sev} view={url.view} onChange={setUrl} />
        <IncidentList incidents={visible} selected={selected?.id ?? null} onSelect={(id) => setUrl({ inc: id })} />
        {selected && (
          <IncidentDetail
            incident={selected}
            knownIds={knownIds}
            onSelect={(id) => setUrl({ inc: id })}
            onShowMemory={showMemory}
          />
        )}
      </aside>

      {/* Right: chat */}
      <main aria-label="Chat" className="flex min-h-[70vh] flex-col bg-white lg:h-full lg:min-h-0">
        <div aria-live="polite" className="flex-1 space-y-3 overflow-y-auto p-4">
          {messages.length === 0 && (
            <div className="space-y-2 text-sm text-zinc-600">
              <p>Paste an alert, or try a sample:</p>
              {SAMPLE_ALERTS.map((a) => (
                <button
                  key={a.label}
                  type="button"
                  onClick={() => send(a.text)}
                  className="block w-full rounded-md border border-zinc-200 px-3 py-2 text-left hover:bg-zinc-50"
                >
                  <span className="font-medium">{a.label}</span>
                  <span className="block text-xs text-zinc-500">{a.text}</span>
                </button>
              ))}
            </div>
          )}

          {messages.map((m) => (
            <div key={m.id} className={m.role === "user" ? "flex justify-end" : ""}>
              <div
                className={`max-w-[90%] space-y-1 rounded-lg px-3 py-2 text-sm ${
                  m.role === "user" ? "bg-zinc-900 text-white" : "bg-zinc-100"
                }`}
              >
                {m.parts.map((part, i) => {
                  if (part.type === "text") {
                    return m.role === "user" ? (
                      <p key={i} className="whitespace-pre-wrap">
                        {part.text}
                      </p>
                    ) : (
                      <div key={i} className="prose prose-sm max-w-none">
                        <Markdown>{part.text}</Markdown>
                      </div>
                    );
                  }
                  if (!isToolUIPart(part)) return null;
                  const name = getToolName(part);
                  if (part.state === "approval-requested" && part.approval) {
                    const inp = (part.input ?? {}) as ApprovalInput;
                    const approvalId = part.approval.id;
                    return (
                      <div key={i} role="group" aria-label={name === "rememberServiceNote" ? "Approve memory write" : "Approve status change"} className="space-y-2 rounded-md bg-white p-3 ring-1 ring-amber-300">
                        {name === "rememberServiceNote" ? (
                          <p className="font-medium">
                            Save to <strong>{inp.service ?? "service"}</strong> memory: “{inp.note}”?
                          </p>
                        ) : (
                          <p className="font-medium">
                            Mark {inp.incidentId ?? "the open incident"} as <strong>{inp.status ?? "changed"}</strong>?
                          </p>
                        )}
                        {inp.status === "resolved" && (
                          <>
                            <p className="text-xs">Cause: {inp.cause ?? "not given"}</p>
                            <p className="text-xs">Fix: {inp.fix ?? "not given"}</p>
                          </>
                        )}
                        <div className="flex gap-2">
                          <button
                            type="button"
                            onClick={() => addToolApprovalResponse({ id: approvalId, approved: true })}
                            className="rounded-md bg-emerald-600 px-3 py-1 text-white"
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            onClick={() => addToolApprovalResponse({ id: approvalId, approved: false })}
                            className="rounded-md bg-zinc-200 px-3 py-1"
                          >
                            Deny
                          </button>
                        </div>
                      </div>
                    );
                  }
                  const done = part.state === "output-available";
                  const failed = part.state === "output-error" || part.state === "output-denied";
                  return (
                    <p key={i} className="font-mono text-[11px] text-zinc-500">
                      ⚙ {name} {done ? "✓" : failed ? `✗ ${part.state === "output-denied" ? "denied" : "error"}` : "…"}
                    </p>
                  );
                })}
              </div>
            </div>
          ))}
          <div ref={endRef} />
        </div>

        <form
          className="flex gap-2 border-t border-zinc-200 p-3"
          onSubmit={(e) => {
            e.preventDefault();
            send(input);
          }}
        >
          <label htmlFor="chat-input" className="sr-only">
            Message
          </label>
          <textarea
            id="chat-input"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                send(input);
              }
            }}
            rows={2}
            placeholder="Paste an alert, log an action, or ask what to check next"
            className="min-w-0 flex-1 resize-none rounded-md border border-zinc-300 px-3 py-2 text-sm"
          />
          {busy ? (
            <button type="button" onClick={() => stop()} className="rounded-md bg-zinc-200 px-4 text-sm">
              Stop
            </button>
          ) : (
            <button type="submit" className="rounded-md bg-orange-500 px-4 text-sm font-medium text-white">
              Send
            </button>
          )}
        </form>
      </main>

      {memoryRef && (
        <MemoryDialog
          refId={memoryRef}
          rows={memoryRows}
          onClose={() => {
            setMemoryRef(null);
            setMemoryRows(null);
          }}
        />
      )}
    </div>
  );
}
