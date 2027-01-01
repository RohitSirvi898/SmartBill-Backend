import dotenv from "dotenv";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Resolves to the repository root for both `src/` (tsx) and `dist/` (Node).
export const projectRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
export const secretsEnvPath = resolve(projectRoot, ".secrets", ".env");
export const rootEnvPath = resolve(projectRoot, ".env");

// Prefer `.secrets/.env`; fall back to `.env` if present. Never overrides already-set env vars.
// Set `SKIP_ENV_FILE=true` in isolated test/CI environments to rely strictly on injected process.env.
const skipEnvFile = process.env.SKIP_ENV_FILE === "true";
const resolvedEnvPath = existsSync(secretsEnvPath) ? secretsEnvPath : rootEnvPath;
if (!skipEnvFile) {
  dotenv.config({
    path: resolvedEnvPath,
    quiet: true,
  });
}

const REQUIRED_ENV_BY_ROLE: Record<"api" | "worker", string[]> = {
  api: [
    "MONGODB_URL",
    "ACCESS_TOKEN_SECRET",
    "AWS_REGION",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_S3_BUCKET_NAME",
    "TWILIO_ACCOUNT_SID",
    "TWILIO_AUTH_TOKEN",
    "TWILIO_VERIFY_SERVICE_SID",
  ],
  worker: [
    "MONGODB_URL",
    "AWS_REGION",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_S3_BUCKET_NAME",
    "GEMINI_API_KEY",
  ],
};

export function validateRuntimeEnv(
  role: "api" | "worker",
  env: NodeJS.ProcessEnv = process.env
): {
  ok: boolean;
  missing: string[];
  envFileUsed: string;
} {
  const required = REQUIRED_ENV_BY_ROLE[role];
  const missing = required.filter(name => {
    const val = env[name];
    return typeof val !== "string" || val.trim() === "";
  });

  const envFileUsed = skipEnvFile
    ? "process.env only (SKIP_ENV_FILE=true)"
    : existsSync(resolvedEnvPath)
      ? resolvedEnvPath
      : "process.env only";

  return {
    ok: missing.length === 0,
    missing,
    envFileUsed,
  };
}

export function assertRuntimeEnv(
  role: "api" | "worker",
  env: NodeJS.ProcessEnv = process.env
): void {
  const result = validateRuntimeEnv(role, env);
  if (!result.ok) {
    throw new Error(
      `Missing required ${role.toUpperCase()} environment variables: ${result.missing.join(", ")}`
    );
  }
}
