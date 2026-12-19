import os from "node:os";
import { Hono } from "hono";
import { env } from "@vibevault/config/server";
import { getDb } from "../lib/db";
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

type StatusPayload = {
  status: ComponentState;
  checkedAt: string;
  components: ComponentStatus[];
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

let cache: { at: number; payload: StatusPayload } | null = null;
let inflight: Promise<StatusPayload> | null = null;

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

export const statusRoutes = new Hono<AppEnv>();

statusRoutes.get("/status", async (c) => {
  if (!cache || Date.now() - cache.at > CACHE_MS) {
    inflight ??= buildStatus().finally(() => {
      inflight = null;
    });
    const payload = await inflight;
    cache = { at: Date.now(), payload };
  }
  c.header("Cache-Control", "public, max-age=10");
  return c.json(cache.payload);
});
