# R01 · E1-A 接口冻结报告（continueTurn + getCandidateView）

- 轮次：R01（exec）
- 基线：`74a9c80`
- 工作树：`.tmp/wt-exec`（分支 `loop/e1`）
- 真实模型调用：**0 次**（本轮只做接口/状态机；上游预算 0）
- 微信 / UIA：**NOT_RUN**（本轮非目标，未启动任何 GUI 或微信工具）

## 1. 交付边界

只改 10 个文件，全部在 TASK.md 允许清单内：

| 文件 | 性质 | 变化 |
| --- | --- | --- |
| `contracts/workspace-agent.v1.json` | 契约 | +224 / −0 |
| `desktop/agent-workspace/run-coordinator.cjs` | 实现（Coordinator） | +553 / −0 |
| `desktop/agent-tools-ipc.cjs` | 实现（IPC） | +59 / −0 |
| `desktop/preload.cjs` | 实现（preload） | +7 / −2 |
| `src/services/workspaceAgent/index.js` | 实现（facade） | +4 / −2 |
| `test/agent-tools-ipc.test.cjs` | 测试 | +112 / −0 |
| `test/agent-workspace.coordinator.test.cjs` | 测试 | +601 / −0 |
| `test/agent-workspace.vertical-chain.test.cjs` | 测试 | +155 / −0 |
| `test/desktop-contract.test.cjs` | 测试 | +129 / −0 |
| `test/workspace-agent-service.test.cjs` | 测试 | +10 / −2 |

未触碰：`src/App.jsx`、`src/components/**`、`src/hooks/**`、`desktop/agent-runtime/**`、
`templates/**`、`miniprogram/**`、全局 Registry、`scripts/e0-verify/**`。

## 2. 接口差异说明（rev15 → E1-A）

### 2.1 新增的两条平台语义命令

`contracts/workspace-agent.v1.json` 新增顶层 `platformCommands`（与 `tools` 明确分离：
`tools` 是**模型可见**工具面，`platformCommands` 是 **renderer→主进程**的语义命令面）。

| 命令 | channel | sideEffect | 入参（`additionalProperties:false`，全部 required） |
| --- | --- | --- | --- |
| `continueTurn` | `agent:continue-turn` | write | `projectId, runId, turnId, attemptId, utterance`（1..2000 字） |
| `getCandidateView` | `agent:get-candidate-view` | read | `projectId, runId, turnId, attemptId` |

`continueTurn` 返回：`turnNumber`、`attempt{revision,treeDigest}`、`usage{calls,ms}`、
`checksRerunRequired`、`invalidatedChecks`。
`getCandidateView` 返回：`files[]`、`filesTruncated`、`filesTruncatedCount`、`checks[]`、
`issues[]`、`submission`、`partial`、`adopted`、`revision`、`treeDigest`、`canAdopt`、`blockReasons` 等（共 22 键，含 `ok`）。

### 2.2 为什么这么切

- **回合上限进码表**：`AGENT_TURN_LIMIT` 是 `CODES` 里的冻结常量，不允许临时拼字符串；
  同一 attempt 的 direct 回合总数上限由 `limits.maxDirectTurnsPerAttempt=2` 表达，
  `startRun` 自己占用第 1 个回合（`attempt.directTurns=1`），`continueTurn` 递增到 2，第 3 次直接被拒。
- **repair 上下文由平台生成**：UI 只能给 `utterance`；平台从最近一次检查证据里取四项检查状态与
  issues，脱敏、有界后拼成**一段 utterance** 交给 runtime（保留 runtime 自己的 system prompt 与工具面）。
  故意不传 `messages`：传 messages 会绕过 system prompt 与工具约束，等于让 renderer 间接改模型上下文。
- **证据不复用**：写入后 `revision/treeDigest` 变化，平台落 `verification/evidence-invalidated.json`
  标记本轮作废的检查，并且 `evaluateStaticGate` 继续按 `treeDigest` 判 stale，
  所以“拿上一版 PASS 提交”在本轮不可能成立；`checksRerunRequired:true` 是给 UI 的明确提示。

### 2.3 刻意排除的字段（`getCandidateView` 绝不返回）

绝对路径、源码全文、图片 data URL / base64、模型 prompt 原文、原始大对象 issues、
`submission.json` 全文。`files[]` 只有相对路径 + 变更状态 + 行级增删数；
`issues[]` 单条 message ≤240 字且脱敏，最多 20 条。

**行数口径**：前缀/后缀对齐后剩余行数（对齐后旧侧 = `removedLines`，新侧 = `addedLines`），
文本且 ≤256KB 才算，二进制/超限记 `null`。这是**粗粒度**口径，不追求 LCS 精确，但确定、有界、可复核。

## 3. 真实执行的验证（exec 亲自重跑，非成员转述）

| # | 命令 | exitCode | 结果 |
| --- | --- | --- | --- |
| 1 | `node --test --experimental-test-isolation=none test/agent-tools-ipc.test.cjs` | 0 | tests 22 / pass 22 / fail 0 |
| 2 | `node --test --experimental-test-isolation=none test/desktop-contract.test.cjs` | 0 | tests 25 / pass 25 / fail 0 |
| 3 | `node --test --experimental-test-isolation=none test/workspace-agent-service.test.cjs` | 0 | tests 7 / pass 7 / fail 0 |
| 4 | `node --test --experimental-test-isolation=none test/agent-workspace.coordinator.test.cjs` | 0 | tests 23 / pass 23 / fail 0 |
| 5 | `node --test --experimental-test-isolation=none test/agent-workspace.vertical-chain.test.cjs` | 0 | tests 10 / pass 10 / fail 0 |
| 6 | `node scripts/e0-verify/run.cjs --mode offline` | 0 | PASS=114 / FAIL=0 / NOT_RUN=8 / BLOCKED=0，合计 122 |

第 6 条与基线 **114 PASS / 0 FAIL / 8 NOT_RUN** 逐项一致：本轮没有新增 e0 用例，也没有放宽任何断言。
8 条 NOT_RUN 全是 `--mode real` 才跑的真实模型/微信用例（R04–R07、A21O），本轮预算 0 次，故仍 NOT_RUN。

`node --test` 用例数变化（相对 R01 前）：22→22、24→25、7→7、15→23、9→10，全部是新增 E1-A 用例
（含 F1 回归与截断可见性），没有删除或放宽既有断言。

### 3.1 独立验收探针（exec 自写、自跑，13/13 PASS）

不依赖成员自述，直接打 Coordinator 真实行为：

1. `continueTurn` 成功 → `turnNumber=2`、返回 revision/treeDigest/usage，`checksRerunRequired=true`
2. 注入的 directRuntime 收到的 request **只有 `utterance` 一个键**（无 messages/root）
3. `getCandidateView` 字段恰 22 项
4. `files[]` 含 `pages/menu/index.wxml`，`addedLines=1 / removedLines=1`（F1 回归）
5. 四项 checks 恒在，无证据时 `NOT_RUN` 且**不误标** stale
6. 视图 JSON 无盘符路径、无 userDataDir、无 base64 data URI
7. 未提交 → `canAdopt=false` 且 `blockReasons` 非空
8. 第 3 个 direct turn → `AGENT_TURN_LIMIT`，失败体 `data:null / issues:[] / meta` 齐备
9. 旧证据 treeDigest 不匹配 → `NOT_RUN + stale:true`（绝不显示 PASS）
10. 伪造 attemptId / 跨 turn / 跨 run / 跨 project → 全部拒绝，且 attempt 目录逐文件 sha256 前后完全一致（**零落盘**）
11. UI 传 `messages` / `root` → `AGENT_PAYLOAD_INVALID`
12. 已 submitted attempt → `AGENT_ATTEMPT_IMMUTABLE`
13. issues 里塞盘符路径 / base64 / `sk-` 密钥形状 / 3000 字长文 → 进模型的那一段文本里全部被剥离或截断，且只发一次请求

## 4. 过程中发现并修掉的缺陷（由测试负责人反向发现）

| id | 严重度 | 问题 | 处置 |
| --- | --- | --- | --- |
| F1 | 中（功能缺陷） | `getCandidateView.files[]` 复用带截断的 manifest diff：**先按路径字母序截断到 64 再过滤变更**，导致排在后面的 `pages/**`（最典型 `pages/menu/index.wxml`）改动根本不显示 | 改为“先过滤变更、再截断”，截断优先级 `pages/** > components/** > 其它`（同层字母序）；截断必回传 `filesTruncated/filesTruncatedCount`；并新增两条**入库回归用例** |
| F2 | 低 | 两条命令失败体形状不一致（一条裸 failure、一条 envelope） | 统一走同一失败出口（`data:null`、`issues[]`、`meta` 齐备） |
| F3 | 低 | 契约顶层 `errorCodes` 未覆盖命令级引用的 6 个码 | 顶层保序补齐，旧项一条未删 |
| F4 | 低 | 截断标记“仅在截断时出现”，视图形状运行期变形 | 改为恒存在（未截断 `false/0`），契约 `returns.required` 同步为 21 项 |

F1 之所以本轮必须修而不是推到下一轮：验收标准 3 要求“返回文件相对路径/变更状态/增删行数”，
一个会静默吞掉 `pages/menu/**` 的视图等于该标准不成立。

## 5. 已知限制与未做项（不掩盖）

1. **directTurns 只在成功回合后递增**：direct 调用失败时回合数不写回，因此“失败回合”不消耗预算配额。
   回合**上限**本身仍然成立（两个成功回合后第 3 次必拒），但失败回合可重试，理论上可反复触发上游调用。
   本轮上游预算 0 次，未触发；建议下一轮把“尝试回合”也计入或单独设重试上限。
2. **行数是粗粒度口径**（前缀/后缀对齐），代码块整体位移会放大 added/removed；已在契约与本报告写明口径。
3. **未做 UI 接线**（`src/App.jsx`/`src/components/**`/`src/hooks/**` 归下一轮 T3/T4），
   本轮只保证 renderer 拿得到的安全视图字段已经冻结。
4. **未做 Runtime 修复回合的 prompt 工程**（`desktop/agent-runtime/**` 归下一轮 T2）：
   本轮只保证修复上下文由平台生成、有界、脱敏，且只经 `utterance` 通道进入模型。
5. **真实模型 / 微信 / UIA 全为 NOT_RUN**：本轮预算 0 次、非目标，未启动任何 GUI 工具，
   也没有任何 mock / React 截图被当作真实证据。
6. **环境红（与本轮改动无关）**：`.tmp/wt-exec` 检出无 `node_modules`（已建 junction，
   不入 git）与 `core.autocrlf=true` 导致 SQLite 无关的 `test/agent-workspace.c4-slice.test.cjs`
   因 fixture 被检出成 CRLF 而红；该文件不在 TASK.md 的 6 条 verify 内，未改其 fixture 或断言。
7. **`docs/evidence/workspace-agent/e0-v1/run-report.json`**：第 6 条 verify 会重写这份生成报告
   （只有 `generatedAt`/`durationMs` 变化）。按“禁止改动生成物”，提交前已用
   `git restore --source=HEAD -- <该文件>` **单文件**还原，未做全树 checkout，故不在 changedPaths 内。

## 6. 结论

TASK.md 的 5 条验收标准与 6 条 verify 全部成立且由 exec 亲自重跑取证；
真实模型/微信/UIA 严格记为 NOT_RUN（预算 0、非目标），未以任何形式冒充。
