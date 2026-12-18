import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AutoReviewConfig, AutoReviewMode, ExtensionContextLike, SystemOneSettings } from "./types.js";
import { toRecord } from "./common.js";

export const EXTENSION_ID = "pi-auto-approval";

/**
 * Key in Pi's settings.json (merged global + project settings). Pi preserves
 * unknown top-level settings keys, so the extension only reads its config and
 * never rewrites the shared settings file.
 */
export const SETTINGS_KEY = "@jeffguorg/pi-auto-approval";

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


function explicitConfigPath(): string | undefined {
  return process.env.PI_AUTO_APPROVAL_CONFIG_PATH?.trim()
    || process.env.PI_AUTO_REVIEW_CONFIG_PATH?.trim()
    || undefined;
}

export function agentDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  if (configured === "~") {
    return home;
  }
  if (configured?.startsWith("~/") || configured?.startsWith("~\\")) {
    return join(home, configured.slice(2));
  }
  return configured || join(home, ".pi", "agent");
}

export function settingsPath(): string {
  return join(agentDir(), "settings.json");
}

export function configPath(): string {
  return explicitConfigPath() ?? settingsPath();
}

export function configLocation(): string {
  const explicit = explicitConfigPath();
  return explicit ?? `${settingsPath()} [${SETTINGS_KEY}]`;
}

function sanitizeSessionKey(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 128);
}

export function logsDir(ctx?: ExtensionContextLike): string {
  const override = process.env.PI_AUTO_APPROVAL_LOGS_DIR?.trim()
    || process.env.PI_AUTO_REVIEW_LOGS_DIR?.trim();
  if (override) {
    return override;
  }
  const runtimeDir = process.env.XDG_RUNTIME_DIR?.trim() || "/tmp";
  const sessionId = sanitizeSessionKey(ctx?.sessionManager?.getSessionId?.());
  return join(runtimeDir, `${EXTENSION_ID}-${sessionId ?? process.pid}`);
}

export function logPath(ctx?: ExtensionContextLike): string {
  return join(logsDir(ctx), `${EXTENSION_ID}.jsonl`);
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

export type ConfigSource = "settings" | "file" | "default";

export interface LoadConfigResult {
  config: AutoReviewConfig;
  warning?: string;
  source: ConfigSource;
}

function loadConfigFile(path: string, source: ConfigSource): LoadConfigResult {
  try {
    const parsed = JSON.parse(stripJsonComments(readFileSync(path, "utf-8").trimStart()));
    return { config: normalizeConfig(parsed), source };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      config: normalizeConfig({}),
      source,
      warning: `Failed to read pi-auto-approval config at '${path}': ${message}; using defaults.`,
    };
  }
}

function readSettings(settings?: unknown): { record: Record<string, unknown>; warning?: string } {
  if (settings !== undefined) {
    return { record: toRecord(settings) };
  }
  const path = settingsPath();
  if (!existsSync(path)) {
    return { record: {} };
  }
  try {
    const raw = readFileSync(path, "utf-8").trimStart();
    return { record: toRecord(JSON.parse(raw)) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      record: {},
      warning: `Failed to read Pi settings at '${path}': ${message}; using pi-auto-approval defaults.`,
    };
  }
}

/**
 * Read configuration from Pi's effective settings (`pi.getSettings()`), or from
 * the settings file when no settings object is supplied. A standalone config
 * file remains supported through PI_AUTO_APPROVAL_CONFIG_PATH. Nothing is
 * written back to any config file.
 */
export function loadConfig(settings?: unknown): LoadConfigResult {
  const explicit = explicitConfigPath();
  if (explicit) {
    return loadConfigFile(explicit, "file");
  }
  const { record, warning } = readSettings(settings);
  if (warning) {
    return { config: normalizeConfig({}), source: "default", warning };
  }
  if (SETTINGS_KEY in record) {
    return { config: normalizeConfig(record[SETTINGS_KEY]), source: "settings" };
  }
  return { config: normalizeConfig({}), source: "default" };
}
