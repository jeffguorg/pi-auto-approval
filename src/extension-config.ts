import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AutoReviewConfig, AutoReviewMode, SystemOneSettings } from "./types.js";
import { toRecord } from "./common.js";

export const EXTENSION_ID = "pi-auto-approval";

/**
 * Local decision-model endpoint defaults. `classifierModel: "systemone/<id>"`
 * opts in; while `classifierModel` stays null the agent's current model keeps
 * classifying, so the default behaviour does not change.
 */
export const DEFAULT_SYSTEMONE: SystemOneSettings = {
  baseUrl: "http://127.0.0.1:5800",
  apiKey: null,
  allowProbability: 0.7,
  maxRiskScore: 1.1,
};

export const DEFAULT_CONFIG: AutoReviewConfig = {
  enabled: false,
  mode: "fallback",
  classifierModel: null,
  approvalTimeoutSeconds: 30,
  classifierTimeoutSeconds: 90,
  maxConsecutiveDenials: 3,
  safeCommandAllowlist: [],
  workspaceWriteTools: {
    write: "path",
    edit: "path",
    replace: "path",
    replace_match: "path",
    insert: "path",
    copy: "path",
    move: "path",
    undo_last_change: "path",
  },
  allow: [],
  deny: [],
  environment: "",
  audit: false,
  systemone: { ...DEFAULT_SYSTEMONE },
};

export function extensionRoot(moduleUrl = import.meta.url): string {
  return join(dirname(fileURLToPath(moduleUrl)), "..");
}

export function configPath(): string {
  return process.env.PI_AUTO_APPROVAL_CONFIG_PATH?.trim()
    || process.env.PI_AUTO_REVIEW_CONFIG_PATH?.trim()
    || join(extensionRoot(), "config.jsonc");
}

export function logsDir(): string {
  return process.env.PI_AUTO_APPROVAL_LOGS_DIR?.trim()
    || process.env.PI_AUTO_REVIEW_LOGS_DIR?.trim()
    || join(extensionRoot(), "logs");
}

export function logPath(): string {
  return join(logsDir(), `${EXTENSION_ID}.jsonl`);
}

function stripJsonComments(input: string): string {
  return input
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function mergeWorkspaceWriteTools(value: unknown): Record<string, string | null> {
  const merged: Record<string, string | null> = { ...DEFAULT_CONFIG.workspaceWriteTools };
  for (const [tool, pathKey] of Object.entries(toRecord(value))) {
    const name = tool.trim();
    if (!name) {
      continue;
    }
    if (pathKey === null) {
      delete merged[name];
      continue;
    }
    if (typeof pathKey === "string" && pathKey.trim()) {
      merged[name] = pathKey.trim();
    }
  }
  return merged;
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function normalizeMode(value: unknown): AutoReviewMode {
  return value === "auto" ? "auto" : "fallback";
}
function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, value));
}

function normalizeSystemOne(raw: unknown): SystemOneSettings {
  const record = toRecord(raw);
  const baseUrl = typeof record.baseUrl === "string" && record.baseUrl.trim()
    ? record.baseUrl.trim().replace(/\/+$/, "")
    : DEFAULT_SYSTEMONE.baseUrl;
  const apiKey = typeof record.apiKey === "string" && record.apiKey.trim() ? record.apiKey.trim() : null;
  return {
    baseUrl,
    apiKey,
    allowProbability: clampNumber(record.allowProbability, DEFAULT_SYSTEMONE.allowProbability, 0, 1),
    maxRiskScore: clampNumber(record.maxRiskScore, DEFAULT_SYSTEMONE.maxRiskScore, 0, 3),
  };
}


export function normalizeConfig(raw: unknown): AutoReviewConfig {
  const record = toRecord(raw);
  return {
    enabled: record.enabled === true,
    mode: normalizeMode(record.mode),
    classifierModel: typeof record.classifierModel === "string" && record.classifierModel.trim()
      ? record.classifierModel.trim()
      : null,
    approvalTimeoutSeconds: positiveNumber(record.approvalTimeoutSeconds, DEFAULT_CONFIG.approvalTimeoutSeconds),
    classifierTimeoutSeconds: positiveNumber(record.classifierTimeoutSeconds, DEFAULT_CONFIG.classifierTimeoutSeconds),
    maxConsecutiveDenials: positiveNumber(record.maxConsecutiveDenials, DEFAULT_CONFIG.maxConsecutiveDenials),
    safeCommandAllowlist: stringArray(record.safeCommandAllowlist),
    workspaceWriteTools: mergeWorkspaceWriteTools(record.workspaceWriteTools),
    allow: stringArray(record.allow),
    deny: stringArray(record.deny),
    environment: typeof record.environment === "string" ? record.environment : "",
    audit: record.audit === true,
    systemone: normalizeSystemOne(record.systemone),
  };
}

export function loadConfig(path = configPath()): { config: AutoReviewConfig; warning?: string; created: boolean } {
  let created = false;
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`, "utf-8");
    created = true;
  }

  try {
    const parsed = JSON.parse(stripJsonComments(readFileSync(path, "utf-8")));
    return { config: normalizeConfig(parsed), created };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      config: { ...DEFAULT_CONFIG },
      created,
      warning: `Failed to read pi-auto-approval config at '${path}': ${message}; using defaults.`,
    };
  }
}

export function saveConfig(config: AutoReviewConfig, path = configPath()): { success: boolean; error?: string } {
  const normalized = normalizeConfig(config);
  const tmpPath = `${path}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(tmpPath, `${JSON.stringify(normalized, null, 2)}\n`, "utf-8");
    renameSync(tmpPath, path);
    return { success: true };
  } catch (error) {
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    } catch {
      // ignore cleanup
    }
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}
