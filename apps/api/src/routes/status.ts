import os from "node:os";
import { Hono } from "hono";
import { env } from "@vibevault/config/server";
import { getDb } from "../lib/db";
import { logger } from "../lib/logger";
import type { AppEnv } from "../types";

/**
 * Public status for the website's /status page: one entry per component with
 * state and latency, plus the home server's load. No secrets or internal URLs.
 * Cached briefly so a busy status page can't hammer the providers.
 */

type ComponentState = "operational" | "degraded" | "down";

type ComponentStatus = {
  id: string;
  name: string;
  group: "core" | "providers" | "platform";
  description: string;
  status: ComponentState;
  latencyMs: number | null;
  detail?: string;
};

type HistoryState = ComponentState | "unknown";

type HistoryBucket = { start: string; status: HistoryState };

type ComponentHistory = {
  /** Oldest first; one bucket per HISTORY_BUCKET_MS over the last HISTORY_WINDOW_MS. */
  buckets: HistoryBucket[];
  /** Share of minutes the component was not down, or null with no data yet. */
  uptimePercent: number | null;
};

type StatusPayload = {
  status: ComponentState;
  checkedAt: string;
  components: ComponentStatus[];
  /** Keyed by component id, plus "edge" for the server/tunnel itself. */
  history?: Record<string, ComponentHistory>;
  server: {
    uptimeSeconds: number;
    apiUptimeSeconds: number;
    load: [number, number, number];
    cpus: number;
    memory: { totalBytes: number; usedBytes: number };
    apiMemoryBytes: number;
  };
};

const CHECK_TIMEOUT_MS = 4000;
const SLOW_MS = 2500;
const CACHE_MS = 15_000;
const startedAt = Date.now();

// Server-side history: one sample per minute in MongoDB, kept 30 days.
const RECORD_EVERY_MS = 60_000;
const HISTORY_WINDOW_MS = 24 * 3600_000;
const HISTORY_BUCKET_MS = 30 * 60_000;
const COLLECTION = "status_checks";
const MAX_GAP_MINUTES = 3;

type CheckDoc = { at: Date; c: Record<string, ComponentState> };

let cache: { at: number; payload: StatusPayload } | null = null;
let inflight: Promise<StatusPayload> | null = null;
let historyCache: { at: number; history: Record<string, ComponentHistory> } | null = null;
let recorder: ReturnType<typeof setInterval> | null = null;

async function timed(
  check: () => Promise<boolean | string>,
): Promise<{ status: ComponentState; latencyMs: number | null; detail?: string }> {
  const start = performance.now();
  try {
    const result = await Promise.race([
      check(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("timed out")), CHECK_TIMEOUT_MS),
      ),
    ]);
    const latencyMs = Math.round(performance.now() - start);
    if (result === true) {
      return {
        status: latencyMs > SLOW_MS ? "degraded" : "operational",
        latencyMs,
        detail: latencyMs > SLOW_MS ? "Responding slowly" : undefined,
      };
    }
    return {
      status: "down",
      latencyMs,
      detail: typeof result === "string" ? result : "Unhealthy response",
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unreachable";
    return {
      status: "down",
      latencyMs: null,
      detail: message === "timed out" ? "No response in 4 s" : "Unreachable",
    };
  }
}

async function httpOk(url: string): Promise<boolean | string> {
  const res = await fetch(url, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
  return res.ok ? true : `HTTP ${res.status}`;
}

async function buildStatus(): Promise<StatusPayload> {
  const platform = env.STATUS_PLATFORM_URL?.replace(/\/+$/, "");

  const checks: Array<{
    meta: Omit<ComponentStatus, "status" | "latencyMs" | "detail">;
    run: () => Promise<boolean | string>;
  }> = [
    {
      meta: {
        id: "api",
        name: "API",
        group: "core",
        description: "Accounts, library, playlists, search",
      },
      run: async () => true,
    },
    {
      meta: {
        id: "database",
        name: "Database",
        group: "core",
        description: "MongoDB Atlas",
      },
      run: async () => {
        const res = await getDb().command({ ping: 1 });
        return res.ok === 1 ? true : "Ping failed";
      },
    },
    {
      meta: {
        id: "extractor",
        name: "YouTube",
        group: "providers",
        description: "Search, streaming and downloads",
      },
      run: () => httpOk(`${env.EXTRACTOR_URL}/health`),
    },
    {
      meta: {
        id: "jiosaavn",
        name: "JioSaavn",
        group: "providers",
        description: "Search and streaming",
      },
      run: () => httpOk(`${env.JIOSAAVN_URL}/api/search/songs?query=test&limit=1`),
    },
    {
      meta: {
        id: "spotify",
        name: "Spotify",
        group: "providers",
        description: "Playlist, album and track import",
      },
      run: () => httpOk(`${env.SPOTIFY_URL}/health`),
    },
  ];

  if (platform) {
    checks.push(
      {
        meta: {
          id: "grafana",
          name: "Grafana",
          group: "platform",
          description: "Metrics dashboards",
        },
        run: () => httpOk(`${platform}/grafana/api/health`),
      },
      {
        meta: {
          id: "argocd",
          name: "Argo CD",
          group: "platform",
          description: "Deployments from git",
        },
        run: () => httpOk(`${platform}/argocd/healthz`),
      },
    );
  }

  const results = await Promise.all(checks.map((c) => timed(c.run)));
  const components: ComponentStatus[] = checks.map((c, i) => ({
    ...c.meta,
    ...results[i]!,
  }));

  // Core down = whole service down. Anything else down or slow = degraded.
  const coreDown = components.some((c) => c.group === "core" && c.status === "down");
  const anyIssue = components.some((c) => c.status !== "operational");
  const status: ComponentState = coreDown ? "down" : anyIssue ? "degraded" : "operational";

  const total = os.totalmem();
  const [l1 = 0, l5 = 0, l15 = 0] = os.loadavg();

  return {
    status,
    checkedAt: new Date().toISOString(),
    components,
    server: {
      uptimeSeconds: Math.round(os.uptime()),
      apiUptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      load: [l1, l5, l15].map((n) => Math.round(n * 100) / 100) as [number, number, number],
      cpus: os.cpus().length,
      memory: { totalBytes: total, usedBytes: total - os.freemem() },
      apiMemoryBytes: process.memoryUsage().rss,
    },
  };
}

async function currentStatus(): Promise<StatusPayload> {
  if (!cache || Date.now() - cache.at > CACHE_MS) {
    inflight ??= buildStatus().finally(() => {
      inflight = null;
    });
    const payload = await inflight;
    cache = { at: Date.now(), payload };
  }
  return cache.payload;
}

const SEVERITY: Record<HistoryState, number> = {
  unknown: 0,
  operational: 1,
  degraded: 2,
  down: 3,
};

/**
 * Buckets the last 24 h of samples per component (worst state wins).
 * Minutes with no sample at all mean the API itself was not running, so
 * after the first sample in the window a bucket with no data counts as down.
 */
async function buildHistory(ids: string[]): Promise<Record<string, ComponentHistory>> {
  const now = Date.now();
  const bucketCount = HISTORY_WINDOW_MS / HISTORY_BUCKET_MS;
  const windowStart = Math.floor((now - HISTORY_WINDOW_MS) / HISTORY_BUCKET_MS + 1) * HISTORY_BUCKET_MS;

  const docs = await getDb()
    .collection<CheckDoc>(COLLECTION)
    .find({ at: { $gte: new Date(windowStart) } }, { projection: { _id: 0, at: 1, c: 1 } })
    .sort({ at: 1 })
    .toArray();

  const firstAt = docs[0]?.at.getTime() ?? null;
  const allIds = ["edge", ...ids];
  const history: Record<string, ComponentHistory> = {};

  for (const id of allIds) {
    const worst: HistoryState[] = Array(bucketCount).fill("unknown");
    const samples: number[] = Array(bucketCount).fill(0);
    let ok = 0;
    for (const doc of docs) {
      const i = Math.floor((doc.at.getTime() - windowStart) / HISTORY_BUCKET_MS);
      if (i < 0 || i >= bucketCount) continue;
      const state: HistoryState =
        id === "edge" ? "operational" : ((doc.c[id] as HistoryState | undefined) ?? "unknown");
      if (state === "unknown") continue;
      samples[i]!++;
      if (SEVERITY[state] > SEVERITY[worst[i]!]) worst[i] = state;
      if (state !== "down") ok++;
    }

    const buckets: HistoryBucket[] = worst.map((state, i) => {
      const start = windowStart + i * HISTORY_BUCKET_MS;
      if (firstAt === null || start + HISTORY_BUCKET_MS <= firstAt || start >= now) {
        return { start: new Date(start).toISOString(), status: state };
      }
      // Minutes this bucket should have samples for, versus what it has.
      const from = Math.max(start, firstAt);
      const to = Math.min(start + HISTORY_BUCKET_MS, now);
      const expectedHere = Math.floor((to - from) / RECORD_EVERY_MS);
      const gap = expectedHere - samples[i]!;
      // 3+ missing minutes: the API (or the whole server) was off. Shorter
      // gaps are restarts and deploys.
      const status: HistoryState = gap >= MAX_GAP_MINUTES ? "down" : state;
      return { start: new Date(start).toISOString(), status };
    });

    // Expected one sample a minute since the first one we have.
    const expected = firstAt === null ? 0 : Math.max(1, Math.round((now - firstAt) / RECORD_EVERY_MS));
    const uptimePercent =
      firstAt === null ? null : Math.min(100, Math.round((ok / expected) * 1000) / 10);

    history[id] = { buckets, uptimePercent };
  }
  return history;
}

async function currentHistory(ids: string[]) {
  if (!historyCache || Date.now() - historyCache.at > RECORD_EVERY_MS) {
    historyCache = { at: Date.now(), history: await buildHistory(ids) };
  }
  return historyCache.history;
}

/** Records one sample a minute so history exists even when nobody has the page open. */
export function startStatusRecorder(): void {
  if (recorder) return;
  const record = async () => {
    try {
      cache = null;
      const payload = await currentStatus();
      await getDb()
        .collection<CheckDoc>(COLLECTION)
        .insertOne({
          at: new Date(payload.checkedAt),
          c: Object.fromEntries(payload.components.map((x) => [x.id, x.status])),
        });
      historyCache = null;
    } catch (error) {
      logger.warn({ err: error }, "status recorder failed");
    }
  };
  void record();
  recorder = setInterval(() => void record(), RECORD_EVERY_MS);
}

export const statusRoutes = new Hono<AppEnv>();

statusRoutes.get("/status", async (c) => {
  const payload = await currentStatus();
  let history: Record<string, ComponentHistory> | undefined;
  try {
    history = await currentHistory(payload.components.map((x) => x.id));
  } catch {
    history = undefined; // database down: still report live status
  }
  c.header("Cache-Control", "public, max-age=10");
  return c.json({ ...payload, history });
});
