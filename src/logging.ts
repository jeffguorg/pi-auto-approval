import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { logPath } from "./extension-config.js";
import type { AuditEntry, AutoReviewConfig, ExtensionContextLike } from "./types.js";

export async function writeAudit(ctx: ExtensionContextLike, config: AutoReviewConfig, entry: AuditEntry): Promise<void> {
  if (!config.audit) {
    return;
  }
  const path = logPath(ctx);
  try {
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, `${JSON.stringify({
      timestamp: new Date().toISOString(),
      extension: "pi-auto-approval",
      ...entry,
    })}\n`, "utf-8");
  } catch {
    // Audit logging must not affect approval handling.
  }
}
