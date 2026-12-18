import type { AutoReviewConfig, ExtensionContextLike, ToolCallEventLike } from "./src/types.js";
import { configLocation, DEFAULT_CONFIG, loadConfig, logPath, normalizeConfig } from "./src/extension-config.js";
import type { LoadConfigResult } from "./src/extension-config.js";
import { evaluateToolCall } from "./src/decision.js";
import { SessionApprovalStore } from "./src/session-approval-store.js";
import { selectClassifierModel } from "./src/model-selector.js";
import { SYSTEM_ONE_PREFIX, parseSystemOneModelRef } from "./src/systemone.js";

type ExtensionAPI = {
  on(event: string, handler: (...args: any[]) => any): void;
  getAllTools?: () => unknown[];
  getSettings?: () => unknown;
  registerCommand?: (
    name: string,
    definition: {
      description: string;
      getArgumentCompletions?: (argumentPrefix: string) => Array<{ value: string; label?: string; description?: string }> | null | Promise<Array<{ value: string; label?: string; description?: string }> | null>;
      handler: (args: string, ctx: ExtensionContextLike) => Promise<void> | void;
    },
  ) => void;
};

const STATUS_KEY = "pi-auto-approval";

type SessionConfigOverrides = Partial<Pick<AutoReviewConfig, "enabled" | "mode" | "classifierModel">>;

function statusText(config: AutoReviewConfig): string | undefined {
  if (!config.enabled) {
    return undefined;
  }
  return `auto-approval:${config.mode}`;
}

function stateText(config: AutoReviewConfig): "off" | "fallback" | "auto" {
  return config.enabled ? config.mode : "off";
}

function notify(ctx: ExtensionContextLike, message: string, type: "info" | "warning" | "error" = "info"): void {
  ctx.ui?.notify?.(message, type);
}

function setStatus(ctx: ExtensionContextLike, config: AutoReviewConfig): void {
  ctx.ui?.setStatus?.(STATUS_KEY, statusText(config));
}

function parseCommand(args: string): string {
  return args.trim().split(/\s+/)[0]?.toLowerCase() || "status";
}

function parseCommandRest(args: string): string {
  const trimmed = args.trim();
  const firstSpace = trimmed.search(/\s/);
  return firstSpace < 0 ? "" : trimmed.slice(firstSpace).trim();
}

function classifierModelText(config: AutoReviewConfig): string {
  return config.classifierModel ?? "current";
}

const COMMAND_ARGUMENTS = [
  { value: "status", label: "status", description: "Show current state and approval model" },
  { value: "off", label: "off", description: "Disable automatic approval" },
  { value: "fallback", label: "fallback", description: "AI review, then human approval on failure or denial" },
  { value: "auto", label: "auto", description: "AI review only; fail closed on failure or denial" },
  { value: "model", label: "model", description: "Select approval classifier model" },
  { value: "model current", label: "model current", description: "Use the active Pi session model for approval" },
];

function getAutoReviewArgumentCompletions(argumentPrefix: string): Array<{ value: string; label: string; description: string }> | null {
  const normalized = argumentPrefix.trimStart().toLowerCase();
  const filtered = COMMAND_ARGUMENTS.filter((item) => (
    item.value.startsWith(normalized) || item.label.includes(normalized)
  ));
  return filtered.length ? filtered : null;
}

export default function piAutoApprovalExtension(pi: ExtensionAPI): void {
  // pi.getSettings() cannot be called while the extension is loading, so the
  // settings are read lazily from the first event or command handler.
  let loadResult: LoadConfigResult = { config: normalizeConfig({}), source: "default" };
  let baseConfig = loadResult.config;
  let sessionOverrides: SessionConfigOverrides = {};
  let config: AutoReviewConfig = baseConfig;
  let loaded = false;
  let warned = false;
  const approvals = new SessionApprovalStore();
  let lastContext: ExtensionContextLike | null = null;

  function currentSettings(): unknown {
    try {
      return pi.getSettings?.();
    } catch {
      // Fall back to reading the settings file directly.
      return undefined;
    }
  }

  function applyConfig(): void {
    config = { ...baseConfig, ...sessionOverrides };
  }

  function refresh(ctx?: ExtensionContextLike): void {
    if (ctx) {
      lastContext = ctx;
    }
    loadResult = loadConfig(currentSettings());
    baseConfig = loadResult.config;
    loaded = true;
    applyConfig();
    if (ctx) {
      setStatus(ctx, config);
      if (loadResult.warning && !warned) {
        warned = true;
        notify(ctx, loadResult.warning, "warning");
      }
    }
  }

  function updateSession(patch: SessionConfigOverrides, ctx: ExtensionContextLike): void {
    sessionOverrides = { ...sessionOverrides, ...patch };
    applyConfig();
    setStatus(ctx, config);
  }

  async function runCommand(command: string, rest: string, ctx: ExtensionContextLike): Promise<void> {
    lastContext = ctx;
    refresh(ctx);
    switch (command) {
      case "off":
        updateSession({ enabled: false }, ctx);
        approvals.clear();
        notify(ctx, "pi-auto-approval state: off.");
        break;
      case "fallback":
        updateSession({ enabled: true, mode: "fallback" }, ctx);
        notify(ctx, "pi-auto-approval state: fallback.");
        break;
      case "auto":
        updateSession({ enabled: true, mode: "auto" }, ctx);
        notify(ctx, "pi-auto-approval state: auto.");
        break;
      case "model": {
        if (!rest) {
          const selected = await selectClassifierModel(ctx, config);
          if (selected === undefined) {
            break;
          }
          updateSession({ classifierModel: selected }, ctx);
          notify(ctx, `approval classifier model: ${selected ?? "current"}`);
          break;
        }
        if (rest === "current") {
          updateSession({ classifierModel: null }, ctx);
          notify(ctx, "approval classifier model: current");
          break;
        }
        if (rest === SYSTEM_ONE_PREFIX.slice(0, -1)) {
          notify(ctx, "System One needs a model id, for example: /auto-approval model systemone/kev", "warning");
          break;
        }
        if (parseSystemOneModelRef(rest)) {
          updateSession({ classifierModel: rest }, ctx);
          notify(ctx, `approval classifier model: ${rest}`);
          break;
        }
        notify(ctx, "Use /auto-approval model to select an approval classifier model.", "warning");
        break;
      }
      case "status":
      default:
        notify(
          ctx,
          [
            `state: ${stateText(config)}`,
            `approval classifier model: ${classifierModelText(config)}`,
            ...(parseSystemOneModelRef(config.classifierModel)
              ? [`systemone endpoint: ${config.systemone.baseUrl}`]
              : []),
            `config: ${configLocation()}`,
            `audit log: ${config.audit ? logPath(ctx) : "disabled (set audit: true to enable)"}`,
          ].join("\n"),
        );
        break;
    }
  }

  pi.registerCommand?.("auto-approval", {
    description: "args: status | off | fallback | auto | model",
    getArgumentCompletions: getAutoReviewArgumentCompletions,
    handler: async (args, ctx) => {
      await runCommand(parseCommand(args), parseCommandRest(args), ctx);
    },
  });

  pi.on("session_start", async (_event: unknown, ctx: ExtensionContextLike) => {
    approvals.clear();
    sessionOverrides = {};
    refresh(ctx);
  });

  pi.on("resources_discover", async (_event: unknown, ctx: ExtensionContextLike) => {
    refresh(ctx ?? lastContext ?? undefined);
  });

  pi.on("session_shutdown", async () => {
    approvals.clear();
    sessionOverrides = {};
    lastContext?.ui?.setStatus?.(STATUS_KEY, undefined);
    lastContext = null;
  });

  pi.on("tool_call", async (event: ToolCallEventLike, ctx: ExtensionContextLike) => {
    lastContext = ctx;
    if (!loaded || (loadResult.warning && !warned)) {
      refresh(ctx);
    }
    return evaluateToolCall(event, ctx, config, approvals, {
      tools: pi.getAllTools?.() ?? [],
    });
  });
}

export { DEFAULT_CONFIG };
