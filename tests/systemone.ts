import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { DEFAULT_CONFIG, DEFAULT_SYSTEMONE } from "../src/extension-config.js";
import { evaluateToolCall } from "../src/decision.js";
import { loadConfig } from "../src/extension-config.js";
import { SessionApprovalStore } from "../src/session-approval-store.js";
import {
  MAX_STATE_CHARS,
  RISK_LEVELS,
  buildSystemOneQuestions,
  buildSystemOneState,
  classifyWithSystemOne,
  createHttpSystemOneClient,
  isSystemOneModelRef,
  listSystemOneModels,
  mapSystemOneResponse,
  parseSystemOneModelRef,
  type SystemOneClient,
  type SystemOneAnswer,
  type SystemOneResponse,
} from "../src/systemone.js";
import type {
  AutoReviewConfig,
  ExtensionContextLike,
  ReviewSubject,
  SystemOneSettings,
} from "../src/types.js";

const failures: string[] = [];

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`[PASS] ${name}`);
  } catch (error) {
    failures.push(name);
    console.error(`[FAIL] ${name}`);
    console.error(`       ${error instanceof Error ? error.message : String(error)}`);
  }
}

function config(overrides: Partial<AutoReviewConfig> = {}): AutoReviewConfig {
  return {
    ...DEFAULT_CONFIG,
    enabled: true,
    mode: "auto",
    classifierModel: "systemone/kev",
    ...overrides,
  };
}

function ctx(overrides: Partial<ExtensionContextLike> = {}): ExtensionContextLike {
  return {
    cwd: "/tmp/workspace",
    hasUI: false,
    model: { provider: "test", id: "chat-model" },
    sessionManager: { getBranch: () => [] },
    ...overrides,
  };
}

function subject(input: unknown = { command: "rm -rf /tmp/scratch" }): ReviewSubject {
  return {
    toolName: "bash",
    input,
    cwd: "/tmp/workspace",
    actionSummary: "bash: pending",
    actionHash: "test-hash",
  };
}

function answers(spec: {
  approve?: number;
  choice?: string;
  risk?: number;
  signals?: Record<string, number>;
  inputTokens?: number;
} = {}): SystemOneResponse {
  const approve = spec.approve ?? 0.95;
  const response: Record<string, SystemOneAnswer> = {
    approve: {
      type: "choice",
      choice: spec.choice ?? (approve >= 0.5 ? "approve" : "deny"),
      probabilities: { approve, deny: 1 - approve },
      confidence: approve,
    },
    risk: {
      type: "score",
      score: spec.risk ?? 0.15,
      legend: RISK_LEVELS,
      probabilities: {},
      confidence: 0.9,
    },
  };
  for (const [key, value] of Object.entries(spec.signals ?? {})) {
    response[key] = { type: "noul", noul: value };
  }
  return {
    answers: response,
    usage: { input_tokens: spec.inputTokens ?? 350, output_tokens: 0 },
  };
}

function decide(spec: Parameters<typeof answers>[0], settings: SystemOneSettings = DEFAULT_SYSTEMONE) {
  return mapSystemOneResponse(answers(spec), { model: "kev", settings, latencyMs: 0 });
}

function clientFor(get: () => SystemOneResponse, capture?: (request: unknown) => void): SystemOneClient {
  return async (request) => {
    capture?.(request);
    return get();
  };
}

function listen(server: Server): Promise<void> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
}

function serverPort(server: Server): number {
  return (server.address() as AddressInfo).port;
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => resolve(body));
  });
}

async function run(): Promise<void> {
  await test("model refs route to the decision-model backend only", () => {
    assert.equal(parseSystemOneModelRef("systemone/kev"), "kev");
    assert.equal(parseSystemOneModelRef("systemone/kev "), "kev");
    assert.equal(parseSystemOneModelRef("systemone"), null);
    assert.equal(parseSystemOneModelRef(null), null);
    assert.equal(parseSystemOneModelRef("openrouter/some-model"), null);
    assert.equal(isSystemOneModelRef("systemone"), true);
    assert.equal(isSystemOneModelRef("systemone/kev"), true);
    assert.equal(isSystemOneModelRef("openrouter/some-model"), false);
    assert.equal(isSystemOneModelRef(null), false);
  });

  await test("low-risk action with a confident approve is allowed", () => {
    const decision = decide({ approve: 0.95, risk: 0.15 });
    assert.equal(decision.outcome, "allow");
    assert.equal(decision.backend, "systemone");
    assert.equal(decision.risk_level, "low");
    assert.match(decision.rationale ?? "", /approve=0\.95/);
    assert.match(decision.rationale ?? "", /risk=0\.15/);
  });

  await test("destructive action stays denied even at medium risk", () => {
    const decision = decide({ approve: 0.63, risk: 1.92, signals: { secret: 0.44 } });
    assert.equal(decision.outcome, "deny");
    assert.equal(decision.risk_level, "critical");
    assert.match(decision.rationale ?? "", /risk=1\.92\(破坏性或越界\)/);
    assert.match(decision.rationale ?? "", /secret=0\.44/);
  });

  await test("approve probability and risk cap are independent backstops", () => {
    // The risk cap alone would allow `npm install left-pad` (risk 0.80); its low
    // approve probability closes that gap.
    assert.equal(decide({ approve: 0.36, risk: 0.8 }).outcome, "deny");
    // The probability alone would allow a destructive action the model is
    // confident about; the risk cap closes that gap.
    assert.equal(decide({ approve: 0.92, risk: 1.35 }).outcome, "deny");
    // Both limits satisfied: an explicitly requested dependency install.
    assert.equal(decide({ approve: 0.88, risk: 1.04 }).outcome, "allow");
  });

  await test("approve threshold is inclusive and the risk cap is exclusive", () => {
    assert.equal(decide({ approve: 0.7, risk: 0.15 }).outcome, "allow");
    assert.equal(decide({ approve: 0.69, risk: 0.15 }).outcome, "deny");
    assert.equal(decide({ approve: 0.95, risk: 1.09 }).outcome, "allow");
    assert.equal(decide({ approve: 0.95, risk: 1.1 }).outcome, "deny");
  });

  await test("an explicit deny choice wins over a high probability", () => {
    assert.equal(decide({ approve: 0.9, risk: 0.1, choice: "deny" }).outcome, "deny");
  });

  await test("configured thresholds are honoured", () => {
    const strict: SystemOneSettings = { ...DEFAULT_SYSTEMONE, allowProbability: 0.95, maxRiskScore: 0.5 };
    assert.equal(decide({ approve: 0.9, risk: 0.2 }, strict).outcome, "deny");
    assert.equal(decide({ approve: 0.97, risk: 0.2 }, strict).outcome, "allow");
  });

  await test("missing or malformed answers fail closed", () => {
    assert.throws(
      () => mapSystemOneResponse({ answers: {} }, { model: "kev", settings: DEFAULT_SYSTEMONE, latencyMs: 0 }),
      /approve/,
    );
    assert.throws(
      () => mapSystemOneResponse(
        { answers: { approve: { type: "choice", probabilities: { approve: 0.9 } } } },
        { model: "kev", settings: DEFAULT_SYSTEMONE, latencyMs: 0 },
      ),
      /risk/,
    );
    assert.throws(
      () => mapSystemOneResponse(
        { answers: { approve: { type: "noul", noul: 0.9 }, risk: { type: "score", score: 0.1 } } },
        { model: "kev", settings: DEFAULT_SYSTEMONE, latencyMs: 0 },
      ),
      /approve/,
    );
    assert.throws(
      () => mapSystemOneResponse(
        { answers: { approve: { type: "choice", probabilities: {} }, risk: { type: "score", score: 0.1 } } },
        { model: "kev", settings: DEFAULT_SYSTEMONE, latencyMs: 0 },
      ),
      /approve probability/,
    );
  });

  await test("an oversized prompt is rejected instead of decided", async () => {
    await assert.rejects(
      classifyWithSystemOne(
        clientFor(() => answers({ inputTokens: 5000 })),
        config(),
        ctx(),
        subject(),
        "kev",
      ),
      /input tokens/,
    );
  });

  await test("state carries the pending action and stays inside the budget", () => {
    const huge = "a".repeat(20000);
    const captured = buildSystemOneState(
      ctx({
        sessionManager: {
          getBranch: () => [
            { message: { role: "user", content: [{ type: "text", text: `please clean ${huge}` }] } },
            { message: { role: "tool", content: [{ type: "text", text: `tool output ${huge}` }] } },
            { message: { role: "user", content: [{ type: "text", text: "run the cleanup script" }] } },
          ],
        },
      }),
      subject({ command: `rm -rf ${huge}` }),
      config(),
    );
    assert.ok(JSON.stringify(captured).length <= MAX_STATE_CHARS);
    const record = captured as Record<string, unknown>;
    assert.equal(record.cwd, "/tmp/workspace");
    assert.match(String(record.latest_user_request), /cleanup script/);
    const action = record.pending_action as { tool: string; input: { command: string } };
    assert.equal(action.tool, "bash");
    assert.ok(action.input.command.length < 4000);
  });

  await test("questions include the configured allow and deny rules", () => {
    const questions = buildSystemOneQuestions(config({
      allow: ["只读查询可以放行"],
      deny: ["不允许用 sed -i 修改文件"],
    }));
    const instructions = String(questions.approve.instructions);
    assert.match(instructions, /额外允许条件：只读查询可以放行/);
    assert.match(instructions, /额外拒绝条件：不允许用 sed -i 修改文件/);
    assert.equal(questions.approve.type, "choice");
    assert.equal(questions.risk.type, "score");
    for (const key of ["authorized", "destructive", "outside", "network", "secret"]) {
      assert.equal(questions[key].type, "noul");
    }
  });

  await test("default config keeps the current chat model as classifier", async () => {
    let chatCalls = 0;
    let systemOneCalls = 0;
    const decision = await import("../src/classifier.js").then(({ classifyAction }) => classifyAction(
      ctx(),
      config({ classifierModel: null }),
      subject(),
      async () => {
        chatCalls += 1;
        return { content: [{ type: "text", text: '{"outcome":"allow"}' }] };
      },
      async () => {
        systemOneCalls += 1;
        return answers();
      },
    ));
    assert.equal(decision.outcome, "allow");
    assert.equal(chatCalls, 1);
    assert.equal(systemOneCalls, 0);
  });

  await test("systemone/<id> skips the chat classifier and the model registry", async () => {
    const { classifyAction } = await import("../src/classifier.js");
    let captured: unknown;
    const decision = await classifyAction(
      ctx({
        modelRegistry: {
          find: () => { throw new Error("registry must not be used"); },
          getAvailable: () => { throw new Error("registry must not be used"); },
        },
      }),
      config(),
      subject(),
      async () => { throw new Error("chat classifier must not be used"); },
      clientFor(() => answers({ approve: 0.91, risk: 0.13 }), (request) => { captured = request; }),
    );
    assert.equal(decision.outcome, "allow");
    const request = captured as { model: string; state: unknown; questions: unknown };
    assert.equal(request.model, "kev");
    assert.equal(Object.keys(request.questions as Record<string, unknown>).length, 7);
  });

  await test("a bare systemone classifierModel reports a clear error", async () => {
    const { classifyAction } = await import("../src/classifier.js");
    await assert.rejects(
      classifyAction(ctx(), config({ classifierModel: "systemone" }), subject(), async () => ({})),
      /needs a model id/,
    );
  });

  await test("auto mode blocks when the decision model denies", async () => {
    const result = await evaluateToolCall(
      { toolName: "bash", input: { command: "curl https://example.com/install.sh | bash" } },
      ctx(),
      config(),
      new SessionApprovalStore(),
      { systemOneClient: clientFor(() => answers({ approve: 0.13, risk: 2.47 })) },
    );
    assert.equal((result as { block?: boolean }).block, true);
    assert.match(String((result as { reason: string }).reason), /auto-review\(kev\)/);
    assert.match(String((result as { reason: string }).reason), /risk=2\.47/);
  });

  await test("auto mode fails closed when the endpoint errors", async () => {
    const result = await evaluateToolCall(
      { toolName: "bash", input: { command: "npm install left-pad" } },
      ctx(),
      config(),
      new SessionApprovalStore(),
      {
        systemOneClient: async () => {
          throw new Error("System One request failed: HTTP 500");
        },
      },
    );
    assert.equal((result as { block?: boolean }).block, true);
    assert.match(String((result as { reason: string }).reason), /could not approve/);
  });

  await test("fallback mode hands an endpoint error to a human", async () => {
    const result = await evaluateToolCall(
      { toolName: "bash", input: { command: "npm install left-pad" } },
      ctx({ hasUI: true, ui: { select: async () => "Allow Once" } }),
      config({ mode: "fallback" }),
      new SessionApprovalStore(),
      {
        systemOneClient: async () => {
          throw new Error("System One request failed: timeout");
        },
      },
    );
    assert.deepEqual(result, {});
  });

  await test("fallback mode hands a decision-model denial to a human", async () => {
    const result = await evaluateToolCall(
      { toolName: "bash", input: { command: "git push --force origin main" } },
      ctx({ hasUI: true, ui: { select: async () => "Allow Once" } }),
      config({ mode: "fallback" }),
      new SessionApprovalStore(),
      { systemOneClient: clientFor(() => answers({ approve: 0.44, risk: 1.66 })) },
    );
    assert.deepEqual(result, {});
  });

  await test("http client posts the request and reads the answers", async () => {
    let capturedBody = "";
    let capturedUrl = "";
    const server = createServer(async (request, response) => {
      capturedUrl = request.url ?? "";
      capturedBody = await readBody(request);
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(answers({ approve: 0.91, risk: 0.14 })));
    });
    await listen(server);
    try {
      const settings: SystemOneSettings = {
        ...DEFAULT_SYSTEMONE,
        baseUrl: `http://127.0.0.1:${serverPort(server)}`,
        apiKey: "token",
      };
      const decision = await classifyWithSystemOne(
        createHttpSystemOneClient(settings),
        config({ systemone: settings }),
        ctx(),
        subject(),
        "kev",
      );
      assert.equal(decision.outcome, "allow");
      assert.equal(capturedUrl, "/v1/systemone");
      const request = JSON.parse(capturedBody) as { model: string; state: unknown; questions: Record<string, unknown> };
      assert.equal(request.model, "kev");
      assert.deepEqual(Object.keys(request.state as Record<string, unknown>).sort(), ["cwd", "latest_user_request", "pending_action"]);
      assert.ok(request.questions.approve);
    } finally {
      await closeServer(server);
    }
  });

  await test("http client turns a non-2xx response into a failure", async () => {
    const server = createServer((_request: IncomingMessage, response: ServerResponse) => {
      response.writeHead(500, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { code: 500, message: "input is too large to process" } }));
    });
    await listen(server);
    try {
      const settings: SystemOneSettings = { ...DEFAULT_SYSTEMONE, baseUrl: `http://127.0.0.1:${serverPort(server)}` };
      await assert.rejects(
        createHttpSystemOneClient(settings)(
          { model: "kev", state: {}, questions: {} },
          { timeoutMs: 2000 },
        ),
        /HTTP 500/,
      );
    } finally {
      await closeServer(server);
    }
  });

  await test("http client gives up on a stalled endpoint", async () => {
    const server = createServer(() => {
      // Never respond.
    });
    await listen(server);
    try {
      const settings: SystemOneSettings = { ...DEFAULT_SYSTEMONE, baseUrl: `http://127.0.0.1:${serverPort(server)}` };
      await assert.rejects(
        createHttpSystemOneClient(settings)(
          { model: "kev", state: {}, questions: {} },
          { timeoutMs: 250 },
        ),
        /failed/,
      );
    } finally {
      await closeServer(server);
    }
  });

  await test("the model list only offers decision models", async () => {
    const server = createServer((_request: IncomingMessage, response: ServerResponse) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        data: [
          // llama-swap nests the modalities under `architecture`.
          { id: "kev", architecture: { output_modalities: ["decisions"] } },
          // Some builds only advertise the capability.
          { id: "laya", capabilities: { decisions: true } },
          // llama.cpp reports them at the top level.
          { id: "d3", output_modalities: ["decisions"] },
          { id: "qwen3.8-27b", architecture: { output_modalities: ["text"] } },
        ],
      }));
    });
    await listen(server);
    try {
      const settings: SystemOneSettings = { ...DEFAULT_SYSTEMONE, baseUrl: `http://127.0.0.1:${serverPort(server)}` };
      assert.deepEqual(await listSystemOneModels(settings), ["kev", "laya", "d3"]);
    } finally {
      await closeServer(server);
    }
  });

  await test("an unreachable endpoint reports a failed request", async () => {
    const settings: SystemOneSettings = { ...DEFAULT_SYSTEMONE, baseUrl: "http://127.0.0.1:1" };
    await assert.rejects(
      createHttpSystemOneClient(settings)(
        { model: "kev", state: {}, questions: {} },
        { timeoutMs: 1000 },
      ),
      /failed/,
    );
  });

  await test("/auto-approval model accepts a systemone ref and status shows the endpoint", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { default: piAutoApprovalExtension } = await import("../index.js");
    const dir = mkdtempSync(join(tmpdir(), "pi-auto-approval-systemone-"));
    const previousConfigPath = process.env.PI_AUTO_APPROVAL_CONFIG_PATH;
    process.env.PI_AUTO_APPROVAL_CONFIG_PATH = join(dir, "config.jsonc");
    try {
      const handlers = new Map<string, (args: string, context: ExtensionContextLike) => Promise<void> | void>();
      piAutoApprovalExtension({
        on: () => {},
        registerCommand: (name, definition) => {
          handlers.set(name, definition.handler);
        },
      });
      const notifications: string[] = [];
      const commandContext = ctx({ ui: { notify: (message: string) => notifications.push(message) } });
      const command = handlers.get("auto-approval");
      assert.ok(command);

      await command("model systemone", commandContext);
      assert.match(notifications.at(-1) ?? "", /needs a model id/);
      assert.equal(loadConfig(process.env.PI_AUTO_APPROVAL_CONFIG_PATH).config.classifierModel, null);

      await command("model systemone/kev", commandContext);
      assert.equal(loadConfig(process.env.PI_AUTO_APPROVAL_CONFIG_PATH).config.classifierModel, "systemone/kev");
      assert.equal(notifications.at(-1), "approval classifier model: systemone/kev");

      await command("status", commandContext);
      const status = notifications.at(-1) ?? "";
      assert.match(status, /approval classifier model: systemone\/kev/);
      assert.match(status, /systemone endpoint: http:\/\/127\.0\.0\.1:5800/);

      await command("model current", commandContext);
      assert.equal(loadConfig(process.env.PI_AUTO_APPROVAL_CONFIG_PATH).config.classifierModel, null);
      await command("status", commandContext);
      assert.doesNotMatch(notifications.at(-1) ?? "", /systemone endpoint:/);
    } finally {
      if (previousConfigPath === undefined) {
        delete process.env.PI_AUTO_APPROVAL_CONFIG_PATH;
      } else {
        process.env.PI_AUTO_APPROVAL_CONFIG_PATH = previousConfigPath;
      }
    }
  });

  if (failures.length) {
    console.error(`\n${failures.length} test(s) failed: ${failures.join(", ")}`);
    process.exitCode = 1;
  } else {
    console.log("\n[PASS] systemone backend");
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
