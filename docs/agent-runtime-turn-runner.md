# 统一 turn-runner 设计（H1）+ H7 删除记录：预算 / 错误反馈 / trace 三处的契约与迁移边界

> **H7 更正（2026-12-07，captain 裁决 F3）**：本文档原名「统一 turn-runner 设计」，把
> `server/src/agent/runtime/turn-runner.ts`（`runTurn` 单轮执行骨架）写成了承载 H3 的核心。
> **这份骨架零生产调用者，已于 H7 整体删除**，§3 已按事实更正：
> **H3 实际复用的是 `agent-loop.ts` 的 `runAgent` 工具循环**，本设计真正留下来的是三个零件模块
> —— `turn-budget.ts`（预算单源）、`turn-issue.ts`（带 message 的失败反馈）、`trace-sink.ts`（只写不读的 trace），
> 外加词汇表 `turn-stop-reasons.ts`。删除理由与测试抢救过程见 §3.6。

> 状态：设计稿（本轮只产出文档，**未改任何 .ts/.cjs/.json**）。
> 适用链路：`app-assistant`、`store-setup`、`workspace`、`frontend-reconstruct`（DSL）、`frontend-reconstruct` 的 `code-turn`（新链路）。
> 上游方案：`.codeartsdoer/plans/frontend-code-edit/plan.md`；契约说明：`docs/frontend-code-edit.md`、`docs/agent-runtime.md`。
> 所有 `文件:行号` 都可在当前工作区源码点到；引用片段为源码原文（简体中文/英文标点保持原样）。

---

## 引子：一次真实失败的解剖

**事故**：`.npm-logs/start-all/server-20261206-213554.out.log`，`runId=frun-f6017c34-eede-414b-a246-d2a613c6c278`、`requestId=req_0970b9a3cd47239f79596364`。

| 日志行 | 事件 | 事实 |
| --- | --- | --- |
| `:5464` | `event=run_start` | `maxModelCalls=8 maxToolCalls=16 maxWallClockMs=120000 toolCount=4` |
| `:5473` | `event=tool_call … step=3 … tool=propose_frontend_draft ok=false errorCode=TOOL_ARGUMENTS_INVALID` | 第 3 步工具参数被 JSON Schema 拦下（`inputBytes=3182`、`outputBytes=145`） |
| `:5476 / :5480 / :5484 / :5488 / :5492` | `event=frontend_tool_rejected … code=FRONTEND_RESPONSE_INVALID path=$.draft issueCount=1`（step=4,5,6,7,8） | **连续 5 次同一处同一条 issue** |
| `:5494` | `event=run_end … status=limit_reached stopReason=max_model_calls modelCalls=8 toolCalls=8 latencyMs=77142 replyCharacters=0` | 预算烧光，没有产出 |
| （紧随其后） | `frontend reconstruct rejected … code=FRONTEND_MODEL_CALL_LIMIT` → `status=429 code=FRONTEND_MODEL_CALL_LIMIT` | 对外 429 |

**根因不是模型笨，而是回灌信息太少**：DSL 门禁把错误压成 `[{path, code}]`，模型拿不到「错在哪、要怎么改」，于是每轮只能盲改同一个位置（`frontend-reconstruct/tools.ts:172-180`）：

```ts
export function gateIssuesFromError(error: unknown): FrontendRepairIssue[] {
  if (error instanceof FrontendReconstructError) {
    const rawPath = typeof error.details?.path === 'string' && isFrontendRepairPath(error.details.path)
      ? error.details.path
      : '$.draft';
    return [{ path: rawPath, code: repairIssueCodeFromError(error, rawPath) }];
  }
  return [{ path: '$.draft', code: FRONTEND_DRAFT_ERROR_CODES.schema }];
}
```

对照：runtime 自己的参数校验 issue **是带 message 的**（`server/src/agent/runtime/json-schema.ts:50-53`）：

```ts
export interface JsonSchemaIssue {
  path: string;
  message: string;
```

也就是说「带 message 的 issue」在本仓库已有先例，缺的只是把它统一成**所有链路都必须遵守**的契约。本轮 H1 只定义这条契约、预算表与 trace sink 的边界，代码在 H2/H3 落地。

---

## 1. 现状对比表（4 条既有链路 + 1 条新链路）

### 1.1 ① 模型 / 工具预算：来源与数值

| 链路 | 预算来源（锚点） | 实际数值 | env 可调？ |
| --- | --- | --- | --- |
| `app-assistant` | `server/src/agent/app-assistant/service.ts:160-165` 传 `limits`，默认值来自 `server/src/agent/app-assistant/types.ts:54-58` | `maxModelCalls 6`、`maxToolCalls 12`、`maxWallClockMs 60_000`、`maxReplyCharacters 500`（`APP_ASSISTANT_LIMITS.maxReplyChars`） | 能，但**只能调低**：`service.ts:252-256`（`readLimit`，`:256` 为 `return Math.min(value, contractLimit);`） |
| `store-setup` | `server/src/agent/store-setup/store-setup.service.ts:148-152` | `maxModelCalls 6`、`maxToolCalls 12`、`maxWallClockMs 60_000` —— **数字就地写在 service 里**，没有契约常量 | 能，`this.readInt('AGENT_RUN_MAX_STEPS', 6)` 等，无「只能调低」保护 |
| `workspace` | 契约 JSON `contracts/workspace-agent.v1.json` 的 `limits`；校验在 `server/src/agent/workspace/workspace-agent.contract.ts:53-73`；透传在 `workspace-agent.service.ts:242-252` | `maxModelCalls 8`、`maxToolCalls 16`、`maxWallClockMs 120000`、`maxParallelToolCalls 4`、`maxReplyCharacters 4000`、`maxToolResultBytes 16384`、`toolTimeoutMs 15000`、`modelMaxAttempts 2`、`modelRetryBackoffMs 300` | 不能（契约文件，改要 `--write`/`--check`）；且契约值超过 runtime 硬上限直接 fail：`workspace-agent.contract.ts:66` `if (limits.maxModelCalls > 12) fail('maxModelCalls 不得超过 runtime 硬上限 12');` |
| `frontend-reconstruct`（DSL） | 契约 `server/src/agent/frontend-reconstruct/contract.generated.ts:84-87`（`maxModelCalls: 8`、`maxToolCalls: 16`、`maxWallClockMs: 120000`、`maxTraceToolCalls: 16`）；service 侧 `service.ts:318-320` | 契约值 + **service 里另写死**：`maxParallelToolCalls: 2`、`maxReplyCharacters: 2_000`、`maxToolResultBytes: 24 * 1024`、`modelMaxAttempts: 2`、`modelRetryBackoffMs: 300`、`toolTimeoutMs: 10_000`（`service.ts:321-326`） | 前三个能用 `readInt` 在 `[1, 契约值]` 内下调（`service.ts:505-509`），其余 6 个硬编码 |
| `code-turn`（新，**不走 runAgent**） | `server/src/agent/frontend-reconstruct/code-turn.service.ts:47-54` 自管常量 | `CODE_TURN_MODEL_MAX_TOKENS = 6_000`、`CODE_TURN_DEFAULT_TIMEOUT_MS = 120_000`、`CODE_TURN_MAX_TIMEOUT_MS = 180_000`、`CODE_TURN_MIN_TIMEOUT_MS = 90_000`、`CODE_TURN_MODEL_ATTEMPTS = 2` | 只有 `CODE_TURN_MAX_TOKENS` 可调（`code-turn.service.ts:216`），墙钟走 `readTimeoutMs()` |

runtime 侧的统一兜底在 `server/src/agent/runtime/agent-loop.ts:63-73`（默认值）与 `:148-195`（clamp）：`maxModelCalls` 默认 6、clamp `1..12`（`:150`）；`maxToolCalls` 默认 12、clamp `1..50`（`:151`）；`maxWallClockMs` clamp `1_000..300_000`（`:152-157`）。

> **结论（H2 的约束来源）**：同一类数字现在散落在 5 处（契约 JSON、两份 generated、2 个 service 的字面量、code-turn 自己的常量）。这就是要收成「一份预算表」的直接理由。

### 1.2 ② stopReason 集合

| 链路 | 集合定义（锚点） | 取值 | 对外如何校验 |
| --- | --- | --- | --- |
| `app-assistant` | `server/src/agent/app-assistant/types.ts:34-42` | `final_answer`、`empty_reply`、`max_model_calls`、`max_tool_calls`、`loop_detected`、`time_limit`、`aborted` | 响应自检按白名单：`app-assistant/schema.ts:94` `const TRACE_ALLOWED_KEYS = ['modelCalls', 'toolCalls', 'stopReason', 'degraded'] as const;`，枚举校验在 `:1332-1335` |
| `store-setup` | 直接用 runtime 类型：`server/src/agent/store-setup/store-setup.types.ts:38` `stopReason: AgentStopReason;` | runtime 的 8 个（见下行） | **无独立白名单**，原样透传（`store-setup.service.ts:187-192`） |
| `workspace` | `workspace-agent.types.ts:109 / :126` 都是 `stopReason: string;` | runtime 8 个，透传（`workspace-agent.service.ts:295-300`） | 无白名单 |
| `frontend-reconstruct`（DSL） | 契约 `contract.generated.ts:36`：`["final_answer", "model_error", "needs_input", "rejected", "max_model_calls", "max_tool_calls", "loop_detected", "time_limit", "aborted"]` | runtime 8 个 + 业务 2 个（`needs_input`、`rejected`） | 有映射 + 校验：`service.ts:463-477` `mapStopReason`（needs_input/rejected 分流），schema 侧 `frontend-reconstruct/schema.ts:1792` `stopReason: assertEnum(trace.stopReason, FRONTEND_STOP_REASONS, '$.trace.stopReason', code),` |
| `code-turn`（新） | 不用 stopReason，用 `outcome`：`code-edit-schema.ts:64` `export const CODE_TURN_ERROR_CODES = FRONTEND_CODE_EDIT_TURN_ERROR_CODES;` | 200 `proposal`；422 `CODE_EDIT_*`；502 `CODE_TURN_MODEL_TRUNCATED` / `CODE_TURN_TIME_LIMIT` / `CODE_TURN_MODEL_UNAVAILABLE`；499 `CODE_TURN_ABORTED` | 响应自查 `assertCodeTurnResponseForWire(response)`（`code-turn.service.ts:183`） |

runtime 权威集合在 `agent-loop.ts:77-85`：

```ts
export type AgentStopReason =
  | 'final_answer'
  | 'empty_reply'
  | 'model_error'
  | 'max_model_calls'
  | 'max_tool_calls'
  | 'loop_detected'
  | 'time_limit'
  | 'aborted';
```

### 1.3 ③ 失败如何回灌给模型（字段 / 是否含 message）

| 链路 | 回灌通道（锚点） | 字段 | 含 message？ |
| --- | --- | --- | --- |
| runtime 通用 | `server/src/agent/runtime/tool-executor.ts:522-546` `serializeError` | `{ok:false, error:{code, message, details?}}`，`message` 截断到 `MAX_ERROR_MESSAGE_CHARS = 300`（`:39`） | **含** |
| runtime 参数校验 | `tool-executor.ts:196-203` | `error.details.issues`（`JsonSchemaIssue[]`，最多 `MAX_VALIDATION_ISSUES_IN_RESULT = 10`，`:40`） | **含**（每条 `{path, message}`） |
| `app-assistant` | 工具抛 `AgentToolError(code, message)`：`app-assistant/tools.ts:198-199` `function toolFailure(result: { code: string; message: string }): never {` | 经 runtime 序列化成上面那三键 | **含** |
| `store-setup` | 工具**不抛错**，直接把权威快照当结果返回：`store-setup.tools.ts:144-152`（`draft` / `readyForReview` / `missingFields` / `errors` / `nextQuestion`） | `FieldError { field, code, message }`（`server/src/agent/agent.types.ts:77-81`） | **含** |
| `workspace` | 桌面 RPC 失败带 issues → 工具转 `AgentToolError(code, safeMessage(result.message), { retryable: false })`（`workspace-agent.tools.ts:43`） | `WorkspaceRpcFailure.issues`（`workspace-agent.types.ts:148-156`）：`{ code, severity?, file?, line?, column?, message, source? }` | **含** |
| `frontend-reconstruct`（DSL） | `frontend-reconstruct/tools.ts:131-157` `toToolError` → `new AgentToolError(error.code, error.message, { retryable: error.retryable, details })` | 外层有 message；但**结构化 issue 只有两个键**：`tools.ts:172-180` → `{ path, code }`；code 由 `repairIssueCodeFromError`（`tools.ts:160-170`）从路径正则猜出来 | **两条通道不一致：issue 无 message（事故根因）** |
| `code-turn`（新） | 由**桌面**把 issues 灌回下一轮请求；服务端只解析不产出：`code-edit-schema.ts:449-476` `parseIssues` | `{ code, path \| null, message \| null }`，`message` 上限 `maxIssueMessageChars: 240`（`code-edit-contract.generated.ts:56`） | **含**（但服务端自己返回 422/502 时只有 code；`AgentExceptionFilter` 仅对 `FRONTEND_MODEL_RESPONSE_INVALID` 透传 `details.reason`） |

repair 轮次的硬上限在契约里：`contract.generated.ts:82-83` `maxRepairRounds: 2,` / `maxRepairIssues: 8,`，状态机入口 `frontend-reconstruct/state.ts:24` 与 `:177-184`（`FRONTEND_REPAIR_LIMIT_EXCEEDED`）。

### 1.4 ④ trace 落点（内存 / 日志 / 文件）

| 链路 | 内存 | 日志 | 文件 |
| --- | --- | --- | --- |
| runtime | `AgentRunResult{steps, toolCalls, usage, modelCalls, latencyMs, truncated, degraded}`（`agent-loop.ts:101-117`）、`AgentStepTrace`（`agent-loop.ts:87-99`） | 结构化事件 `run_start`（`:250-257`）、`model_call`（`:328-339`）、`run_end`（`:449-461`）经 `AgentLogSink` 输出；sink 实现 `server/src/agent/agent-runtime.logger.ts:10-38`（只折叠标量） | **无**（除 npm 层重定向到 `.npm-logs/**`，非应用行为） |
| `app-assistant` | `result` → 响应 `trace`（`app-assistant/service.ts:212-217`） | `createAgentLogSink(this.logger)`（`service.ts:128`）+ 汇总行（`:244-246`） | 无 |
| `store-setup` | 响应 `trace`（`store-setup.service.ts:187-192`） | `logSink`（`service.ts:125`）+ 汇总行（`:174-176`） | 无 |
| `workspace` | 响应 `trace`（`workspace-agent.service.ts:295-300`） | 只用自己的汇总行（`:283-287`）；**runAgent 调用未传 `logger`**（`:236-263` 无该字段）→ runtime 事件走 `NOOP_AGENT_LOGGER`（`agent-loop.ts:200`） | 无 |
| `frontend-reconstruct`（DSL） | `buildTrace`（`service.ts:430-461`），工具名过白名单（未知工具名不入 trace） | `logSink`（`service.ts:230`）+ 白名单投影 `sanitizeFrontendLogDetails`（`frontend-reconstruct/errors.ts:193-213`） | 无 |
| `code-turn`（新） | 响应 `trace {modelCalls: 1, attempts, finishReason, truncated, degraded}`（`code-turn.service.ts:166-172`） | 单行汇总（`code-turn.service.ts:190-192`） | 无 |

> **结论**：今天所有链路的 trace 都止步于「进程 stdout 一行文本」。没有结构化文件 sink，也没有「路径安全」的写盘约定 —— 这是 H2 要补的第三件事（**默认关闭**）。

---

## 2. 「带 message 的 issue」统一 schema

### 2.1 类型

```ts
/** 统一 issue：服务端把失败讲清楚，模型才有机会一次改对。 */
export interface TurnIssue {
  /** 定位：JSON Pointer（`$.draft.pages[0]...`）或工程相对 POSIX 路径（`src/pages/home/index.wxml`）。 */
  path: string;
  /** 契约稳定码，必须来自生成物 pattern：`^[A-Z][A-Z0-9_]{2,63}$`。 */
  code: string;
  /** 给模型看的中文一句话：错在哪 + 怎么改。是本次修复的核心信息。 */
  message: string;
  /** 可选：一行「正确写法」示例（不得贴候选源码全文）。 */
  hint?: string;
  /** 可选：优先级，沿用 workspace RpcFailure 的取值。 */
  severity?: 'low' | 'medium' | 'high';
}
```

字段来源与约束（都能点到）：

| 字段 | 取值/格式 | 上限 | 依据 |
| --- | --- | --- | --- |
| `code` | 大写契约码 | 2–63 字符 | `server/src/agent/frontend-reconstruct/code-edit-contract.generated.ts:123` `new RegExp("^[A-Z][A-Z0-9_]{2,63}$")`；DSL 侧码表 `contract.generated.ts:39` `FRONTEND_REPAIR_ISSUE_CODES` |
| `path` | JSON Pointer 或工程相对路径 | `maxPathChars` | `code-edit-schema.ts:461-471`（拒绝对路径/反斜杠/`.`·`..` 段） |
| `message` | **简体中文**，给模型读；句式「哪里错 + 为什么 + 怎么改」 | **240 字符** | 现有上限：`code-edit-contract.generated.ts:56` `maxIssueMessageChars: 240`；workspace 契约 `maxRepairIssueMessageChars: 200`；runtime `MAX_ERROR_MESSAGE_CHARS = 300`（`tool-executor.ts:39`）。**统一取 240，surface 只能更小** |
| `hint` | 中文或极短代码片段 | **120 字符** | 新字段；与 `message` 合计 ≤ 360，避免把预算烧在提示上 |
| `severity` | `low\|medium\|high` | — | 沿用 `workspace-agent.types.ts:150` `severity?: 'low' \| 'medium' \| 'high';` |
| 条数 | 一次回灌 | **≤ 8** | `contract.generated.ts:83` `maxRepairIssues: 8`、`workspace-agent.v1.json` `limits.maxRepairIssues: 8`；code-edit 侧 `maxIssues: 16`（`code-edit-contract.generated.ts:52`）为**入参**上限，产出侧仍取 8 |

### 2.2 绝不许进 `message` / `hint` 的信息

1. **绝对路径**：盘符（`C:\`）、`/Users/…`、`/home/…`、仓库根、`<userData>` 真身 —— 只允许工程相对 POSIX 路径。
2. **密钥类**：API key、token、cookie、`DEEPSEEK_API_KEY` 值、AppSecret、任何 `.env` 内容。
3. **图片正文**：base64 / `data:image/...;base64,` 前缀（含参考图与任何快照）。
4. **完整源码 / prompt**：不得贴整份文件、整份候选正文、系统提示词片段、用户原话全文；要点到「第几行 + 哪个标签/属性」。
5. **上游细节**：DeepSeek 原始响应体、HTTP 头、堆栈、内部 URL、requestId 之外的内部 id。
6. **可推断的隐私**：门店真实经营数据（金额/订单/手机号）不得出现在 issue 文本里，只允许字段名。

实现约束：issue 文本必须过与 `sanitizeFrontendLogDetails`（`frontend-reconstruct/errors.ts:193-213`）同源的**白名单投影**后才允许进入 tool 结果/下一个请求；不通过就降级成「该位置不符合契约，请按字段名自查」这类零信息泄漏文案。

### 2.3 三个真实迁移样例

**(a) DSL 门禁 issue（当前只有 code，`tools.ts:172-180`）**

```json
// 现在
{ "path": "$.draft.pages[0].regions[2].componentId", "code": "DRAFT_UNKNOWN_COMPONENT" }
// 迁移后
{
  "path": "$.draft.pages[0].regions[2].componentId",
  "code": "DRAFT_UNKNOWN_COMPONENT",
  "message": "这个区块引用的组件不在本页 usingComponents 声明里，P2 物化会直接拒绝；请改成候选清单里已注册的组件，或改用插槽。",
  "hint": "<product-card product=\"{{item}}\" quantity=\"{{qty}}\" bind:add=\"onProductAdd\" />",
  "severity": "high"
}
```
（码值来自 `FRONTEND_REPAIR_ISSUE_CODES`；提示里的组件名必须是当前 facts 里真实存在的，不得硬编码清单。）

**(b) `DRY_RUN` 类（桌面 dry-run 编译失败回灌）**

```json
// 现在
{ "path": "src/pages/menu/index.wxml", "code": "DRY_RUN_FAILED" }
// 迁移后
{
  "path": "src/pages/menu/index.wxml",
  "code": "DRY_RUN_FAILED",
  "message": "dryRun 编译没过：第 12 行附近的 view 标签没有闭合，导致后续节点被吞掉；请补齐闭合标签后只重发这一个文件。",
  "hint": "<view class=\"menu__row\">…</view>",
  "severity": "high"
}
```
（`DRY_RUN_FAILED` 属 `FRONTEND_REPAIR_ISSUE_CODES`；harness 侧只把「行号 + 标签名」翻成中文，不贴整份文件。）

**(c) `RUNTIME` / 内容红线类（code-turn 回灌）**

```json
// 现在
{ "code": "CODE_EDIT_FORBIDDEN_CONTENT", "path": "src/pages/home/index.wxss", "message": null }
// 迁移后
{
  "code": "CODE_EDIT_FORBIDDEN_CONTENT",
  "path": "src/pages/home/index.wxss",
  "message": "命中禁用内容：背景用了外链图片 URL。改成项目内已有图片或纯色/渐变占位。",
  "hint": "background: linear-gradient(180deg, #d21 0%, #810 100%);",
  "severity": "medium"
}
```
（码必须来自 `FRONTEND_CODE_EDIT_ISSUE_CODES`；`message` 上限 240 见 §2.1。）

> 注意：3 个样例都遵守「message 写怎么改，不写渲染结果」——服务端看不到渲染结果（§6.2）。

---

## 3. 三处单点实现的落点（H2 落地，H7 更正）

本节记录「预算 / 失败反馈 / trace 各只有一处实现」落地到哪几个文件。H1 当时设想的是一个
`turn-runner.ts` 执行骨架来承载它；**H2 交付后 H3 并没有用它**（H3 走的是 `runAgent` 工具循环），
H7 因此把它整体删除。下面是更正后的事实。

### 3.1 与现有 `runAgent` 的关系：**不新增执行骨架，`agent-loop.ts` 一行不改**

**结论（更正后）**：`agent-loop.ts` 一行不改；`code-turn` 等链路一律复用既有
`runAgent()` 工具循环，本设计只提供它周围的三个零件模块（§3.2 / §3.3 / §3.4）。

理由（H1 的三条判断里，第 1、3 条与事实相符，第 2 条被 H3 推翻）：

1. `agent-loop.ts` 已 677 行、被 4 条上线链路共享；硬要求是「这 4 条链对外行为零变化」，任何在它内部的「等价重构」都要靠 34 + 17 + 10 + 206 条既有测试兜住回归，收益（少一个文件）远小于风险。**这条成立，H7 之后仍然成立。**
2. ~~`code-turn` 的执行模型不是 loop：单次调用、零工具、输出是 JSON 提案~~ —— **这条判断被 H3 推翻**：`code-turn` 在 H3 里真的需要工具循环（7 个只读契约工具，让模型自查「我们到底有什么」），而 `runAgent` 的 `tools/toolCalls` 天然支持它；`stopReason` 里 `max_tool_calls`/`loop_detected` 不是污染，而是**需要**的语义（同一工具同一参数第 3 次就该判原地打转）。
3. 反向依赖成立：链路侧可以直接复用 runtime 的既有零件（`ChatModel`、`AgentModelError`、`AgentAbortedError`、`AgentStepTrace`、`ToolExecutor`、`resolveAgentRunLimits` 的 clamp），**不复制**任何错误分类逻辑。

结论落到代码：`agent-loop.ts` 至今零改动；新增的三个模块都是**被 `runAgent` 的外围调用方消费**的纯零件，
不反过来接管循环。

### 3.2 单一配置源：`server/src/agent/runtime/turn-budget.ts`（**已落地，H7 后保留**）

**实际交付的接口**（与 H1 草图不同，以代码为准）：

```ts
export type { AgentRunLimits };                                  // 直接引用 agent-loop 的类型，不复制
export const AGENT_RUN_LIMIT_KEYS: readonly AgentRunLimitKey[];   // 九个键的唯一清单
export function agentRunLimitBounds(): AgentRunLimitBounds;       // 区间由「探测单源实现」得出，不手抄数字
export function resolveTurnBudget(overrides?): AgentRunLimits;    // 新代码唯一入口
export function assertWithinAgentRunLimitBounds(limits): void;    // 越界报错，不静默夹取
export function wallClockDeadline(startedAt, limits): number;     // deadline 由预算推出
export function remainingWallClockMs(deadline, now): number;      // 剩余时间不为负
```

**没有**落地 `TURN_BUDGETS` / `budgetFor()` 这张「每 surface 一行」的表：那会让预算出现第二份副本
（现值仍在各链原有位置与 `agent-loop.ts` 的默认值里，`turn-budget` 只做引用与探测）。这条取舍与
`test/agent-runtime.turn-budget.test.ts` 的「全仓守卫：runtime 目录内预算字面量只有 `agent-loop.ts` 一处」一致。

H1 当时要求「逐项等于现状」（不是「差不多」）。下表是**现状基线**，H7 复核仍然成立（四条链的数值一项未变）：

| surface | 关键值（必须与现状一致） | 现状出处 |
| --- | --- | --- |
| `app-assistant` | 6 / 12 / 60_000 / reply 500 | `app-assistant/types.ts:54-58` |
| `store-setup` | 6 / 12 / 60_000 | `store-setup.service.ts:148-152` |
| `workspace` | 8 / 16 / 120000 / parallel 4 / reply 4000 / result 16384 / attempts 2 / backoff 300 / tool 15000 | `contracts/workspace-agent.v1.json` `limits` |
| `frontend-reconstruct` | 8 / 16 / 120000 / parallel 2 / reply 2000 / result 24576 / attempts 2 / backoff 300 / tool 10000 / repairRounds 2 / issues 8 | `contract.generated.ts:84-87` + `service.ts:321-326` |
| `code-turn` | `maxModelCalls 1`（= 今天的单次调用语义）/ 无工具 / `120_000`（可调区间 `90_000–180_000`）/ attempts 2 / issues 8 / message 240 | `code-turn.service.ts:47-54`、`code-edit-contract.generated.ts:56` |

> `code-turn` 的 `maxModelCalls` 在 H2 **按现状设 1**；H3 之后它变成 6（见 §6.1 的实现形态：`CODE_TURN_RUN_BUDGET`，仍须经 `resolveTurnBudget()` 解析）。

契约层数字仍以 `contracts/**` 为唯一事实源；预算模块是**运行时投影**，测试断言「解析后的值 == 契约值/enum」，禁止手写第二份。

### 3.3 单一 trace sink：`server/src/agent/runtime/trace-sink.ts`（**已落地，H7 后保留**）

```ts
export interface TurnTraceSink {
  event(event: TurnTraceEvent): void; // 同步、绝不抛错（内部 try/catch 吞掉并计数）
  flush?(): Promise<void>;
}

export function createNestTraceSink(logger: Logger): TurnTraceSink;                      // 现状行为（一行文本）
export function createFileTraceSink(options: {
  baseDir: string;            // 宿主配置的绝对路径；默认关闭
  maxBytesPerRun?: number;    // 默认 1 MiB
  now?: () => Date;
}): TurnTraceSink;
```

**路径安全**（写盘是新增风险，规则必须硬）：

- 只允许 `<baseDir>/<YYYY-MM-DD>/<runId>.ndjson`；`baseDir` 必须是绝对路径且 `path.resolve` 后仍在白名单根内（`..` 段一律拒绝）。
- `runId` 必须匹配 `^[A-Za-z0-9_-]{1,64}$`；不匹配则退化成 `run_<uuid>`，绝不把模型/用户字符串拼进路径。
- 打开方式 `flag: 'a'`，单文件超 `maxBytesPerRun` 即停止写并追加一条 `trace_truncated` 事件；不轮转、不压缩。
- **只写标量白名单字段**（与 `agent-runtime.logger.ts:10-38` 的折叠策略同源）：`event/runId/requestId/step/status/stopReason/modelCalls/toolCalls/latencyMs/promptTokens/completionTokens/code/path/reason`。禁止：prompt、用户原话、模型原文、工具参数、候选源码、图片 base64、绝对路径。
- 失败即静默降级到 Nest 单行日志（日志系统不能拖垮主链路）。

### 3.4 统一 stopReason 词汇表：`server/src/agent/runtime/turn-stop-reasons.ts`（**已落地，H7 后保留**）

```ts
export const TURN_STOP_REASONS = [
  'final_answer',
  'empty_reply',
  'model_error',
  'max_model_calls',
  'max_tool_calls',
  'loop_detected',
  'time_limit',
  'aborted',
  // 业务终止（由链路声明为子集，不允许新增 runtime 之外的自造值）
  'needs_input',
  'rejected',
] as const;
export type TurnStopReason = (typeof TURN_STOP_REASONS)[number];
```

规则：

1. runtime 的 8 个值必须与 `agent-loop.ts:77-85` **逐字相等**（测试断言集合相等）。
2. 各链的对外白名单只能是 `TURN_STOP_REASONS` 的子集：`APP_ASSISTANT_STOP_REASONS`（`app-assistant/types.ts:34-42`）、`FRONTEND_STOP_REASONS`（`contract.generated.ts:36`）继续存在，但必须被断言「是子集」。
3. `code-turn` 的 `outcome` 到 stopReason 的桥接表固定为：`proposal → final_answer`、`CODE_TURN_MODEL_TRUNCATED → model_error`、`CODE_TURN_TIME_LIMIT → time_limit`、`CODE_TURN_MODEL_UNAVAILABLE → model_error`、`CODE_TURN_ABORTED → aborted`、`CODE_EDIT_*（422）→ model_error`（语义：本轮没拿到可用提案）。桥接只用于 trace，**不改变 wire**（code-turn 响应仍只有 `outcome`）。

### 3.5 H3 实际怎么落地：**复用 `runAgent` 工具循环 + 上面三个模块**

H1 在这里画的是一份 `TurnRunnerOptions` / `TurnRunResult`（`runTurn()` 单轮骨架）。**它没有成为 H3 的路径**，实际落地的是：

| 需求 | 实际落点 |
| --- | --- |
| 模型循环 / 工具调用 / 重试 / loop 检测 / 截断 / 墙钟 | `agent-loop.ts` 的 `runAgent()`（一行未改），链路侧只传预算与工具白名单 |
| 预算 | `turn-budget.ts`：`resolveTurnBudget()` + `CODE_TURN_RUN_BUDGET`（`code-edit-schema.ts`，≤6 次模型调用） |
| 失败回灌 | `turn-issue.ts`：`normalizeTurnIssue(s)` / `createTurnIssueTracker` / `formatTurnIssuesForModel`，与 `tool-executor` 的 `{ok:false,error:{code,message,details:{issues}}}` 同形 |
| trace | `trace-sink.ts`：白名单标量投影 + memory/nest/file/composite 四 sink，**只写不读**，结构上进不了 messages |
| 词汇表 | `turn-stop-reasons.ts`：runtime 8 个 stopReason 逐字相等 |

代码证据（H7 复核，`server/src/agent/` 全量 grep）：`code-turn.service.ts` 调的是 `runAgent({… tools: CODE_TURN_TOOL_ALLOWLIST …})`，7 个只读工具由 `code-turn.tools.ts` 提供；没有任何链路调用过 `runTurn`。

### 3.6 为什么删掉 `turn-runner.ts`（H7，captain 裁决 F3）

**事实**：`runTurn` / `turnFailureCode` / `isBudgetTurnResult` 三个符号在 `server/src` 里只有
`turn-runner.ts` 自身定义 + `runtime/index.ts` 的 barrel 导出，**零生产调用者**；H3 走的是 `runAgent`。

**为什么删而不是标注保留**：

1. 没人调用的抽象 = 一份会静默漂移的第二语义。这份骨架与 `runAgent` 在关键取舍上已经开始分叉（例如 `maxReplyCharacters` 截断 vs 全量 messages 的取舍、`attempts` 语义），而**没有任何测试或调用方会发现它漂移**——这正是本项目反复吃亏的「死契约」模式（契约加了权威副本却没人引用，reviewer 在 T1b 点过一次同类问题）。
2. 标准必须一致：用户已明确 DSL 是对其意图的误解、要求下线删除；我们自己写下的死抽象没有理由豁免。
3. 它保留的每一份「能力」都已有真正的落点：循环在 `agent-loop.ts`，预算/反馈/trace 在 §3.2–§3.4，词汇表在 §3.4。

**删除前先抢救测试**（顺序很重要：先迁、再删）。原 `test/agent-runtime.turn-runner.test.ts` 一个文件同时扛五件事，按模块拆开：

| 迁移目标 | 内容 | 断言 |
| --- | --- | --- |
| `test/agent-runtime.turn-budget.test.ts` | 预算单一源与 clamp 守卫 + stopReason 词汇表（逐字迁移） | 39 条原样保留 |
| `test/agent-runtime.turn-issue.test.ts` | 6 类禁止内容剔除 / 期望-实际对照 / 第 N 次重复 / 条数封顶（逐字迁移） | 104 条原样保留 |
| `test/agent-runtime.trace-sink.test.ts` | 投影白名单 / NDJSON 落盘 / runId 白名单 / 1 MiB 截断 / 写盘降级（逐字迁移） | 35 条原样保留 |

随死代码一并删除的只有 `runTurn` 自己的控制流断言（status/stopReason/attempts/重试计数），
它们的生产等价物由 `test/agent-runtime.loop.test.ts`（9 条）覆盖 `runAgent`；其中**与被删符号无关、对现存模块仍然成立**的
不变量按新落点补回：预算类错误码可区分、墙钟 deadline/剩余时间、事件序列只含白名单标量、
「prompt/原文/源码/密钥塞进事件也一条不留」、「构造模型请求的模块不许 import trace-sink」、
以及一条**防复活**守卫（文件不存在 / src 内零引用 / barrel 不再导出）。

**给下一个人的规矩**：新增「只有测试在用的执行骨架」之前，先问它会不会成为第二语义；
`runtime/index.ts` 的注释与上面那条防复活测试会拦下把它加回来的改动。

---

## 4. 迁移矩阵

### 4.1 谁动、谁不动

| 链路 | H1/H2 原计划 | H7 复核后的实际结果 |
| --- | --- | --- |
| `code-turn` | H2 迁移到 `turn-runner`（新文件接入，不改 wire） | **改走 `runAgent` 工具循环**（H3 交付）：7 个只读契约工具 + `turn-budget` 预算 + `turn-issue` 回灌，wire 逐字节不变；`turn-runner` 从未被接入，已于 H7 删除 |
| `app-assistant` | 保持 `runAgent`，预算改读 `TURN_BUDGETS['app-assistant']`，trace 改由统一 sink 输出 | 保持 `runAgent`；`TURN_BUDGETS` 表未落地（见 §3.2），预算仍在原处，`turn-budget` 只做引用/探测 |
| `store-setup` | 同上 | 同上（未改） |
| `workspace` | 同上（值必须等于 `contracts/workspace-agent.v1.json`） | 同上（未改） |
| `frontend-reconstruct`（DSL） | 只做 §2 的 issue 加 message，循环与预算不动 | 未改（该链路已于 2026-12-07 整体下线，见 `docs/frontend-dsl-retirement.md`） |
| runtime（`agent-loop.ts`） | 本轮零改动 | **确实零改动**；H3/H7 都没有把默认值来源或 sink 压进去 |

### 4.2 「不改行为」的可验证判据

**判据 A：回归测试文件与用例数逐一相等**（2026-12-07 实测基线，`cd server; npx vitest run …`）

| 测试文件 | 基线 |
| --- | --- |
| `test/agent-runtime.loop.test.ts` | 9 passed |
| `test/agent-runtime.executor.test.ts` | 12 passed |
| `test/agent-runtime.schema.test.ts` | 11 passed |
| `test/app-assistant.test.ts` | 34 passed |
| `test/store-setup-agent.test.ts` | 10 passed |
| `test/store-setup.prompt.test.ts` | 6 passed |
| `test/workspace-agent.test.ts` | 17 passed |
| `test/agent.controller.e2e.test.ts` | 13 passed |
| `test/agent-run.e2e.test.ts` | 5 passed |
| `test/frontend-reconstruct.*.test.ts`（8 个文件） | 206 passed |

H2 完成后要求：上表**文件与数字一字不变**；新增测试只允许出现在新文件。
H7 之后的实际测试文件是三个（原 `turn-runner.test.ts` 已按模块拆开并删除）：
`test/agent-runtime.turn-budget.test.ts`（预算单源 + 词汇表 + 防复活守卫）、
`test/agent-runtime.turn-issue.test.ts`（失败反馈归一器）、
`test/agent-runtime.trace-sink.test.ts`（trace 投影与落盘）。

**判据 B：外部 wire 零变化**

- `code-turn`：请求/响应键集合固定（`contractVersion/outcome/requestId/turn/proposal/trace/meta`），`test/frontend-reconstruct.code-turn.test.ts` 24 条 + `test/frontend-reconstruct.contract.test.ts` 90 条全绿；`node scripts/frontend-code-edit-contract.cjs --check` 与 `node scripts/frontend-contract.cjs --check` 均 exit 0（本轮实测：`契约无漂移：sha256:2fdb2be4649ed49832f9fd251d9c90e8aca3247b8812eab2103e5828c1746366` / `sha256:33b503d8eb1b27e388950520ab6cc5918aef786dd65c073da2c60b1a8e989eed`）。
- 4 条既有链：响应 schema 校验代码零改动（`app-assistant/schema.ts:94` 的 `TRACE_ALLOWED_KEYS`、`frontend-reconstruct/schema.ts:1742/1792` 的 `FRONTEND_STOP_REASONS`），因此「别人看到的字段集合」不可能变。

**判据 C：预算数值逐项相等（由 `test/agent-runtime.turn-budget.test.ts` 断言）**

- `resolveTurnBudget({...app-assistant 现值})` == `APP_ASSISTANT_LIMITS`（6/12/60000/500）；
- `resolveTurnBudget({...workspace 现值})` == `contracts/workspace-agent.v1.json` 的 `limits` 全字段；
- `resolveTurnBudget({...frontend-reconstruct 现值})` == `FRONTEND_LIMITS` + `service.ts:321-326` 的 6 个硬编码值；
- `resolveTurnBudget()` == `resolveAgentRunLimits({})`（store-setup 现值）；
- 每个值都过一遍 `resolveAgentRunLimits()` 的 clamp，结果不变（防止 clamp 悄悄改值）。

**判据 D：失败语义不变**

- 4 条链遇到模型错误/截断/超时的对外码与 HTTP 状态不变（`app-assistant/service.ts:174-183` 截断→502、`frontend-reconstruct/service.ts:356-358` → `FRONTEND_MODEL_CALL_LIMIT` 等）；H2 只允许在 `message`/`detail` 维度变丰富，不允许改 `code`/`status`。

---

## 5. 本轮「不做什么」

1. **不改 `contracts/**`**：不新增 wire 字段、不改 `issueCodes`/`stopReasons` 枚举、不改 `limits` 数值。
2. **不改 `code-edit` wire 协议**：`code-turn` 的请求键与响应键保持今天这 7 个；`TurnIssue` 只活在「桌面 → 服务端」的既有 `issues[]` 通道里（其字段已是 `code/path/message`，见 `code-edit-schema.ts:449-476`）。
3. **不引入新依赖**：文件 sink 只用 `node:fs`；不引 `pino`/`winston`/`zod`（schema 已有 `runtime/json-schema.ts`）。
4. **不做并发/多租户/配额**：预算仍按单次 run 计，不引入队列、限流器、跨用户配额（那是另一个议题）。
5. **不改桌面侧**（`desktop/**`）、**不改前端**（`src/**`）、**不改脚本与模板**（`scripts/**`、`templates/**`、`miniprogram/**`）。
6. **不改模型适配器**硬上限（`server/src/agent/runtime/adapters/deepseek-chat-model.ts` 的字符/输出上限），也不上调 `resolveAgentRunLimits` 的任何 clamp。
7. **不让服务端写用户工程**：文件 trace 只写宿主配置的私有日志目录且默认关闭；服务端对候选工程仍然零写入。
8. **不把 trace 回灌给模型**：trace 是自证，不是模型证据（§6.2）。

---

## 6. 遗留与风险

### 6.1 预算 clamp 上限（`maxModelCalls ≤ 12`）够不够「看图复刻」？

现状事实：

- `agent-loop.ts:150` `maxModelCalls: clampInteger(overrides.maxModelCalls, DEFAULT_AGENT_RUN_LIMITS.maxModelCalls, 1, 12),` —— 12 是**全局硬阀**。
- `code-turn` 一次调用 = 1 次模型调用（`code-turn.service.ts:166-172` 里 `modelCalls: 1`）；真正的「多轮」在桌面的 code-loop（契约 `roundsDefault: 3` 见 `code-edit-contract.generated.ts:46`、`roundsLimit: 5` 见 `:47`）。
- 实测量级：一次「看图复刻」user 文本约 5.7k 字符、输出 ≤ 6000 tokens（`code-turn.service.ts:47`）；单轮补丁操作 ≤ 8（`code-edit-contract.generated.ts:36` `maxOperationsPerTurn: 8`）、单文件 content ≤ 16384 字节（`:37`）、整份 proposal ≤ 65536 字节（`:41`）。

判断：

- **够用（当前形态）**：只要坚持「一次一个区域」，一轮 1 次调用，5 轮也就 5 次；12 次即使叠加 2 次重试也绰绰有余。
- **不够用（H3 若放开为「一次一屏」）**：一屏 4–6 个区域 × （1 次生成 + 1 次修复）≈ 8–12 次，会贴着 12 的天花板，且一旦触发 `max_model_calls` 就退回今天这种 429 死法。
- **建议（已按此落地）**：`code-turn` 的预算先声明 `maxModelCalls: 6`（3 次生成 + 3 次修复），**不要**去动 runtime 的 12；实现形态是 `code-edit-schema.ts` 的 `CODE_TURN_RUN_BUDGET`（经 `resolveTurnBudget()` 解析，实测 6/6/2/2/300/10000/20000）；若确实需要更多，走「桌面多轮」而不是「单轮多调用」——这样预算消耗对用户可见（轮次），也便于中途展示「已用 2/5 轮」。
- 墙钟：`maxWallClockMs` clamp `1_000..300_000`（`agent-loop.ts:152-157`）；`code-turn` 现用 120s 默认 / 90–180s 区间（`code-turn.service.ts:50-52`），与 `plan.md` §5「不得下调 90s」一致，H2 不得让它变小。

### 6.2 「模型看不到自己渲染结果」在设计里怎么体现

这是结构性限制，不是 bug：服务端只出提案，落盘/编译/微信截图都在桌面主进程（见 `AGENTS.md` 与 `docs/frontend-code-edit.md`）。设计上必须体现为三条硬约束：

1. **trace 不回灌**：`TurnRunResult.trace` 只用于日志与 UI 展示，**永不拼进下一轮 messages**；模型能看到的只有 `issues`（带 message）与事实清单。
2. **可观察项只能由宿主产出**：`expectedChecks` 只是模型登记的期望名，服务端无法验证；真正的 PASS 必须来自桌面 `verifyRuntime` + `compareObservable`。runtime（`runAgent` + `trace-sink`）不提供任何「视觉已达标」的判定接口，**杜绝**服务端替宿主下结论。
3. **回灌文本只描述服务端能确证的事实**：编译错误（标签未闭合、属性不存在）、契约校验（未知组件/未注册组件/非法数据路径）、内容红线（外链/base64/第三方库）可以写进 `message`；「颜色不对」「间距不像参考图」这类**只能由宿主看**的判断，一律不写进 `message`（否则模型会去追一个它永远验证不了的信号）。

### 6.3 其他遗留（写成「待 H2 验证的假设」）

- **H2-A（文件 sink 并发/原子性）**：`flag:'a'` 的 NDJSON 追加在 Windows 上是否足以避免同一 run 内事件交错？**待验证**：并发 `model_call` 事件由单进程单 run 顺序产生，预期安全；若 H3 引入并行工具，需要按 `step` 排序或单写者队列。
- **H2-B（单文件 1 MiB 够不够）**：一次 8 步 run 的 `model_call` + `tool_call` 事件约数十 KB，1 MiB 余量充足；**待验证**：48 步长跑（多轮累积同一 runId）是否会被截断——若会，改为按 `runId/attempt` 分文件。
- **H2-C（attempts 语义统一）**：`code-turn` 现在自管 `lastAttempts`（`code-turn.service.ts:197`）并在 trace 暴露；~~迁移到 turn-runner 后必须与 runtime 的 `modelMaxAttempts` 语义合并~~ —— **H7 结论**：不走骨架，`code-turn` 的尝试次数由 `runAgent` 的 `modelMaxAttempts`（`agent-loop.ts:57-58`、`:176-181`）统一决定，响应字段名未变。
- **H2-D（issue 白名单投影的缺口）**：`sanitizeFrontendLogDetails`（`frontend-reconstruct/errors.ts:193-213`）目前服务于**日志**；把它复用到**回灌给模型**的 issue 上，需要确认「投影后仍保留 path 与 code」（否则模型无法定位）——这是 H2 的第一条单测。
- **H3（`agent-loop.ts` 收敛）**：~~等 `turn-runner` 在 `code-turn` 上跑通一轮真实链路后，再把 4 条链的「默认预算来源 + trace sink」切到新文件~~ —— **H7 结论**：不收敛。`code-turn` 直接复用 `runAgent`，`agent-loop.ts` 至今零改动；4 条既有链的预算与 trace 仍留在各自原处（`turn-budget` 只提供单源默认值与 clamp 探测，`trace-sink` 默认关闭）。保持「不改承重墙」优先于「少一个文件」。
