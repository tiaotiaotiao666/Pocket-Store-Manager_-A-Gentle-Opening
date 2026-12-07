# 参考图重构「AI 直接改代码」主链路改造计划

> 状态：**待实施（方案已拍板，尚未写代码、未跑任何验证）**
> 产出日期：2026-12-06
> 执行方：flash 模型团队（按 T0–T5 分步）；**合并与端到端验收由主 agent 统一做**
> 读者约定：本文自包含，执行时无需翻阅历史会话；所有"现状"均为已读代码事实，所有"方案"均为待实施。

---

## 0. 目标与一句话方案

**目标**：参考图重构不再以「模型产出受控 JSON 配置 → 机器确定性渲染」为终点，改为
**AI 直接生成/修改候选工程的真实前端代码（WXML/WXSS/JS/JSON），并在「编译 + 微信真实截图」反馈闭环里迭代**，
直到可观察项达标、用户采用、可撤销。

**一句话方案**：服务端每轮只返回**有界的「代码补丁提案」（code-edit.v1）**；
**文件落盘、编译、微信截图、可观察项对照全部在桌面主进程完成**；
失败把结构化 issue 回灌给下一轮，最多 N 轮；采用前必须真实微信 PASS。

**为什么是这个形态（架构约束，必须遵守）**：参考图识别在 server（NestJS + DeepSeek），
而候选目录与微信开发者工具都在**用户本机**。服务端拿不到、也**绝不允许**直接写用户磁盘。
所以"AI 改代码"= 模型决定改什么（服务端 proposal）+ 桌面执行落盘与验证（与既有
`app-assistant.v1` 的「服务端 proposal / 桌面 reducer 写入」同一架构）。

**不动既有 DSL 链路**：2026-12-05 已端到端 PASS 的 DSL 链路保留为「快速骨架 / 降级路径」，
本计划新增一条并行的 code-edit 模式，**不修改、不破坏**现有 DSL 校验与测试。

---

## 1. 已拍板的边界（不要重新讨论）

| 项 | 结论 |
|---|---|
| 主链路 | AI 直接改候选代码 + 编译/截图验证迭代 |
| 起点 | **给可编译起点**（Base 骨架或现有 DSL 渲染初稿），AI 在其上改成参考图样子 |
| 网络 | 允许候选代码对**白名单合规域名**真实请求；禁止第三方库（禁 npm 依赖、禁 `require` 外部包） |
| 硬红线 | AppID 由宿主固定不可改；不写明文密钥/`.env`；禁 `exec`/系统命令；禁路径逃逸出候选目录 |
| 可撤销 | 采用前不影响正式资产；采用可撤销 |
| 真实性 | 微信工具不可用 → 如实 `BLOCKED`/`NOT_RUN`，**不得**用静态检查或 React 截图冒充 |

---

## 2. 现状事实（执行时直接引用这些接口，不要臆造）

### 2.1 服务端（server/）

- 入口：`server/src/agent/frontend-reconstruct/controller.ts` → `service.ts`。
- 现有 4 个工具（`tools.ts`）：`get_frontend_capabilities` / `check_frontend_coverage` /
  `propose_frontend_draft` / `repair_frontend_draft`，**只写内存草稿、不碰磁盘**
  （`tools.ts` 头部注释明确"不需要人工审批（不是落地写操作）"）。
- `defineTool` 定义在 `server/src/agent/runtime/tool-registry.ts:102`；
  多轮循环 `runAgent` 在 `runtime/agent-loop.ts`（含 `preserveResultOnModelError`、`model_error`）。
- 一致性门禁：`schema.ts:1943 assertFrontendPlannedConsistency`（mustKeep/requiredCapabilities/区域覆盖）。
- 模型适配器：`runtime/adapters/deepseek-chat-model.ts`，响应不可用细分 6 类 reason；
  **输出有 token 上限**（服务常量 `FRONTEND_MODEL_MAX_TOKENS=6000`，适配器再裁剪）。
- 错误码/HTTP 映射：`errors.ts`、`service.ts` 的 `MODEL_ERROR_STATUS`。

### 2.2 桌面端（desktop/frontend-reconstruct/）

`index.cjs` 已直出常用入口，直接复用：

| 模块 | 导出 | 作用 |
|---|---|---|
| `workspace.cjs` | `resolvePrivateRoot` `workspacePaths` `createWorkspace` `beginAttempt` `resolveInside` `assertSafeRelativePath` `auditPath` `isInside` `isLinkLike` `writeJsonAtomic` | 候选目录分配 + 路径/symlink/junction 防护 |
| `materialize.cjs` | `materializeCandidate` `loadPackagedFacts` `loadPageFacts` | 校验→渲染→staging→原子提交 attempt（**可作可编译起点**） |
| `dry-run.cjs` | `dryRun` + `issuesFromComposer/MiniCheck/Consistency/Observable` | Composer P0–P6 + `mini:check` + 一致性 → 结构化 issues |
| `verify-runtime.cjs` | `verifyRuntime` `resolveToolchain` | 微信真实编译 + 截图，状态 `PASS/FAIL/BLOCKED/NOT_RUN` |
| `compare.cjs` | `compareObservable` | 只对照可观察项（分区/组件/按钮/主题/锚点/动作） |
| `repair.cjs` | `runRepairLoop`（DSL 用） | 仅作轮次/ issues 形态参考，**代码模式不复用其 DSL 约束** |

候选目录固定：`<userData>/projects/<projectId>/frontend-runs/<runId>/attempts/attempt-<n>/`。

### 2.3 契约

- 现有契约：`contracts/frontend-reconstruct.v1.json`（顶层 `enums/limits/patterns/keys/policies`），
  生成 `desktop/frontend-reconstruct/contract.generated.cjs` 与
  `server/src/agent/frontend-reconstruct/contract.generated.ts`，改后必须
  `node scripts/frontend-contract.cjs --write` 再 `--check`。
- **本计划新增独立契约** `contracts/frontend-code-edit.v1.json`，**不改** v1（避免污染已验收链路）。

---

## 3. 总体设计

### 3.1 运行时序（每一轮）

```
桌面主进程                                服务端
   │  materialize 可编译起点（attempt-N）     │
   │ ─────────────────────────────────────▶  │  POST code-turn
   │  {参考图, 目标页, 当前文件清单+摘要,        │  （DeepSeek 出代码补丁）
   │   上一轮 issues, 用户补充要求}             │
   │ ◀─────────────────────────────────────  │  code-edit.v1 proposal
   │  code-edit 沙箱应用补丁（写前扫描+白名单）   │
   │  dryRun（编译+mini:check+一致性）          │
   │  verifyRuntime（微信真实编译+截图）         │
   │  compareObservable（可观察项对照）          │
   │  汇总 issues ── 未达标则进入下一轮 ──┐       │
   │  达标/超轮次/失败 → 终止并如实标状态    │◀──────┘
   ▼
用户采用（adoption.cjs）/ 撤销
```

### 3.2 code-edit.v1（T0 定稿，下面是草案）

```jsonc
{
  "contractVersion": "frontend-code-edit.v1",
  "requestId": "...",
  "operations": [
    { "op": "write", "path": "src/pages/home/index.wxml", "content": "<view>…</view>" },
    { "op": "patch", "path": "src/pages/home/index.wxss", "unifiedDiff": "@@ …" },
    { "op": "delete", "path": "src/pages/home/unused.json" }
  ],
  "summary": "hero 改竖向渐变 + 左下两行文案",
  "expectedChecks": ["home.heroGradient", "home.goMenu"]
}
```

**硬上限（防 token 截断，务必实现）**：单轮 `operations ≤ 8`、单文件 `content ≤ 16KB`、
单轮总字节 `≤ 48KB`。**大改动必须拆多轮**——这是吸取既有「`finish_reason=length` 截断」教训：
模型一次输出整页极易被 token 上限截断，拆小补丁可显著降低失败率。
截断处理沿用现行规则：截断当步作废、完整参数也绝不执行（见 `service.ts` 的 `withFrontendModelGuard`）。

### 3.3 沙箱写入规则（T2 核心）

- 路径：仅允许候选 attempt 内的 `src/pages/**` 与候选自有组件目录；
  **禁止** `app.json` / `app.js` / `project.config.json`（含 AppID）/ `env.js` / 任何 `templates/**` / `miniprogram/**`。
- 写前内容扫描（命中即拒，返回稳定 code）：`eval` / `new Function` / `Function(`、
  外部包 `require`（相对路径需解析后仍在候选内）、`wx.requestPayment` / `wx.login` / `wx.getUserProfile`、
  非白名单 `http(s)://` 域名、明文密钥模式、`child_process` / `exec`、`..` / 绝对路径 / 超大 dataURL。
- 网络：`wx.request` 的 url 域名必须 ∈ 白名单（清单见 §6 人工步骤）。
- 每轮写入前对 attempt 做快照，失败/超轮次可整体回滚到上一轮。

---

## 4. 任务分解（含 write_set，防止并行抢改）

> 每个任务：**只改自己 write_set 里的文件**；新增文件优先，避免动共享文件。
> 需要动共享文件（路由注册、IPC、面板组件）时，在任务里单独标注"串行点"。

### T0 契约与生成器
- write_set：`contracts/frontend-code-edit.v1.json`（新）、
  `scripts/frontend-code-edit-contract.cjs`（新）、`test/frontend-code-edit-contract.test.cjs`（新）
- 要点：定义 code-edit.v1 的 enums/limits/patterns/keys；生成器仿 `scripts/frontend-contract.cjs`，
  产出桌面/服务端两份 generated；`--check` 拦截漂移。
- 验收：`node scripts/frontend-code-edit-contract.cjs --check` 通过 + 新契约测试全绿。

### T1 服务端 code-turn 端点（可与 T2 并行）
- write_set：`server/src/agent/frontend-reconstruct/code-turn.controller.ts`（新）、
  `code-turn.service.ts`（新）、`code-edit-schema.ts`（新）、`code-turn-prompt.ts`（新）、
  `server/test/frontend-reconstruct.code-turn.test.ts`（新）
- 串行点：在 `server/src/agent/agent.module.ts` 注册新 controller（**只加不改既有行**）。
- 要点：`POST /api/v1/agent/frontend-reconstruct/code-turn`；复用 DeepSeek 适配器、
  6 类 reason、超时/重试；返回**仅** code-edit.v1（fail-closed 校验，非法即 502/422）；
  系统提示要求"最小补丁、一次一个区域、不得引入第三方库、域名白名单"。
- 验收：脚本化模型 stub 下正常/截断/非法/超时四类用例通过；`cd server && npx tsc --noEmit` 通过。

### T2 桌面沙箱编辑执行器（可与 T1 并行）
- write_set：`desktop/frontend-reconstruct/code-edit.cjs`（新）、
  `code-edit-policy.cjs`（新）、`test/frontend-code-edit.sandbox.test.cjs`（新）
- 要点：应用 write/patch/delete；写前 §3.3 全量扫描 + 路径白名单 + 大小上限；
  原子写 + 每轮快照 + 可回滚；所有拒绝返回结构化 code（不抛裸错误）。
- 验收：路径逃逸/外链/密钥/eval/外部 require/AppID 改动 等负向用例全部被拒；正常补丁可应用可回滚。

### T3 桌面编辑-验证循环（依赖 T1+T2）
- write_set：`desktop/frontend-reconstruct/code-loop.cjs`（新）、
  `test/frontend-code-edit.loop.test.cjs`（新）
- 串行点：`desktop/frontend-reconstruct-ipc.cjs` 新增 IPC 通道、`preload` 暴露（**与既有改动同文件，串行**）。
- 要点：materialize 起点 → 循环（code-turn → code-edit → dryRun → verifyRuntime → compareObservable）
  → 汇总 issues 回灌；轮次上限（建议默认 3、上限 5）、wallClock、取消、证据落盘；
  终态如实：`PASS / FAIL / BLOCKED / NOT_RUN`。
- 验收：mock 传输层下循环能跑通"成功/编译失败回灌/超轮次回滚/微信不可用 BLOCKED"四条路径。

### T4 UI 接线（依赖 T3）
- write_set：参考图面板组件（先定位实际文件，预计 `src/components/` 下）、
  `src/domain/frontendReconstructSession.mjs`（新增模式字段）
- 要点：入口仍在「**页面骨架 → 参考图重构**」；新增「AI 直接改代码（实验）」开关/按钮；
  过程卡只展示真实工具标签/轮次/状态/耗时；错误人话化；采用/撤销沿用既有按钮；
  持久化只存白名单摘要，**不落** base64/整段源码/密钥。
- 验收：`npm run agent:smoke` + 新增 `agent:verify` 断言（入口可见、状态可读）。

### T5 端到端验收与文档（主 agent 统一做）
- write_set：`docs/frontend-code-edit.md`（新）、`docs/frontend-reconstruct-contract.md`（补一段）、
  `AGENTS.md`（补新链路说明）、`docs/handoff/`（收尾交接）、证据目录
- 要点：见 §7 DoD；**未真实微信 PASS 不得标完成**。

### 依赖与并行
```
T0 ─┬─▶ T1 ─┐
    └─▶ T2 ─┴─▶ T3 ─▶ T4 ─▶ T5(主 agent)
```
T1、T2 可并行（不同端、不同文件）；T3 起有串行点（IPC/preload）。

---

## 5. 全程不得违反的红线

1. 服务端**绝不**直接写用户磁盘；文件写只在桌面主进程。
2. 不破坏既有 DSL 链路与测试（合并后须保持全绿）。
3. 微信工具不可用 → `BLOCKED`/`NOT_RUN`，不伪造 PASS；不用 React 预览截图冒充微信截图。
4. 采用前必须真实微信 `PASS`；采用可撤销。
5. 日志/证据不落 base64、整段源码、完整 prompt、密钥。
6. **不**把 `maxModelCalls` 从 8 降到 5、**不**把服务端墙钟降到 90 秒（历史成功请求约 70 秒）。
7. 禁止第三方库；真实请求仅限白名单域名。

---

## 6. 人工步骤（需要用户/环境配合，单独列出）

1. **配置 request 合法域名白名单**：小程序后台 + 本项目 policy 文件各一份，列出允许真实请求的合规域名。
2. **微信开发者工具**：安装并开启服务/自动化端口（本机验证用）；只保留一个窗口，结束逐个 `cli close`。
3. **最终视觉确认与采用**：PASS 后由用户点采用；不满意可撤销。
4. 代理：本机 `github.com` 直连被重置时走 `127.0.0.1:7877`；拉不动先确认代理在跑（可用 `git -c http.proxy=` 临时绕过）。

---

## 7. 完成定义（DoD，全部满足才算完成）

- 用一张真实参考图（如兰湘子首页）跑通新模式：候选**编译通过 + 微信真实截图可观察项达标 + 采用成功 + 可撤销**。
- 全量不回归：`cd server && npx vitest run && npx tsc --noEmit`、根 `npm test`、`npm run build`、
  `node scripts/frontend-contract.cjs --check`、`node scripts/frontend-code-edit-contract.cjs --check` 全绿。
- 安全扫描 0 命中（密钥/外链/eval/外部依赖）。
- 失败路径如实 `BLOCKED`/`NOT_RUN`，证据目录含每轮 diff 摘要 + 编译结果 + 截图 + 可观察项。
- 文档同步：`docs/frontend-code-edit.md` + 交接文档 + `AGENTS.md`。

> 注意：以上为**待达成**标准；本计划本身不代表任何一项已验证。