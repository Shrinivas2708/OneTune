import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Ambient } from "../components/Ambient";
import { adminConfig } from "../config";
import "./status.css";

type State = "operational" | "degraded" | "down";
type Group = "core" | "providers" | "platform";

type Component = {
  id: string;
  name: string;
  group: Group;
  description: string;
  status: State;
  latencyMs: number | null;
  detail?: string;
};

type StatusPayload = {
  status: State;
  checkedAt: string;
  components: Component[];
  server: {
    uptimeSeconds: number;
    apiUptimeSeconds: number;
    load: [number, number, number];
    cpus: number;
    memory: { totalBytes: number; usedBytes: number };
    apiMemoryBytes: number;
  };
};

type Sample = { t: number; s: State | "unknown" };

const REFRESH_MS = 30_000;
const HISTORY_LEN = 40;
const HISTORY_KEY = "onetune-status-history-v1";
const STATUS_URL = `${adminConfig.apiUrl.replace(/\/+$/, "")}/status`;
const API_HOST = new URL(adminConfig.apiUrl).host;

const GROUPS: Array<{ id: Group; title: string; sub: string }> = [
  { id: "core", title: "Core", sub: "What every request depends on" },
  { id: "providers", title: "Music providers", sub: "Where tracks come from" },
  { id: "platform", title: "Platform", sub: "Deploys and monitoring" },
];

const LABEL: Record<State | "unknown", string> = {
  operational: "Operational",
  degraded: "Degraded",
  down: "Down",
  unknown: "Unknown",
};

const HEADLINE: Record<State | "unreachable", { title: string; sub: string }> = {
  operational: {
    title: "All systems operational",
    sub: "Search, streaming and imports are working normally.",
  },
  degraded: {
    title: "Partial disruption",
    sub: "OneTune is up, but some parts are slow or unavailable.",
  },
  down: {
    title: "Major outage",
    sub: "A core service is down. Most of the app won't work right now.",
  },
  unreachable: {
    title: "Server unreachable",
    sub: "We can't reach the home server. It, its internet, or the Cloudflare Tunnel is down.",
  },
};

function loadHistory(): Record<string, Sample[]> {
  try {
    return JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "{}");
  } catch {
    return {};
  }
}

function saveHistory(history: Record<string, Sample[]>) {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
  } catch {
    /* storage unavailable: keep it in memory only */
  }
}

function formatDuration(seconds: number) {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function formatBytes(bytes: number) {
  const gb = bytes / 1024 ** 3;
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
}

function formatAgo(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  return `${Math.floor(s / 60)}m ago`;
}

function uptimePercent(samples: Sample[] = []) {
  const known = samples.filter((x) => x.s !== "unknown");
  if (known.length === 0) return null;
  const ok = known.filter((x) => x.s !== "down").length;
  return Math.round((ok / known.length) * 1000) / 10;
}

function StatusPill({ state }: { state: State | "unknown" }) {
  return (
    <span className={`st-pill st-${state}`}>
      <span className="st-dot" />
      {LABEL[state]}
    </span>
  );
}

function HistoryBar({ samples = [] }: { samples?: Sample[] }) {
  const padded: Array<Sample | null> = [
    ...Array<null>(Math.max(0, HISTORY_LEN - samples.length)).fill(null),
    ...samples.slice(-HISTORY_LEN),
  ];
  return (
    <div className="st-history" aria-hidden="true">
      {padded.map((x, i) => (
        <span
          key={i}
          className={`st-tick ${x ? `st-${x.s}` : "st-empty"}`}
          title={x ? `${LABEL[x.s]} · ${new Date(x.t).toLocaleTimeString()}` : undefined}
        />
      ))}
    </div>
  );
}

function ComponentRow({
  c,
  samples,
}: {
  c: { id: string; name: string; description: string; status: State | "unknown"; latencyMs: number | null; detail?: string };
  samples?: Sample[];
}) {
  const up = uptimePercent(samples);
  return (
    <li className="st-row">
      <div className="st-row-main">
        <div className="st-row-text">
          <h3>{c.name}</h3>
          <p>{c.detail ? `${c.description} · ${c.detail}` : c.description}</p>
        </div>
        <div className="st-row-side">
          <span className="st-latency">
            {c.latencyMs === null ? "—" : `${c.latencyMs} ms`}
          </span>
          <StatusPill state={c.status} />
        </div>
      </div>
      <div className="st-row-history">
        <HistoryBar samples={samples} />
        <span className="st-uptime">
          {up === null ? "No history yet" : `${up}% up`}
        </span>
      </div>
    </li>
  );
}

function Stat({ label, value, sub, meter }: { label: string; value: string; sub?: string; meter?: number }) {
  return (
    <div className="st-stat">
      <span className="st-stat-label">{label}</span>
      <strong>{value}</strong>
      {meter !== undefined && (
        <span className="st-meter">
          <span style={{ width: `${Math.min(100, Math.max(0, meter))}%` }} />
        </span>
      )}
      {sub && <span className="st-stat-sub">{sub}</span>}
    </div>
  );
}

export default function StatusApp() {
  const [data, setData] = useState<StatusPayload | null>(null);
  const [reachable, setReachable] = useState<boolean | null>(null);
  const [roundTrip, setRoundTrip] = useState<number | null>(null);
  const [lastChecked, setLastChecked] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [history, setHistory] = useState<Record<string, Sample[]>>(loadHistory);
  const [now, setNow] = useState(Date.now());
  const busy = useRef(false);
  const lastIds = useRef<string[]>([]);

  const record = useCallback((entries: Array<[string, Sample["s"]]>) => {
    setHistory((prev) => {
      const next = { ...prev };
      const t = Date.now();
      for (const [id, s] of entries) {
        next[id] = [...(next[id] ?? []), { t, s }].slice(-HISTORY_LEN);
      }
      saveHistory(next);
      return next;
    });
  }, []);

  const check = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    setLoading(true);
    const start = performance.now();
    try {
      const res = await fetch(STATUS_URL, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = (await res.json()) as StatusPayload;
      const rtt = Math.round(performance.now() - start);
      setData(payload);
      lastIds.current = payload.components.map((c) => c.id);
      setReachable(true);
      setRoundTrip(rtt);
      record([
        ["edge", rtt > 3000 ? "degraded" : "operational"],
        ...payload.components.map((c): [string, State] => [c.id, c.status]),
      ]);
    } catch {
      setReachable(false);
      setRoundTrip(null);
      record([
        ["edge", "down"],
        ...lastIds.current.map((id): [string, Sample["s"]] => [id, "unknown"]),
      ]);
    } finally {
      setLastChecked(Date.now());
      setLoading(false);
      busy.current = false;
    }
  }, [record]);

  useEffect(() => {
    document.title = "Status · OneTune";
    void check();
    const id = window.setInterval(() => void check(), REFRESH_MS);
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      window.clearInterval(id);
      window.clearInterval(tick);
    };
  }, [check]);

  const overall: State | "unreachable" | null =
    reachable === null ? null : reachable ? (data?.status ?? null) : "unreachable";
  const headline = overall ? HEADLINE[overall] : { title: "Checking systems…", sub: "Asking the home server how everything is doing." };
  const nextIn = lastChecked ? Math.max(0, Math.ceil((lastChecked + REFRESH_MS - now) / 1000)) : null;

  const components = useMemo(() => {
    if (data) {
      return data.components.map((c) =>
        reachable ? c : { ...c, status: "unknown" as const, latencyMs: null, detail: undefined },
      );
    }
    return [];
  }, [data, reachable]);

  const mem = data?.server.memory;
  const memPct = mem ? (mem.usedBytes / mem.totalBytes) * 100 : undefined;
  const loadPct = data ? (data.server.load[0] / data.server.cpus) * 100 : undefined;

  return (
    <>
      <Ambient />
      <header className="site-header">
        <div className="header-inner">
          <a href="/" className="brand">
            <img src="/assets/icon.png" alt="" width={32} height={32} className="brand-icon" />
            <span>OneTune</span>
            <span className="st-brand-tag">Status</span>
          </a>
          <div className="header-right">
            <a className="text-link st-back" href="/">
              Back to site
            </a>
          </div>
        </div>
      </header>

      <main className="st-main">
        <section className="section st-hero">
          <p className="eyebrow">System status</p>
          <div className={`st-banner st-banner-${overall ?? "checking"}`}>
            <span className="st-banner-dot" />
            <div>
              <h1>{headline.title}</h1>
              <p>{headline.sub}</p>
            </div>
          </div>
          <div className="st-toolbar">
            <span className="muted">
              {lastChecked
                ? `Checked ${formatAgo(now - lastChecked)} · next check in ${nextIn}s`
                : "Running first check…"}
            </span>
            <button type="button" className="btn btn-ghost st-refresh" onClick={() => void check()} disabled={loading}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true" className={loading ? "st-spin" : undefined}>
                <path d="M20 12a8 8 0 11-2.34-5.66M20 4v5h-5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              {loading ? "Checking" : "Refresh"}
            </button>
          </div>
        </section>

        <section className="section st-section">
          <div className="st-group-head">
            <h2>Server</h2>
            <p>The home machine running everything, and how you reach it</p>
          </div>
          <ul className="st-list">
            <ComponentRow
              c={{
                id: "edge",
                name: "Cloudflare Tunnel",
                description: `Public entry point · ${API_HOST}`,
                status: reachable === null ? "unknown" : reachable ? (roundTrip! > 3000 ? "degraded" : "operational") : "down",
                latencyMs: roundTrip,
                detail: reachable === false ? "No response from the server" : undefined,
              }}
              samples={history.edge}
            />
          </ul>
          <div className="st-stats">
            <Stat
              label="Server uptime"
              value={data && reachable ? formatDuration(data.server.uptimeSeconds) : "—"}
              sub={data && reachable ? `API up ${formatDuration(data.server.apiUptimeSeconds)}` : undefined}
            />
            <Stat
              label="CPU load"
              value={data && reachable ? data.server.load[0].toFixed(2) : "—"}
              sub={data && reachable ? `${data.server.cpus} cores · 5m ${data.server.load[1].toFixed(2)}` : undefined}
              meter={reachable ? loadPct : undefined}
            />
            <Stat
              label="Memory"
              value={mem && reachable ? `${formatBytes(mem.usedBytes)}` : "—"}
              sub={mem && reachable ? `of ${formatBytes(mem.totalBytes)}` : undefined}
              meter={reachable ? memPct : undefined}
            />
            <Stat
              label="Round trip"
              value={roundTrip !== null ? `${roundTrip} ms` : "—"}
              sub="From your browser"
            />
          </div>
        </section>

        {GROUPS.map((g) => {
          const items = components.filter((c) => c.group === g.id);
          if (items.length === 0) return null;
          return (
            <section className="section st-section" key={g.id}>
              <div className="st-group-head">
                <h2>{g.title}</h2>
                <p>{g.sub}</p>
              </div>
              <ul className="st-list">
                {items.map((c) => (
                  <ComponentRow key={c.id} c={c} samples={history[c.id]} />
                ))}
              </ul>
            </section>
          );
        })}

        <section className="section st-foot">
          <p>
            Checks run from the API every time this page refreshes (every 30 seconds). The history bars show the
            last {HISTORY_LEN} checks made from this browser.
          </p>
        </section>
      </main>
    </>
  );
}
