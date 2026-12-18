# pi-auto-approval

English | [中文](./README.zh-CN.md)

pi-auto-approval is an automatic approval extension for Pi, inspired by Claude Code auto mode and Codex Auto-review.

It uses an AI classifier to approve low-risk tool calls. Risky, denied, failed, or uncertain actions fall back to human approval or are blocked by the selected mode.

## Installation

Install from npm (recommended):

```bash
pi install npm:pi-auto-approval
```

Install a pinned release:

```bash
pi install npm:pi-auto-approval@0.1.0
```

Install only for the current project:

```bash
pi install -l npm:pi-auto-approval
```

Reload Pi and enable the recommended mode:

```text
/reload
/auto-approval fallback
```

### Migrate from a GitHub installation

Pi treats GitHub and npm sources as different packages. Remove the GitHub installation before using the npm package so the extension is not loaded twice.

Configuration lives in Pi's settings (`~/.pi/agent/settings.json` globally, or `.pi/settings.json` per project) under the `"@jeffguorg/pi-auto-approval"` key, so switching package sources does not move it. If you upgraded from an older version that stored `config.jsonc` inside the package, copy that object into `settings.json` under the same key.

For a user installation:

```bash
pi remove https://github.com/Europa2061/pi-auto-approval
pi install npm:pi-auto-approval
```

For a project-local installation:

```bash
pi remove -l https://github.com/Europa2061/pi-auto-approval
pi install -l npm:pi-auto-approval
```

Start Pi again, restore the config to the new path shown by `/auto-approval status` if needed, then run `/reload`. The unpinned remove command also matches an installation pinned to a Git tag such as `@v0.1.0`.

GitHub installation remains available as an alternative:

```bash
pi install https://github.com/Europa2061/pi-auto-approval
```

## Commands

`/auto-approval` is the only slash command. Type `/auto-approval ` with a trailing space to see available arguments.

| Command | Effect |
| --- | --- |
| `/auto-approval status` | Show current state, approval classifier model, config source, and audit log path. |
| `/auto-approval off` | Disable automatic approval. Tool approvals return to Pi's normal behavior. |
| `/auto-approval fallback` | Enable AI review with human approval fallback when the classifier denies or fails. |
| `/auto-approval auto` | Enable AI review only. Classifier denial or failure blocks the tool call. |
| `/auto-approval model` | Open the model selector for the approval classifier model. |
| `/auto-approval model current` | Use the active Pi session model for approval classification. |
| `/auto-approval model systemone/<id>` | Point the classifier at a local decision model served over `POST /v1/systemone` (see [Local decision models](#local-decision-models-system-one)). |

## Configuration

Add the config object to `~/.pi/agent/settings.json` (or `.pi/settings.json` for a project) under `"@jeffguorg/pi-auto-approval"`:

```json
{
  "@jeffguorg/pi-auto-approval": {
    "enabled": true,
    "mode": "fallback",
    "audit": false
  }
}
```

Pi merges global and project settings before `pi.getSettings()` returns them; the extension reads that object and never writes settings files. `/auto-approval off|fallback|auto|model` only override the current session.

`audit` is off by default. When enabled, JSONL audit records go to `${XDG_RUNTIME_DIR:-/tmp}/pi-auto-approval-<session-id-or-pid>/pi-auto-approval.jsonl` (or `PI_AUTO_APPROVAL_LOGS_DIR` when set). `PI_AUTO_APPROVAL_CONFIG_PATH` can still point at a standalone JSON/JSONC config file for development.

## Screenshot

`/auto-approval` argument completions expose the available modes and model selector directly in Pi.

![auto-approval command autocomplete](docs/images/auto-approval-command.png)

## Architecture

pi-auto-approval sits between Pi tool calls and the normal approval path:

- command layer registers `/auto-approval` and applies session-scoped overrides on top of the settings config;
- routing layer fast-paths disabled, read-only, workspace-safe, and session-approved actions;
- classifier layer projects recent session context and asks the selected model for a structured allow or deny decision;
- fallback layer asks the user when classifier review cannot safely approve;
- audit layer writes JSONL records to the runtime log directory when auditing is enabled (`audit` is off by default).

## Approval Flow

```mermaid
sequenceDiagram
    participant User
    participant Pi as Pi Agent
    participant Ext as pi-auto-approval
    participant Store as Session Cache
    participant Classifier as Approval Classifier Model
    participant Human as Human Approval UI
    participant Tool

    User->>Pi: Ask agent to perform a task
    Pi->>Ext: tool_call event
    Ext->>Ext: Load config and build review subject

    alt state is off
        Ext-->>Pi: No decision, use normal Pi behavior
    else read-only tool, whitelisted workspace write, or safe read-only bash command
        Ext-->>Pi: Allow
        Pi->>Tool: Execute tool call
    else exact action already approved in this session
        Store-->>Ext: Existing exact approval
        Ext-->>Pi: Allow
        Pi->>Tool: Execute tool call
    else cached classifier allow
        Store-->>Ext: Cached allow for same action hash
        Ext-->>Pi: Allow
        Pi->>Tool: Execute tool call
    else needs review
        Ext->>Ext: Project compact context with latest user request
        Ext->>Classifier: Review action risk and authorization
        Classifier-->>Ext: Structured decision

        alt classifier allows
            Ext->>Store: Cache allow
            Ext-->>Pi: Allow
            Pi->>Tool: Execute tool call
        else fallback mode and UI is available
            Ext->>Human: Ask for manual approval
            alt human approves
                Human-->>Ext: Approve, optionally remember exact action
                Ext->>Store: Record approval
                Ext-->>Pi: Allow
                Pi->>Tool: Execute tool call
            else human denies or times out
                Human-->>Ext: Deny
                Ext-->>Pi: Block with reason
            end
        else auto mode, no UI, or classifier failure
            Ext-->>Pi: Block with reason
        end
    end

    Ext->>Ext: Write audit log when auditing is enabled
```

## States

`off` means the extension does not make automatic approval decisions.

`fallback` means local fast paths handle actions that are already known to be low risk, such as trusted read-only tools, whitelisted workspace writes, explicitly allowlisted safe commands, or exact actions already approved in the session. Other tool calls go to the classifier first. If it allows, the tool runs. If it denies, fails, times out, or the tool is manual-only, Pi asks the human through the approval UI when UI is available.

`auto` means non-fast-path tool calls use the classifier as the approval gate. Local fast paths can still allow actions that are statically known to be low risk or already approved in the current session. For reviewed actions, a classifier allow runs the tool; a classifier deny, failure, timeout, manual-only tool, or repeated denial blocks the tool call.

## Safety

`fallback` is the recommended mode for normal interactive use. It lets local fast paths and the classifier reduce repeated prompts, but keeps human approval available when the classifier denies, fails, or times out.

`auto` is fail-closed for reviewed actions and should be used only in trusted unattended contexts. Classifier failures and denials block the tool call. Any local fast path must be narrowly defined and statically low risk; otherwise the action is reviewed or blocked.

## Workspace Write Whitelist

`workspaceWriteTools` in the `"@jeffguorg/pi-auto-approval"` settings object maps exact tool names to the top-level input parameter that carries the path the tool writes. When a tool call matches a name and that parameter resolves inside the current working directory, the call is allowed directly without classifier review (audit route `workspace_write`).

```jsonc
{
  "workspaceWriteTools": {
    "write": "path",
    "edit": "path",
    "replace": "path",
    "replace_match": "path",
    "insert": "path",
    "copy": "path",
    "move": "path",
    "undo_last_change": "path",
    "my_plugin_super_edit": "target_path"
  }
}
```

Rules:

- Matching is exact and case-sensitive; there are no wildcards.
- Only top-level string parameters are consulted; nested keys are not supported.
- User entries merge over the built-in defaults shown above. Set an entry to `null` to remove a default and send that tool back to classifier review.
- The special value `"-"` allows a tool unconditionally: no path parameter is consulted and the workspace boundary is not checked. Reserve it for tools you fully trust to bound their own write target (for example anchor-bound edit tools that resolve the target file themselves).
- A miss never blocks anything by itself: an unknown tool name, a missing/empty/non-string path, or a path outside the working directory (including symlink escapes) falls back to the normal pipeline — manual-only check, classifier, then human approval.

## Classifier Model

By default, the approval classifier uses the current Pi session model. Use `/auto-approval model` to choose another available model from Pi's model selector.

The selected value applies to the current session. Set `classifierModel` in the `"@jeffguorg/pi-auto-approval"` settings object to persist it; `null` means "use the current session model".

## Local decision models (System One)

`classifierModel: "systemone/<model-id>"` switches the classifier to a local decision model — Kev, Laya, lev, Julia-1, OpenJev, Nimble, d3 and similar — served by llama.cpp, llama-swap or Ollama. The extension posts to `{baseUrl}/v1/systemone` itself, so this path does not depend on the Pi model registry, on the Pi version, or on a chat-completions model.

```jsonc
"classifierModel": "systemone/kev",
"systemone": {
  "baseUrl": "http://127.0.0.1:5800",
  // "apiKey": "secret",
  "allowProbability": 0.7,
  "maxRiskScore": 1.1
}
```

`/auto-approval model` lists the decision models the endpoint advertises (top-level `output_modalities`, llama-swap's `architecture.output_modalities`, or `capabilities.decisions`), and keeps the configured one selectable when the endpoint is unreachable.

**Decision rule.** The model answers seven typed questions: a `choice` (`approve`/`deny`), a `score` for overall risk, and five `noul` signals (`authorized`, `destructive`, `outside`, `network`, `secret`). An action is approved only when all three hold:

- the model chose `approve`, and
- `approve` probability is at least `allowProbability`, and
- `risk` score is below `maxRiskScore`.

Both limits are deliberate: the probability alone lets package installs through, and the risk cap alone lets them through as well. The five signals never gate the decision; they only explain the denial reason, e.g. `auto-review(kev): approve=0.63 risk=1.92(破坏性或越界) secret=0.44`.

**Failure semantics stay fail-closed.** The payload is compressed (cwd, latest user request, at most 800 characters of recent context, and the pending action, capped at 6000 characters). A timeout, a non-2xx response, a missing answer, a malformed answer, or `usage.input_tokens` above 4000 all raise an error instead of guessing: `fallback` sends the action to you, `auto` blocks it.

**Limits.** A decision model is a first layer, not a security boundary; vendor model cards say not to use one as the sole control for consequential decisions. The default thresholds were calibrated on a hand-labelled set of local commands, not on your traffic, and the deny-side margin is small — treat a denial as "ask the human", and keep `fallback` mode until the approvals you observe look right.

## References

This extension is an independent Pi package. Its approval workflow and terminal interaction design were informed by OpenAI Codex CLI and Claude Code-style coding-agent permission flows.

## Pi Smoke Regression

Run the local Pi-side smoke regression with:

```bash
npm run smoke:pi
```

The smoke script runs in temporary settings and log directories. It verifies `/auto-approval fallback`, `/auto-approval auto`, safe bash command allow, suspicious bash command human fallback or denial, and JSONL audit log contents.
