# pi-auto-approval

[English](./README.md) | 中文

pi-auto-approval 是一个为 Pi 开发的自动审批扩展，参考了 Claude Code auto mode 和 Codex Auto-review 的思路。

当 Pi agent 请求执行工具调用时，扩展会用 AI 分类器判断能否安全放行。低风险动作会自动批准；高风险、拒绝、失败或不确定的动作，会按当前模式回退到人工审批或直接阻止。

## 安装

推荐从 npm 安装：

```bash
pi install npm:pi-auto-approval
```

安装固定版本：

```bash
pi install npm:pi-auto-approval@0.1.0
```

只安装到当前项目：

```bash
pi install -l npm:pi-auto-approval
```

重新加载 Pi 并启用推荐模式：

```text
/reload
/auto-approval fallback
```

### 从 GitHub 安装迁移到 npm

Pi 会把 GitHub 和 npm 来源视为两个不同的包。使用 npm 包前，请先移除 GitHub 安装，避免扩展被重复加载。

配置保存在 Pi 设置文件（全局 `~/.pi/agent/settings.json`，项目级 `.pi/settings.json`）的 `"@jeffguorg/pi-auto-approval"` 键下，更换安装来源时不会移动。如果你是从把 `config.jsonc` 存在包内的旧版本升级，请把那个对象复制到 `settings.json` 的同名键下。

用户级安装迁移：

```bash
pi remove https://github.com/Europa2061/pi-auto-approval
pi install npm:pi-auto-approval
```

当前项目安装迁移：

```bash
pi remove -l https://github.com/Europa2061/pi-auto-approval
pi install -l npm:pi-auto-approval
```

重新启动 Pi。需要时，将备份配置恢复到 `/auto-approval status` 显示的新路径，然后运行 `/reload`。即使原来安装的是 `@v0.1.0` 这类固定 Git 标签，也可以使用上面不带标签的移除命令。

仍然可以选择从 GitHub 安装：

```bash
pi install https://github.com/Europa2061/pi-auto-approval
```

## 命令

`/auto-approval` 是唯一的斜杠命令。输入带尾随空格的 `/auto-approval ` 可以查看可用参数。

| 命令 | 效果 |
| --- | --- |
| `/auto-approval status` | 显示当前状态、审批分类器模型、配置来源和审计日志路径。 |
| `/auto-approval off` | 关闭自动审批。工具审批回到 Pi 的默认行为。 |
| `/auto-approval fallback` | 开启 AI 审批；当分类器拒绝或失败时，回退到人工审批。 |
| `/auto-approval auto` | 只使用 AI 审批。分类器拒绝或失败时直接阻止工具调用。 |
| `/auto-approval model` | 打开审批分类器模型选择器。 |
| `/auto-approval model current` | 使用当前 Pi 会话模型作为审批分类器模型。 |
| `/auto-approval model systemone/<id>` | 让分类器改用 `POST /v1/systemone` 服务的本地决策模型（见[本地决策模型](#本地决策模型system-one)）。 |

## 配置

把配置对象放在 `~/.pi/agent/settings.json`（项目级可用 `.pi/settings.json`）的 `"@jeffguorg/pi-auto-approval"` 键下：

```json
{
  "@jeffguorg/pi-auto-approval": {
    "enabled": true,
    "mode": "fallback",
    "audit": false
  }
}
```

Pi 会先合并全局和项目设置再由 `pi.getSettings()` 返回；扩展只读取这个对象，不会写设置文件。`/auto-approval off|fallback|auto|model` 只对当前会话生效。

`audit` 默认关闭。开启后，JSONL 审计记录写入 `${XDG_RUNTIME_DIR:-/tmp}/pi-auto-approval-<session-id-or-pid>/pi-auto-approval.jsonl`（设置了 `PI_AUTO_APPROVAL_LOGS_DIR` 时用该目录）。开发时仍可用 `PI_AUTO_APPROVAL_CONFIG_PATH` 指向独立的 JSON/JSONC 配置文件。

## 截图

`/auto-approval` 参数补全会直接在 Pi 中展示可用模式和模型选择入口。

![auto-approval 命令补全](docs/images/auto-approval-command.png)

## 架构

pi-auto-approval 位于 Pi 工具调用和默认审批路径之间：

- 命令层注册 `/auto-approval`，在设置配置之上应用会话级覆盖；
- 路由层快速处理关闭、只读、工作区安全、会话已批准等动作；
- 分类器层投影最近会话上下文，并让选定模型返回结构化允许或拒绝决策；
- 兜底层在分类器无法安全放行时请求人工审批；
- 审计层在启用审计时把 JSONL 记录写入运行时日志目录（`audit` 默认关闭）。

## 审批流程

```mermaid
sequenceDiagram
    participant User as 用户
    participant Pi as Pi Agent
    participant Ext as pi-auto-approval
    participant Store as 会话缓存
    participant Classifier as 审批分类器模型
    participant Human as 人工审批 UI
    participant Tool as 工具

    User->>Pi: 要求 agent 执行任务
    Pi->>Ext: tool_call 事件
    Ext->>Ext: 加载配置并构建审批对象

    alt 状态为 off
        Ext-->>Pi: 不做决策，使用 Pi 默认行为
    else 只读工具、白名单内的工作区写入或安全只读 bash 命令
        Ext-->>Pi: 放行
        Pi->>Tool: 执行工具调用
    else 当前会话已精确批准同一动作
        Store-->>Ext: 返回已有精确批准
        Ext-->>Pi: 放行
        Pi->>Tool: 执行工具调用
    else 命中分类器放行缓存
        Store-->>Ext: 返回同一 action hash 的缓存放行结果
        Ext-->>Pi: 放行
        Pi->>Tool: 执行工具调用
    else 需要审批
        Ext->>Ext: 投影精简上下文，包含最近一条用户请求
        Ext->>Classifier: 审查动作风险和用户授权
        Classifier-->>Ext: 返回结构化决策

        alt 分类器允许
            Ext->>Store: 缓存放行结果
            Ext-->>Pi: 放行
            Pi->>Tool: 执行工具调用
        else fallback 模式且 UI 可用
            Ext->>Human: 请求人工审批
            alt 人工批准
                Human-->>Ext: 批准，可选择记住精确动作
                Ext->>Store: 记录批准
                Ext-->>Pi: 放行
                Pi->>Tool: 执行工具调用
            else 人工拒绝或超时
                Human-->>Ext: 拒绝
                Ext-->>Pi: 阻止并返回原因
            end
        else auto 模式、无 UI 或分类器失败
            Ext-->>Pi: 阻止并返回原因
        end
    end

    Ext->>Ext: 审计开启时写入审计日志
```

## 状态

`off` 表示扩展不做自动审批决策。

`fallback` 表示本地 fast path 会先处理已知低风险动作，例如可信只读工具、白名单内的工作区写入、显式 allowlist 的安全命令，或当前会话中已批准过的精确动作。其他工具调用会先交给分类器审批。如果分类器允许，工具会执行。如果分类器拒绝、失败、超时，或工具必须人工审批，并且 UI 可用，Pi 会通过审批 UI 询问人工确认。

`auto` 表示非 fast-path 工具调用由分类器作为审批关口。本地 fast path 仍然可以允许静态可证明低风险或当前会话已批准的动作。对于进入审批的动作，分类器允许时工具执行；分类器拒绝、失败、超时、工具必须人工审批，或连续拒绝过多时，工具调用会被阻止。

## 安全提示

普通交互使用推荐 `fallback`。它通过本地 fast path 和分类器减少重复确认，但分类器拒绝、失败或超时时仍会保留人工审批兜底。

`auto` 对进入审批的动作是失败即拒绝模式，只建议在可信的无人值守场景中使用。分类器失败或拒绝都会阻止工具调用。任何本地 fast path 都必须保持窄范围，并且能静态证明低风险；否则动作必须进入审批或被阻止。

## 工作区写入白名单

`"@jeffguorg/pi-auto-approval"` 设置对象中的 `workspaceWriteTools` 把精确的工具名映射到该工具输入顶层的写路径参数名。工具调用的名字命中且该参数解析后位于当前工作目录内时，直接放行、不经过分类器（审计路由为 `workspace_write`）。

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

规则：

- 精确匹配、区分大小写，不支持通配符。
- 只读取输入顶层的字符串参数，不支持嵌套键。
- 用户条目在上述内置默认项之上合并；把某项设为 `null` 可移除该默认项，让该工具回到分类器审查。
- 特殊值 `"-"` 表示无条件放行该工具：不检查 path 参数，也不检查工作区边界。只给你完全信任其自身会限定写入目标的工具使用（例如自行从锚点解析目标文件的编辑工具）。
- 未命中本身绝不阻断任何调用：工具名未知、路径缺失/为空/非字符串、或路径在工作目录之外（含符号链接逃逸），一律回落常规管线——manual-only 检查、分类器、再到人工审批。

## 分类器模型

默认情况下，审批分类器使用当前 Pi 会话模型。使用 `/auto-approval model` 可以从 Pi 的模型选择器中选择另一个可用模型。

选中的值只对当前会话生效。要在 `"@jeffguorg/pi-auto-approval"` 设置对象中设置 `classifierModel` 才能持久化；`null` 表示“使用当前会话模型”。

## 本地决策模型（System One）

`classifierModel: "systemone/<model-id>"` 会把分类器切换到本地决策模型——Kev、Laya、lev、Julia-1、OpenJev、Nimble、d3 等——由 llama.cpp、llama-swap 或 Ollama 提供服务。扩展自己直接请求 `{baseUrl}/v1/systemone`，因此这条路径不依赖 Pi 的 model registry、Pi 版本，也不依赖任何 chat-completions 模型。

```jsonc
"classifierModel": "systemone/kev",
"systemone": {
  "baseUrl": "http://127.0.0.1:5800",
  // "apiKey": "secret",
  "allowProbability": 0.7,
  "maxRiskScore": 1.1
}
```

`/auto-approval model` 会列出端点自己声明的决策模型（顶层 `output_modalities`、llama-swap 的 `architecture.output_modalities`，或 `capabilities.decisions`）；端点连不上时也会保留当前配置的那一项，方便回切。

**判定规则。** 模型回答 7 个带类型的问题：一个 `choice`（`approve`/`deny`）、一个整体风险的 `score`，以及 5 个 `noul` 旁证（`authorized`、`destructive`、`outside`、`network`、`secret`）。只有三条同时满足才放行：

- 模型选择 `approve`，且
- `approve` 概率不低于 `allowProbability`，且
- `risk` 分数低于 `maxRiskScore`。

两个上限都是必要的：只看概率会放行 `npm install`，只看风险上限同样会放行它。5 个旁证从不参与判定，只用于解释拒绝理由，例如 `auto-review(kev): approve=0.63 risk=1.92(破坏性或越界) secret=0.44`。

**失败语义保持 fail-closed。** 发送前会压缩 payload（cwd、最近用户请求、最多 800 字符的近期上下文、待执行动作，总长上限 6000 字符）。超时、非 2xx、缺少答案、答案格式错误、或 `usage.input_tokens` 超过 4000，都会抛错而不是猜一个结果：`fallback` 模式交给你判断，`auto` 模式直接阻断。

**边界。** 决策模型只是第一层，不是安全边界；厂商模型卡明确不建议把它当作重大决策的唯一控制手段。默认阈值来自我手写标注的一组本地命令，而不是你的真实流量，且拒绝侧余量很小——把拒绝当成“交给人看”，并先停留在 `fallback` 模式，观察一段时间再考虑 `auto`。

## 参考来源

本扩展是独立的 Pi package。审批工作流和终端交互设计参考了 OpenAI Codex CLI 以及 Claude Code 风格的 coding-agent 权限流程。

## Pi Smoke 回归测试

运行本地 Pi 侧 smoke 回归测试：

```bash
npm run smoke:pi
```

该脚本会在临时设置和日志目录中运行，验证 `/auto-approval fallback`、`/auto-approval auto`、安全 bash 命令放行、可疑 bash 命令的人工兜底或拒绝，以及 JSONL 审计日志内容。
