import { z } from "zod";

const INSECURE_JWT_SECRETS = new Set([
  "dev-secret-change-me-in-production",
  "change-me-in-production",
]);

const BaseServerEnvSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),
  MONGODB_URI: z
    .string()
    .min(1)
    .default("mongodb://localhost:27017/onetune"),
  JWT_SECRET: z.string().min(16).default("dev-secret-change-me-in-production"),
  EXTRACTOR_URL: z.string().url().default("http://localhost:8001"),
  JIOSAAVN_URL: z.string().url().default("http://localhost:3001"),
  SPOTIFY_URL: z.string().url().default("http://localhost:8003"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  // Base URL of the cluster ingress (Traefik). When set, GET /status also
  // checks Grafana and Argo CD through it. Unset locally: those are skipped.
  STATUS_PLATFORM_URL: z.string().url().optional(),
});

// Refuse to boot in production with a default or short JWT secret: it also
// signs stream tokens, so a guessable value lets anyone mint sessions.
export const ServerEnvSchema = BaseServerEnvSchema.superRefine((value, ctx) => {
  if (value.NODE_ENV !== "production") return;
  if (
    INSECURE_JWT_SECRETS.has(value.JWT_SECRET) ||
    value.JWT_SECRET.length < 32
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["JWT_SECRET"],
      message:
        "JWT_SECRET must be set to a random value of at least 32 characters in production",
    });
  }
});

export type ServerEnv = z.infer<typeof ServerEnvSchema>;

export function parseServerEnv(
  source: Record<string, string | undefined> = process.env,
): ServerEnv {
  return ServerEnvSchema.parse(source);
}

export const env = parseServerEnv();
