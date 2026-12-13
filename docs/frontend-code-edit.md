# 参考图重构「AI 直接改代码」链路（frontend-code-edit.v1）

> 状态：**代码已实现、质量门已过；真实模型与真实微信运行时验收由用户执行，尚未取得证据。**
> 本文件描述的是"代码现在做什么"，不声称任何端到端效果已达标。
> 2026-12-07 变更：DSL 链路**已下线**（`FRONTEND_DSL_ENABLED=false`，代码暂留）；入口收敛为「上传参考图 → 用 AI 重构前端（实验）」单按钮；
> 起点不再依赖 DSL 草稿，改为从 Base 骨架直接物化；模型改为**工具循环**（见 §3.2）。
> 2026-12-13 变更（用户要求）：**微信实时验收下线**——循环跑到「落盘 + 投影刷新 + dryRun」就返回候选，
> 不跑 `verifyRuntime`/`compareObservable`，终态只写 `NOT_RUN` + `CODE_LOOP_PREVIEW_ONLY`；
> 采用改由用户自己验收（记录 `userAccepted:true`，`runtimeStatus=NOT_RUN`），脚本结论不再阻断采用与导出。
> 同一轮还加了「**禁止第二套组件**」：模型只能改 Base 已有组件与目标页面，不得在 `components/` 下新建目录
> （沙箱按目录是否存在判定 `DUPLICATE_COMPONENT`，整轮零写入），避免出现「模板一套、AI 复刻一套」。
> **2026-12-14 变更（用户决策，见 §5.4）**：上一条**撤销**——允许在 `components/` 下新建组件、也允许删掉不用的旧组件；
> 同时把「目标页当前源码」随请求下发（`candidateFiles[].content`），并给出默认指令与「不算结构性就再来一轮」。
> 原因是这条禁令连同「只送路径不送源码」「一轮定生死」，一起把模型逼成了只敢追加 CSS 的编辑器
> （当轮真实现象：只 patch 一个 `.wxss`，页面看起来和模板一样）。

相关文档：[`frontend-reconstruct-contract.md`](frontend-reconstruct-contract.md)（已下线的 DSL 链路）、
[`agent-runtime-turn-runner.md`](agent-runtime-turn-runner.md)（runtime 统一预算 / 失败反馈 / trace 设计与 H7 删除记录）、
[`../AGENTS.md`](../AGENTS.md)、实施方案 [`../.codeartsdoer/plans/frontend-code-edit/plan.md`](../.codeartsdoer/plans/frontend-code-edit/plan.md)。

---

## 1. 一句话架构

服务端每轮只返回**有界的代码补丁提案**（`code-edit.v1`）；**候选文件落盘、编译、微信真实编译截图、
可观察项对照、回滚全部在桌面主进程完成**。服务端**不写**用户磁盘，也**不返回** `applied`。

```
用户上传参考图（+ 可选补充要求 / 目标页）
        │
        ▼
桌面主进程：从 Base 骨架物化新 attempt（mode:'base'，137 文件全量复制 + 逐字节校验）
        │
        ├─ code-turn ──▶ 服务端（DeepSeek，agent-loop 的 runAgent 工具循环）
        │                  模型可自查：14 个组件契约 / 68 个 service 导出 /
        │                              57 条后端路由 / 数据路径 / 动作 / Base 图片清单
        ▼
服务端只回 code-edit.v1 提案（永不 applied、绝不写用户磁盘）
        │
        ├─ code-edit 沙箱应用（全或无 + 写前快照；新建 components/ 目录直接拒）
        ├─ 投影刷新（重建 Composer 读取的 overlay 副本）
        ├─ dryRun（工程自身静态校验：mini:check + 引用自洽）
        ├─ 未通过 → 结构化 issues 回灌（带中文 message）→ 下一轮（默认 3 轮，硬上限 5）
        ▼
候选已生成（终态 NOT_RUN，脚本不当验收）→ 用户在界面上预览、自己验收、自己点采用（可撤销）
```

2026-12-13 起不再有 `verifyRuntime` / `compareObservable` 两步：用户明确要求「微信实时验收不准，别再拿脚本卡门禁」。

既有 DSL 链路（模型只产出受控 JSON DSL → 机器确定性渲染）**已下线**：入口由 `src/domain/frontendReconstructSession.mjs`
的单一常量 `FRONTEND_DSL_ENABLED = false` 控制，改动其值为 `true` 可整条恢复（代码一行未删）。

---

## 2. 契约：唯一事实源

| 项 | 位置 |
|---|---|
| 机器可读契约 | `contracts/frontend-code-edit.v1.json`（`contractVersion=frontend-code-edit.v1`，`proposalSchemaVersion=code-edit.v1`） |
| 生成器 | `scripts/frontend-code-edit-contract.cjs`（`--write` / `--check`） |
| 生成物（**禁止手改**） | `desktop/frontend-reconstruct/code-edit-contract.generated.cjs`、`server/src/agent/frontend-reconstruct/code-edit-contract.generated.ts`（两份同 sha256） |
| 契约测试 | `test/frontend-code-edit-contract.test.cjs`（10 条，含源码扫描断言） |

改契约后必须：`node scripts/frontend-code-edit-contract.cjs --write` 再 `--check`。
既有 `contracts/frontend-reconstruct.v1.json` 与本契约**互不影响**（两套 `--check` 各自独立）。

关键枚举与上限（不要另写同义常量，全部从生成物取）：

- `enums.operations = [write, patch, delete]`；`write→content`、`patch→unifiedDiff`、`delete` 无载荷。
- `enums.issueCodes`：17 个 `CODE_EDIT_*` **提案侧**拒收码。
- `enums.turnErrorCodes`：12 个 `CODE_TURN_*` **端点侧**错误码。
- `enums.turnOutcomes`：`proposal / needs-input / rejected / model_error / truncated / time_limit / aborted`（**没有 `applied`**）。
- `limits`：单轮 `maxOperationsPerTurn=8`、单文件 `maxContentBytesPerFile=16384`、整轮 `maxTotalContentBytesPerTurn=49152`、
  diff 行 400、整份 65536、轮次 `roundsDefault=3 / roundsLimit=5`。
- `limits.requestLimits`：`maxRequestBytes=2097152`、`maxTargetPages=8`、`maxCandidateFiles=32`、`maxIssues=16`、
  `maxExcerptChars=600`、`maxFileSummaryChars=160`、`maxInstructionChars=600`、`maxIssueMessageChars=240`、
  `maxDigestChars=71`、`maxUserTextChars=30000`。
- `policies.executionBoundary`：`proposalOnly=true`、`serverWritesDisk=false`、`desktopMainProcessApplies=true`、
  `adoptRequiresRuntimePass=false`、`runtimeUnavailableMeansBlocked=false`、`userAcceptsCandidate=true`、
  `acceptanceScriptGated=false`（2026-12-13 起：脚本结论不再卡采用/导出，验收由用户完成）。
- `policies.writeScopeRoots=["pages/","components/"]`（**候选目录里没有 `src/`**：`app.json` 与 `pages/` 同级）；
  `forbiddenAbsolutePaths`：`app.json / app.js / app.wxss / project.config.json / project.private.config.json / env.js / sitemap.json`；
  `forbiddenPathPrefixes`：`templates/ / miniprogram/ / node_modules/ / .git/`。
- 组件新建（2026-12-14 起**允许**）：`components/<name>/**` 下新建目录过去会被 `DUPLICATE_COMPONENT` 整轮拒绝，
  现在放行（`code-edit-policy.cjs` 里那一段守卫已删除，`REASONS.DUPLICATE_COMPONENT` 常量保留但不再产生）。
  路径/扩展名白名单不变：仍然只有 `pages/**` 与 `components/**`，`app.*`/`project.config.json`/`templates/**`
  等照旧拒收；新建组件必须在目标页 `index.json` 的 `usingComponents` 注册，否则 dry-run 会报出来并回灌。
  「不许留两套同职责实现」改由**提示词**约束（不用的旧组件请 delete），不再靠沙箱一刀切。
- `requestLimits.maxFileContentChars=12000` / `maxTotalFileContentChars=16000`（2026-12-14 新增）：
  目标页正文随请求下发的单文件与整轮上限，见 §5.4（整轮总量必须明显小于 `maxUserTextChars=30000`）。

> 注意：`requestLimits` 里有几处数值与顶层 `limits` 巧合相同（如 8），**语义不同，禁止互相顶替**。

---

## 3. 服务端：`POST /api/v1/agent/frontend-reconstruct/code-turn`

实现：`server/src/agent/frontend-reconstruct/{code-turn.controller.ts,code-turn.service.ts,code-edit-schema.ts,code-turn-prompt.ts}`，
注册在 `agent.module.ts`（**只追加**注册行，既有 controller 顺序未动）。

请求（未知键 400）：

```jsonc
{
  "contractVersion": "frontend-code-edit.v1",
  "requestId": "fr-…",
  "turn": 1,                          // 1..5
  "targetPages": ["home"],
  "images": [{ "kind": "reference", "mediaType": "image/png", "dataBase64": "…" }],  // 可省略，最多 1 张
  "candidateFiles": [{ "path": "pages/home/index.wxml", "bytes": 1234, "digest": "sha256:…", "summary": "…",
                       "content": "<view>…</view>" }], // content 只给目标页、单文件 ≤12000 字符、整轮 ≤16000（§5.4）
  "issues": [{ "code": "CODE_EDIT_...", "path": "src/pages/home/index.wxml", "message": "…" }],
  "instructions": "用户补充要求"
}
```

响应（`outcome` 只可能是 `proposal`）：

```jsonc
{ "contractVersion": "frontend-code-edit.v1", "outcome": "proposal", "requestId": "fr-…", "turn": 1,
  "proposal": { "contractVersion": "…", "requestId": "…", "baseTurn": 1, "operations": [ … ], "summary": "…", "expectedChecks": [ … ] },
  "trace": { … }, "meta": { … } }
```

`contractVersion / requestId / baseTurn` 由服务端权威回填；模型只输出 `operations / summary / expectedChecks`。

错误映射（fail-closed）：

| 情况 | HTTP | code |
|---|---|---|
| 请求体非法/未知键/图片非法 | 400 | `CODE_TURN_REQUEST_INVALID`、`CODE_TURN_CONTRACT_MISMATCH`、`CODE_TURN_IMAGE_*` |
| 提案非法（含越界、未知 op、路径逃逸、`{"operations":[]}` 信息不足） | 422 | `CODE_EDIT_*` |
| 模型输出截断（`finish_reason=length`） | 502 | `CODE_TURN_MODEL_TRUNCATED`（**整轮作废，残片绝不解析**） |
| 墙钟超时 | 502 | `CODE_TURN_TIME_LIMIT` |
| 模型不可用/鉴权失败/空响应 | 502 | `CODE_TURN_MODEL_UNAVAILABLE` |
| 客户端取消 | 499 | `CODE_TURN_ABORTED` |

服务端**零磁盘写入**、不返回绝对路径、不返回整段源码。

### 3.1 模型能查到的事实：能力快照（`capabilities.snapshot.json`）

提示词不再靠"猜我们有什么"，而是从打包快照机械注入（`npm run frontend:capabilities:check` 防漂移）：

| 分区 | 内容 | 用途 |
|---|---|---|
| `components` | 10 条，**只允许** `props`/`events` 两个键 | 页面口径的组件事实（多一个键 `loadFrontendFacts()` 会整体 fail-closed） |
| `componentLibrary` | 14 条：`properties`（带类型）、`props`、`events`、`slot`、`usage`（可直接抄的 WXML 字符串） | 组件契约 + 用法示例 |
| `services` | 68 条：`module/name/kind/params/httpMethod/httpPath/returns` | 已有接口怎么调（`purpose` 只来自源码 JSDoc，缺就为 `null`，**不编造**） |
| `domain` / `state` | 10 / 2 条 | 领域模块与状态形状 |
| `backendRoutes` | 57 条：`method/path/controller/handler` | 后端已实现路由全表 |
| `assets` | **8 条**：`path/kind/bytes/usedBy` | 见下方口径 |

**`assets` 口径（硬约束，已写成生成器里的拦截）**：只扫 Base 真源
`templates/base/ordering-base/1.0.0/src/assets/**`（当前 8 个 `assets/tabbar/*.png`）。
`miniprogram/` 镜像独有的 `assets/tabbar/*.svg` 与 `components/poster-carousel/*` 属**用户资产，绝不进快照** ——
快照只能回答"base 真源里有什么"，把镜像资产写进去等于让模型引用一个真源里不存在的路径，编译必挂。
（`kind==='svg'` 或路径含 `poster-carousel` 时生成器直接 fail closed。）

**快照顶层键的登记不变式**：生成器导出 `FRONTEND_SNAPSHOT_FACT_KEYS` / `FRONTEND_SNAPSHOT_NON_FACTS_KEYS`，
`scripts/frontend-contract-cases.cjs` 与 `desktop/frontend-reconstruct/materialize.cjs` 都 require 它，
不再各写一份剥离表。新增顶层分区必须登记，否则生成期 `validateSnapshotKeyRegistry` 直接 fail closed 并点名
（2026-12-07 之前没有这层拦截，导致"快照加分区 → DSL 链路 6 个测试变红"，见 §10）。

### 3.2 工具循环：模型自己查，不靠提示词猜

轮次 ≥ 2 时模型挂 7 个**只读**契约工具（`code-turn.tools.ts`），零 IO、零网络，全部从能力快照读：

| 工具 | 返回 |
|---|---|
| `list_components` | 14 个组件 id + 一行用途 |
| `get_component_contract` | 单个组件的 `properties`（带类型）/`props`/`events`/`slot`/`usage` |
| `list_services` | 68 个 service 导出的 `module/name/httpMethod/httpPath` |
| `get_service_contract` | 单个 service 的参数名与顺序、返回值形状、包装的接口 |
| `get_backend_routes` | 57 条后端路由 `method/path/controller/handler` |
| `get_store_shape` | `cart-store` / `visit-store` 的字段与 action |
| `list_data_paths` | 21 条可引用的页面数据路径 |

预算走 runtime 的统一预算单源（`runtime/turn-budget.ts` 的 `resolveTurnBudget()`，数值只来自
`agent-loop.ts` 的 `DEFAULT_AGENT_RUN_LIMITS`）：模型调用 ≤6、工具调用 ≤6。
失败反馈与 trace 分别走 `runtime/turn-issue.ts` / `runtime/trace-sink.ts`（设计与迁移边界见
`agent-runtime-turn-runner.md`；该文档里描述的单轮骨架文件已于 H7 删除，H3 实际落在 `runAgent` 上）。
**预算耗尽必须返回 5xx + 明确的 `CODE_TURN_*`，禁止复用旧表把它映射成 429** —— 429 读起来像"被限流、等会再试"，
而真相是"模型打转"。这条有测试断言守着（`assert.notStrictEqual(status, 429)`）。

失败回灌**只有一条通道**：`runtime/turn-issue.ts` 的归一器，输出 `{path, code, message, hint?, severity?}`。
message 为中文、非空、≤240 字符，必须带「期望 / 实际」，同一 `code+path` 重复时带「第 N 次…换一种做法」；
剔除 6 类禁止内容（盘符路径、`file://`、UNC、密钥样式、base64 长串、完整源码片段）、内部 `http(s)` 地址与协议相对地址；
**POSIX 规则只剔系统根**（`/Users`、`/home`、`/var`…），`/api/v1/orders` 这类相对路由必须原样保留 —— 模型需要它。
`trace` 结构化落盘（`runtime/trace-sink.ts`），路径脱敏，**永不回灌进 messages**。

### 3.3 守卫类测试的两条纪律（2026-12-07 从两次翻车里总结）

1. **断言要量在裁剪之前。** 工具返回 `clipped(payload)`，返回体结构上永远 ≤ 上限；若断言「返回值字节 ≤ 70%×上限」，
   量的是**裁剪后的皮**而不是裁剪前的肉 —— 触发裁剪时它反而会通过（返回体 ≤ 上限，但结构化字段全没了）。
   所以这类不变式必须量原始 payload（`buildRawToolPayload`），并**另加一条「裁剪器不该被用到」的断言**
   （真实快照下任何合法调用都不得出现 `truncated:true`）。
2. **守卫必须证明自己会咬人。** 每条守卫测试都要配一次变异：故意把被守的写法改坏，确认**红在正确位置**
   （断言消息点名到具体工具/字段/规则）。红得含混、或"碰巧红"的，一律按"不会咬人"处理。

本仓库已有的此类守卫：快照顶层键登记（生成期 fail closed）、预算单一源扫描、工具自检表（工具名集合断言）、
`FRONTEND_DSL_ENABLED` 单开关、以及上面这两条。

三条可复用的判据（2026-12-07 复核者提出并经实测验证）：

- **"量在裁剪前"的判据不是"变异后有红色"**，而是：变异后**报出的数字必须是裁剪前的原始量**，
  且**同一次变异里返回体仍 ≤ 上限**（即"只量返回体"会通过）。做变异时把增量控制在 70%~100% 之间，
  一旦超过 100% 裁剪器就会介入、返回体变小，证明力反而下降。
- **覆盖 ≠ 咬人**。两条断言可以都"覆盖了某工具"，却只有一条抓得住真实的失败形态
  （例：`E9` 与 `E10` 都覆盖 service，但 `E9` 的合法格恰好绕开 `params:null` 那 3 条）。
  所以验收必须写清「能抓**哪种数据形态**的失败」，而不是「覆盖了某工具」。
- **"仍然存在 / 仍被引用 / 还没改"这类陈述，必须是本会话跑过的 grep 输出**；任务自述、上一轮结论、
  他人的报备只能算"待验证线索"。并且**代码现状与哈希必须同源同次产出** ——
  只把纪律用在哈希上，就会得到"哈希是新的、文字是旧的"这种错配。

---

## 4. 桌面沙箱：`desktop/frontend-reconstruct/code-edit.cjs` + `code-edit-policy.cjs`

- `applyProposal({ proposal, attemptDir, root?=attemptDir/candidate, userDataDir?, allowlistFile?, urlAllowlist?, logger? })`
  → `{ ok, applied, rejected[], files[], snapshot, stats }`。
- **全或无**：先在内存虚拟视图里跑完整轮校验，任一 op 非法则整轮**零写入**、不留快照目录。
- 路径防护：仅允许 attempt 内 `src/pages/**`、`src/components/**`；拒绝绝对路径、盘符、UNC、`..`、反斜杠、
  尾部点/空格、ADS、`%2e%2e`、NUL、junction/symlink 指向外部；禁改清单全部拦截。
- 内容扫描（命中即整轮拒）：`eval`/`new Function`、外部包 `require`（相对路径放行）、`child_process`/`exec`、
  `wx.requestPayment|login|getUserProfile`、明文密钥模式、内联 base64 dataURL。
- 域名白名单：来源优先级 `urlAllowlist` > `allowlistFile` > `<userDataDir>/frontend-code-edit/request-domains.json`
  （`schemaVersion=frontend-code-edit-request-domains.v1`，`hosts` 只收纯域名或 `*.父域`，**不收 IP**）。
  **缺失/非法/空列表 = fail-closed**：一切 `http(s)://` 绝对地址请求被拒（相对 URL 放行）。
- 快照与回滚：`createSnapshot / loadSnapshot / rollback`，快照落 `<attemptDir>/.code-edit-snapshots/<id>/`
  （清单 + 内容寻址 blob，**不含正文**）；回滚是字节级（复算 sha256）、删除快照后新增文件、清理空目录。
  对外只回 `snapshotDir='.code-edit-snapshots/<id>'` 相对标识，**不回绝对路径**。

---

## 5. 循环：`desktop/frontend-reconstruct/code-loop.cjs`

`runCodeLoop({ attemptDir|start, targetPages, images, instructions, maxRounds, wallClockMs, evidenceDir, signal, transport, dryRun, verify, applyEdit?, reproject?, rollback?, compare?, onEvent? })`

每轮顺序（缺一不可）：

1. `code-turn`（服务端提案）
2. `applyProposal`（写前快照 → 落盘）
3. **投影刷新**：`materialize` 会把候选同时写进 `candidate/`（可编辑）与 `overlay/`（Composer 真正读的副本）。
   改完 `candidate/` 必须重建 overlay（`code-edit-overlays/overlay-<round>`），否则后续编译/微信验证会**对着旧副本通过**。
   重建失败即 FAIL 并回滚，绝不拿旧 overlay 冒充验证。
4. `dryRun`（Composer + mini:check + 一致性）

> 2026-12-13 起：循环在第 4 步之后就返回候选，**不再执行**下面 5/6（`verifyRuntime` / `compareObservable`）。
> 5. `verifyRuntime`（微信真实编译 + 截图）—— 已下线，不再调用
> 6. `compareObservable`（只对照可观察项）—— 已下线，不再调用
>
> 历史口径（保留说明，勿照此实现）：下面的 `PASS`/`BLOCKED` 行描述的是下线前的脚本验收语义。

终态与失败处理：

| 情况 | 终态 |
|---|---|
| **候选已落盘（当前唯一成功路径）** | `NOT_RUN` + `CODE_LOOP_PREVIEW_ONLY`（附 `staticOk`/issues） |
| 静态编译未通过 | 仍是 `NOT_RUN` + `CODE_LOOP_PREVIEW_ONLY`，summary 明写「本地静态编译未通过」 |
| 历史：verify `PASS` 且可观察项通过 | `PASS`（已下线，无调用方） |
| 历史：微信工具不可用 | `BLOCKED`（已下线，无调用方） |
| 历史：默认 compare 拿不到真实微信截图 | 不给 PASS（`RUNTIME_SCREENSHOT_MISSING`）（已下线） |
| 422（含 `{"operations":[]}` 空提案） | 计失败轮次 + 回灌；**连续两轮 → `FAIL`**（不是 BLOCKED） |
| 截断/超时 | 不重试同一提案、计轮次；连续两轮 → `FAIL` + 回滚 |
| 400 请求非法 | `FAIL` 快速终止（本地编排缺陷，不重试） |
| 取消 | 取消路径 + 回滚，不计 PASS |
| 超轮次 / 其它失败 | 回滚**最近一轮**写前快照 |

轮次默认 3、硬上限 5（取自契约，越界或非整数 → `CONFIG_INVALID`，不静默夹取）；墙钟默认 10 分钟。

证据：`<attemptDir>/code-loop/code-loop.json` 与 `round-N/round.json`，只落 request 摘要（requestId/turn/字节数/
文件清单）、proposal 的 op/path/字节/增删行数、apply 元数据与 snapshotId、projection 摘要、dryRun/verify/observable
结论与**截图相对路径**；**不含** base64、源码正文、完整 prompt、密钥、绝对路径。

### 5.1 证据可对齐性（H9：每轮零原文摘要）

一次真实运行只可能给我们有限的验证机会，因此证据要能回答一个问题：**「这次运行能不能与重放对齐？」**
为此 `round.json` 每轮额外登记 4 类**标量摘要**（不做 T-B 的原文落盘）：

| 字段 | 内容 | 用途 |
|---|---|---|
| `proposalDigest` | 规范化提案 JSON（键排序后的确定性 JSON）的 `sha256:` | 判断重放产出的提案是否与当时那次**同形** |
| `proposal.operations[].sha256` | 每条操作的**正文摘要**：`write` 取 `content`、`patch` 取 `unifiedDiff`、`delete` 等无正文操作固定取空串摘要 | 逐文件比对「这条改动是不是同一条」，不需要正文即可定位差异 |
| `imageDigest` | `{mime,width,height,sha256}`，`sha256` 是**解码后字节**的摘要；无参考图为 `null` | 参考图换一张就该重新对齐；宽高可从文件头解出（PNG/JPEG/WebP），解不出给 `null` |
| `instructionsDigest` | `{chars,sha256}`，按**实际发送形态**（trim + 契约上限截断）计算 | 补充要求变了但字面几乎一样时仍能区分 |
| `capabilitiesSha256Local` | 桌面包内 `server/src/agent/frontend-reconstruct/capabilities.snapshot.json` 的文件 `sha256:`；不可读为 `null` | 判断「模型看到的能力目录」是否被换过。字段名带 `Local` 是因为这是**本地包**里那份；**服务端侧快照哈希待 T-B 对齐** |

为什么这些摘要可以用来自证：它们全部是**单向摘要 + 计数**，不含提案正文、不含提示词原文、
不含参考图 base64 / dataURL、不含源码片段。守卫测试（`test/frontend-code-edit.loop.test.cjs` 的
「对齐摘要」用例组）会递归扫这一轮的键与值，出现 ≥200 字符的 base64 连续段、`data:image`、
`<view` / `wx:for` / `Page(` 任一即红。

**失败轮同样保留摘要**：摘要在 `applyEdit` **之前**就写进 `round.json`，而 `finalize()` 的非 PASS 回滚只恢复
`candidate/` 里的正文（`rollback` 不碰证据目录）。所以「最需要诊断的那一轮」即使被回滚，
`proposalDigest` 与逐操作 `sha256` 仍然在——这正是回滚不得抹掉摘要的原因（有真实回滚用例守着）。

适用范围（诚实边界）：

- **纯重放**成立的部分：提案形态、逐文件改动、参考图、补充要求、能力快照 —— 只要这 5 项摘要一致，
  同一份输入在同样的桌面包与提示词版本下应产出同形提案；摘要不一致就说明当时的输入不同，别把差异当模型行为。
- **只能半重放**的部分：模型返回的 `messages` / 工具观测 / 温度等采样细节**不在本层摘要里**。
  其中「模型那一步」的原文证据由 §5.3 的服务端诊断捕获补（默认关闭、按环境变量开启、图片只留指纹）；
  采样温度等适配器侧参数仍不落盘，因此「模型当时到底怎么想」只能靠 capture 的输入/输出原文 + 重跑对照推断，
  不能逐字节重放。
- 微信运行时与 Composer dry-run 的证据仍只有结论与截图相对路径，不构成逐像素重放。

### 5.2 原文层：`<attemptDir>/replay/` + 离线重放器（H10）

H9 的摘要只能证明「输入同形」，不能重放。用户在 2026-12-07 明确同意加**原文层**（"现在就加原文层"），
前提是：只落本机 attempt 目录、不进安装包、不上传、过程卡明示。于是每轮额外落一份：

```
<attemptDir>/replay/round-<n>.json      # 原文层（目录 0700 / 文件 0600，NTFS 上 chmod 语义有限，尽力而为）
```

内容（`schemaVersion = frontend-code-loop-replay.v1`）：

| 字段 | 内容 | 说明 |
|---|---|---|
| `proposal` | **完整提案正文**：`operations[].{op,path,content,unifiedDiff}` 原样 + `summary` | 重放唯一需要「固定住」的东西 |
| `request` | `requestId/turn/targetPages/instructions` 原样、`issues` 全文、`candidateFiles[].{path,digest,bytes,content}`（content 见 §5.4） | 本轮模型那一步的输入（供对照，不参与我们这层的判定） |
| `request.images` | **只有 `imageDigest`**（`{mime,width,height,sha256}`） | 参考图 base64 绝不落盘 |
| `steps` | `apply/projection/dryRun/verify/observable` 各步结果 | 与 `round.json` 同节奏刷新 |
| 其余 | `status`、`proposalDigest/instructionsDigest/imageDigest/capabilitiesSha256Local` | 与 §5.1 的摘要一一对应 |

**失败轮同样落盘**：摘要在 `applyEdit` **之前**写、`steps` 随各步刷新，而 `finalize()` 的非 PASS 分支只回滚
`candidate/` 正文（`rollback` 不碰 `replay/`）。所以「最需要诊断的那一轮」即使被回滚，提案全文仍在
（有真实回滚用例守着）。`replayDir: null` 可显式关闭；目录越出 attempt 一律拒绝。

**离线重放器**：`node scripts/frontend-replay.cjs --attempt <attemptDir> --round <n> [--runtime] [--keep-work] [--json]`

1. 读 `replay/round-<n>.json`；把**整个 attempt 目录**复制到 `<attemptDir>/.replay-work/round-<n>/`
   （复制时排除 `code-loop/`、`replay/`、`code-edit-overlays/`），再用该轮 code-edit **写前快照**把工作树
   退回「应用之前」——**绝不就地重放**；
2. 把模型那一步固定成「回放 capture 里的提案」（`transport` 就是回放函数，**不出网、不调模型**），
   其余全部跑生产代码：code-edit 落盘 → **投影刷新** → Composer dry-run →（`--runtime`）微信 verify → compare；
3. 打印与 `code-loop/round-<n>/round.json` 的**逐步对照**（apply/projection/dryRun/verify/observable + 终态），
   退出码：`0` 一致 / `1` 不一致或污染 / `2` 参数错误 / `3` 无法重放。

两条「防表演」自证（重放器不可能把结果改「好」）：

- **只读 capture**：重放前后对 `replay/round-<n>.json` 重算 sha256，必须一致；
- **不就地重放**：原 `candidate/` 的树摘要在重放前后必须一致（重放在副本里做）。

**因果判据**（`test/frontend-code-edit.replay.test.cjs`）：同一份 capture、同一份 deps 连跑两次，结果必须逐字一致；
把投影刷新「跳过但仍声称成功」→ 必然在 **dry-run** 这一步失败（拿旧副本验），把投影刷新改成直接报错 →
失败形态换到 **projection** 这一步；还原后必须回到与基准完全相同的 PASS 形态。两次结果相反且失败形态稳定，
才算重放真的能定因果。

**纯重放能验证什么、不能验证什么**：

- 能：code-edit 落盘与回滚、投影刷新、Composer dry-run / mini:check、微信 verify 的调用与结论归一、
  可观察项对照、以及这些步骤之间的**串接顺序**是否被改坏（把某步跳过或改假，重放立刻翻结果）。
- 不能：**提示词/工具循环/采样**这类「模型那一步」的改动 —— 原文层里没有 `messages`、没有工具观测、
  也没有参考图 base64，因此那类改动只能**半重放**（用同一份 capture 重跑模型再对照摘要），属于下一步
  （T-B 的服务端 capture sink）；重放也无法证明「当时模型为什么这么写」。
- 另外：原文层只在本机 attempt 目录里，**不上传、不进安装包**；过程卡只显示 `replay/round-<n>.json` 的
  相对位置与摘要，不显示正文。

### 5.3 服务端诊断捕获（H11）：模型那一步的证据

`replay/` 是**纯重放**我们这层（不调模型、不出网）。要回答「模型当时看到了什么、回了什么」，
还需要服务端那一半证据：`server/src/agent/frontend-reconstruct/code-turn-capture.ts`。

**默认关闭，零写入**。只有设置了环境变量才启用：

```powershell
# captain 排查真实失败时用：目录必须已存在（本模块不自动创建），且必须在仓库外
$env:FRONTEND_CODE_TURN_CAPTURE_DIR = "$env:APPDATA\smartshop\frontend-code-edit\capture"
cd server; npm run start:dev
```

- 未设置时**模块一次 fs 调用都不发生**（不 `stat`、不 `mkdir`、不建流）——AGENTS.md 里
  「服务端零磁盘写入」这条安全性质不能因为一个诊断工具而破掉：既有 C16 会静态扫那 5 个 code-turn
  源文件里的 fs token，另有一条用例用「陷阱 fs」断言未启用时连 `existsSync` 都没被调用。
  （本模块是全链路唯一带 fs 的那个文件，所以 `C16` 尚未覆盖它 —— 见 §10 的 L13 遗留。）
- 设置后「一次 code-turn 一个文件」：`<dir>/<请求级 requestId>-turn-<n>.ndjson`
  （文件名用 `X-Request-Id` 那条请求级 id，不是 body 里可重复的业务 id，否则重跑同一 attempt 会互相覆盖）：每行一个事件：
  | 事件 | 内容 |
  |---|---|
  | `capture_start` | `codeRequestId`（body 里的业务 id，用来和 `replay/round-<n>.json` 对齐）、`systemPromptSha256/Chars`、`userText`（模型实际读到的权威事实 + 规则 + issues，**图片已换成指纹**）、`issues`（传回前的那几行 `- [CODE_EDIT_*] path：…`）、`imageDigest`、`facts` 计数 |
  | `model_call`（每轮一行） | `step`、`attempt`、`finishReason`、`truncated`、`degraded`、`emptyReplyNudge`、`usage`、`latencyMs`、`contentChars`、**`content` 原文**、`toolCalls[{name,argsSha256,argsChars,args}]` |
  | `run_end` | `status/stopReason/modelCalls/toolCallCount/toolNames/usage/latencyMs/truncated/degraded` |
  | `failure` | 失败也留证据：`code`（上游真实原因，如 `DEEPSEEK_UNAVAILABLE`）+ `message`；wire 上的 `CODE_TURN_*` 是映射后的码 |
  | `wire` | 只记摘要（`outcome/operations/payloadBytes/stopReason/modelCalls/latencyMs`），不重复落响应正文 |
- **`degraded` 两处语义不同，别混读**（刻意如此，不是笔误）：
  `model_call.degraded` = **本轮有没有产出可用东西** —— `truncated === true`，或本轮既没有工具调用、正文又为空
  （空回复提示那一轮）；`run_end.degraded` = 运行级布尔，就是 `AgentRunResult.degraded`（非正常完成或最终回复为空）。
  诊断要回答的是「**哪一轮**废了」，所以每轮那个字段按轮判定，不能拿运行级语义去解读它。
- **`failure.code` 记上游真实原因，wire 上是映射后的码**：`DEEPSEEK_UNAVAILABLE → CODE_TURN_MODEL_UNAVAILABLE`
  这层映射是我们自己做的；只留映射后的码，排查会一直在「是不是我们映射错了」上打转。两层都留才构成证据链。
- **绝不写图片 base64**：参考图在请求里是 data URL，落盘前所有字符串都过一遍
  `replaceImageDataUrls()`（换成一行的 `<imageDigest:sha256:…;base64Chars:…>` 占位），
  这是执行点的硬保证，不是「模型输出里应该没有图」的假设。
- **不改 wire**：捕获只写本机文件，200 响应仍是那 7 个键、不含 `messages`（有用例守着）。
- **目录安全**：必须已存在且可写；落在仓库内、或路径含 `templates/`、`miniprogram/` 段一律抛错拒绝；
  文件权限 `0o600` 尽力而为（Windows 上 chmod 语义有限）；目录非法时服务端启动即失败——要了证据却没有证据，
  比起不来更危险。

**分工（谁负责哪一段）**：

| 层 | 产物 | 能证明 | 不能证明 |
|---|---|---|---|
| 桌面 `replay/round-<n>.json` + 离线重放器 | 提案全文 + 各步结果 | 我们这层（落盘/投影/dry-run/微信 verify/可观察项）的串接与结论 | 模型那一步（提示词/工具循环/采样） |
| 服务端 `capture/*.ndjson` | 模型每轮的输入与输出原文 + 工具调用序列 | 模型那一步：看图是否看懂、有没有先查契约、提案原文长什么样 | 桌面落盘与微信运行时（与模型无关的那半） |

两边按 `codeRequestId` + `turn` 对齐，按 `imageDigest`、`instructionsChars`、`capabilitiesSha256Local`
判断「输入是不是同一次」。两者都只在本机：**不上传、不进安装包、过程卡不显示正文**。

诚实边界：这份捕获是**诊断工具**，不是产品功能；默认关闭时它不改变任何行为。
有了它也只能把失败**归到哪一层**，不能证明「模型就是错的」——归层之后仍要拿真实参考图重跑对照。

**证据已知会断一处（L14）**：模型在 `runAgent` 内部抛错时**不保留 messages**
（这一层没开 `preserveResultOnModelError`，开了会把 502 的 `reason` 语义换掉 → 动 wire）。
所以「第 3 轮突然 401 / 上游抖动」这类事故，capture 里只有 `capture_start` + `failure` 两行，
**前几轮 assistant 原文会丢**。排查时不要假设证据完整：先看 `failure.code` 判定是哪一层，
需要前几轮原文时只能重跑（同样输入 + 同 `turn`）再抓一次。要补齐须改 runtime 契约，属独立设计。

---

### 5.4 让模型真的能「按参考图重做」（2026-12-14，三处一起改）

**事故现象**：用户上传参考图跑完预览，导出/预览的界面**和 Base 模板一模一样**。
证据链是干净的——那一轮 `operationsCount: 1`（`patch pages/home/index.wxss`，+32 行）、`apply.ok:true`、
`issues: []`、**零拒收**。也就是说链路没错，是模型只做了「追加 32 行 CSS」这一步就没机会了。

**根因是三条约束叠在一起**（不是某一个 bug）：

1. **模型看不见自己要改的页面**：请求只送 `path/bytes/digest`，提示词也写明「不送源码」。
   看不见原文的模型不敢整页重写，最省事的合规动作就是追加样式。
2. **一轮定生死**：预览模式「第一轮能落盘就收工」，微调也算成功，半成品直接被当成最终候选。
3. **禁止新建组件**：连「拆出自己的组件」这条出路也被沙箱挡了（`DUPLICATE_COMPONENT`，整轮零写入）。

**本次三处改动（同一次交付）**：

| # | 改动 | 落点 |
|---|---|---|
| 1 | 目标页正文随请求下发 | 契约 `requestLimits.maxFileContentChars=12000` / `maxTotalFileContentChars=16000`；`code-loop.cjs#attachTargetPageSources` 只读 `pages/<目标页>/index.{wxml,wxss,json,js}`（清单里没有就补一条）；`prioritizeCandidateFiles` 让目标页在 32 条上限内永远排最前；服务端 `code-edit-schema.ts#parseFileContent` 校验并保留换行（不 trim）；`code-turn-prompt.ts` 输出「目标页面当前源码」一节 |
| 2 | 默认指令 + 「不算结构性就再来一轮」 | `code-loop.cjs`：`DEFAULT_PREVIEW_INSTRUCTIONS`（用户没写要求时的默认预期）、`previewStepSize()`（动过 `.wxml/.json` 或写了 ≥2 个文件才算结构性）、`PREVIEW_CONTINUE_NUDGE`（连改非结构性时把「重做版式」排成下一轮） |
| 3 | 允许新建/删除组件 | `code-edit-policy.cjs` 删除 `isNewComponent` 守卫；`code-edit.cjs` 不再传该选项；提示词改为「可以新建组件，但要在目标页 `index.json` 的 `usingComponents` 注册，且不许留两套同职责实现」 |

**wire 与上限（#1 的硬边界）**：

- `candidateFiles[]` 允许的键固定为 `path/bytes/digest/summary/excerpt/content`，其它键（`data`/`text`/`source`…）**整包 400**，
  「换个名字再送源码」照样进不来（`assertExactKeys`）。
- 单文件 12000 字符、整轮 16000 字符，超出即 `requestInvalid`（**不静默截断成半截源码**）；
  整轮总量刻意小于 `maxUserTextChars=30000`：否则源码会把硬规则和用户要求挤出提示词。
  合计超限时宿主是「整份跳过下一个文件」，不是截断；拼不出来就交给 `patch` 局部改。
- 只有**目标页**文件带正文；其余文件仍是路径 + 有界摘要。图片（base64）与正文不会同时膨胀：
  图片本来就只进 `images`，且证据里只留 `imageDigest`。
- **清单截断必须先排序**（`prioritizeCandidateFiles`）：`listTree` 按字母序，`components/` 排在 `pages/` 前面，
  32 条上限以前直接把目标页挤掉——模型连页面文件名都没见过。现在「已带正文 > 目标页目录 > 其它」，
  `defaultListCandidateFiles` 也不再边收集边截断（先收全、排序、再截）。
  非目标页仍可能被截断：这一层只保证「要改的页面一定在清单里」。
- 提示词预算：源码块**先占预算**，宁可裁候选清单，也不裁要改的源码。

**轮次语义（#2 的硬边界）**：

- `previewStepSize()` 只影响「要不要再来一轮」，**不影响验收**：终态仍是 `NOT_RUN` + `CODE_LOOP_PREVIEW_ONLY`，
  脚本永远不写 `PASS`，也永远不替用户决定采用。
- `round.json` 的 `preview.step = { touched, structural }` 是这一轮的**事实**，事后能解释「为什么跑了第二轮」。
- 继续条件同时要求 `round < maxRounds`（默认 3 / 上限 5，取自契约）且未被取消；用完轮次就按当前候选收工。
- 第二轮起下发的 `instructions` = `PREVIEW_CONTINUE_NUDGE` + 用户原始要求（≤500 字符，超长按契约上限裁剪），
  并写进 `round.json.instructionsDigest`；**模型那一步的输入在证据里可对齐**（`replay/round-N.json.request`）。
- 用户写了要求时**不会**被默认指令顶掉：默认值只在 `instructions` 为空且 `previewOnly===true` 时生效。

**新建/删除组件（#3 的硬边界）**：写白名单仍是 `pages/**` + `components/**`；`app.*`、`project.config.json`、
`env.js`、`sitemap.json`、`templates/**`、`miniprogram/**` 照旧拒收（**不许改 `app.json` 的 pages**）。
删掉仍被页面引用的组件会 dry-run 报错并回灌，不会悄悄产出坏候选；是否采用仍由用户决定。

**这次没有证明的事**：真实模型在新输入下是否真的会整页重写、效果是否像参考图 —— 仍是用户拿真实参考图跑一遍才知道，
文档不声称已达标。

---

## 6. IPC / preload / UI

- 通道：`frontend:run-code-loop`；preload 暴露 `runCodeLoop(payload)`。
- **默认不注册**：`createFrontendReconstructIpc` 只有 `enableCodeLoop: true` 或注入 `codeLoopTransport` 时才追加该通道，
  以保住既有 8 个通道的冻结断言。`desktop/main.cjs` 已显式开启（这是唯一端到端开关）。
- payload 白名单 9 键：`projectId / runId / attempt / mode / targetPages / image / instructions / maxRounds / wallClockMs`
  （+ 内部 `previewOnly`，生产恒为 `true`）；未知键拒（含 `dir`）。身份与归属由既有 `resolveAttempt` 校验。
- 返回体只含 `status / code / summary / rounds / turns / issues / rollback / evidenceRelative / runId / attempt /
  candidateGenerated / staticOk`；**`ok` 恒为 false**（脚本结论不当验收，2026-12-13 起），
  候选是否落盘看 `candidateGenerated`，`staticOk`/`issues` 只是事实。
- 进度复用既有 `frontend:progress`，阶段映射：`start→materialize、round→plan、apply→edit、project→write、
  dry-run→compose、verify→wechat、observable、done`；取消复用既有 `frontend:cancel-run`（按 runId）。
- 回灌前在 IPC 边界按契约 `ERROR_CODE_PATTERN` 归一：小写码（`invalid`/`missing.slot`）→ `CODE_LOOP_*`，
  原码只进脱敏 message，`issues` 严格 `{code,path?,message?}` 三键（服务端只认这三个键）。
- UI：入口在「页面骨架 → 参考图重构」内的「AI 直接改代码（实验）」开关；过程卡只显示轮次 `n/N`、状态、耗时、
  受控阶段标签；候选落盘后按钮文案是「验收并采用 · 继续制作」（DSL 模式为「采用候选 · 按这个骨架继续制作」），
  采用不需要任何脚本结论（`staticOk` 只是事实）；持久化只存摘要（模式/轮次/状态/耗时/runId/attempt/步骤），
  重开项目一律 `NOT_RUN`。通道不存在时显示「实验通道暂不可用（未开启）」并禁用启动。

UI 文案映射（`describeCodeEditFailure`）：422→「本轮没有生成可用候选」；502→截断 / 超时 / 模型不可用；499→已取消；
`BLOCKED`→候选生成 BLOCKED（未验收）；`CODE_LOOP_PREVIEW_ONLY`→「候选已生成：请预览确认，验收由你完成」。

### 6.1 采用之后：导出与「微信预览」的产物口径（A1，2026-12-14）

采用的是「AI 直接改代码」候选时，导出走**整棵复制**（`desktop/composer-ipc.cjs` 的 `copyDirectCandidate`），
产物是用户验收的那份候选工程，**不是 Composer 产物**：没有 `composition.lock.json`，也没有 `生成报告.md`。
所以下游不能再按 Composer 的「清单口径」要求它。

两条口径的分叉点（**只在这里分叉**，别在别处再写一套）：

| 环节 | Composer 产物 | 直接代码候选产物 |
| --- | --- | --- |
| 身份判定 | `composition.lock.json` + `generation-report.json` 齐全 | `generation-report.json` 的 `source: frontend-code-candidate`（`output-consistency.detectDirectProduct`） |
| AppID 写入 | `applyAppid`：按清单重算 files/tree + 回填 lock/report + 侧车 | `applyAppidToDirectProduct`：只写 `project.config.json`，重算候选树摘要写回报告，侧车 `schemaVersion: appid-postprocess-direct.v1` 如实说明「无 Composer 摘要可回填」 |
| 预览前一致性 | `inspectOutput`（清单口径 + deep verifyOutput） | `inspectDirectProduct`：config 可解析 + AppID 匹配 + 树摘要（排除元数据）与报告一致 |
| 打开开发者工具 | `inspectDevtoolsTarget({requireComposer:true})` | 同上，但 `directCandidate: true` 时不要求 lock；仍要求正式 AppID |

口径要点：

- **绝不伪造 `composition.lock.json`**：直接候选没有摘要，写一份假的只会让后续所有校验失去意义。
- 同值 AppID 不重复写盘（`unchanged: true`）：候选工程本来就带正式 AppID 时，这一步是"无事可做"。
- 树摘要口径固定排除元数据文件（`DIRECT_PRODUCT_META_FILES`：lock / report / 生成报告.md / 侧车），
  与 Composer `outputDigest` 的排除清单同义；导出后被手改仍会被判 `OUTPUT_TREE_MISMATCH`。
- 身份是**启发式**：只看 `generation-report.json.source`，不是沙箱级隔离（渲染进程无写盘通道，故够用）。


---

## 7. 安全边界与**已知限制**（不要当能力承诺）

1. **服务端零写盘**：文件只由桌面主进程写，且只写应用私有 attempt 目录。
2. **不碰正式资产**：不写 `templates/**`、不改 `miniprogram/`、不动全局 Registry；采用后才进私有 overlay，
   正式入库仍走 `wechat-template-builder`。
3. **文件级 symlink 检测在本机 BLOCKED**：Windows 创建文件 symlink 需要特权（EPERM），该断言被跳过，
   **不得算已验证**；目录 junction 用例是真实跑通的。
4. **域名白名单只挡字面量绝对 URL**：`'https://' + host` 这类拼接不会被静态扫描抓住，运行时仍可能请求非白名单域名；
   沙箱不是网络隔离层。
5. **内容扫描是启发式**：正则命中即拒，但无法证明"没有危险代码"。
6. **`--check` 只比文件、不比差异**：漂移时点名文件，不给 diff。
7. **同一 attempt 重跑**：`defaultReproject` 用 `overlay-<round>` 新目录（`wx` 语义），同一 attempt 重复运行会
   `PROJECTION_FAILED`（fail-closed，不覆盖旧副本）。需要重跑请开新 attempt。

---

## 8. 人工步骤（用户侧）

1. **服务端**：`npm run server:dev`，并配置 DeepSeek（401 会表现为"模型不可用"，不是崩溃）。
2. **微信开发者工具**（**已不需要**）：验收改由用户自己完成，脚本不再调用开发者工具；
   想手动核对产物时再用 `npm run frontend:verify -- --attempt <dir> --runtime`（可选、不影响采用）。
3. **域名白名单**（可选，不配就 fail-closed）：`<userData>/frontend-code-edit/request-domains.json`，
   例如 `{"schemaVersion":"frontend-code-edit-request-domains.v1","hosts":["api.example.com"]}`。
4. **跑一次实验模式**：进入「页面骨架 → 参考图重构」→ 生成骨架 → 打开「AI 直接改代码（实验）」→ 启动 →
   观察过程卡轮次/状态 → 候选落盘后自己在预览里验收，满意就点「验收并采用」（可撤销）。
5. **证据位置**：`<userData>/projects/<projectId>/frontend-runs/<runId>/attempts/attempt-<n>/code-loop/`
   与同 attempt 的 `candidate/`。

---

## 9. 验证状态（截至本次交付）

| 项 | 状态 |
|---|---|
| 契约 + 生成器 + 契约测试（10 条） | ✅ 通过（独立复核，含变异测试自证非空转） |
| 服务端 code-turn（32 条 vitest，含 7 工具自检表 E9/E10） | ✅ 通过（t37 复核发现 `list_services` 必抛并打回，t38 修复 + 变异验证后待 t39 复审） |
| 统一 turn-runner（`turn-budget`/`turn-issue`/`trace-sink`/`turn-stop-reasons`） | ✅ 通过（t36 复核：910→918 用例全绿、既有四条链路 diff 为空；`runTurn` 因零生产调用者由 t40 删除） |
| 桌面沙箱（16 条 node:test） | ✅ 通过（修复后复审；含对抗探针） |
| 桌面 Base 起点物化（12 条） | ✅ 通过（137 文件全量复制 + 逐字节 sha256） |
| code-loop（18 条 node:test） | ✅ 通过（含投影刷新、终态真实性、回滚） |
| IPC 通道（10 条 channel 测试） | ✅ 通过（启用 9 键 payload / 未启用 8；返回体回传 `runId`+`attempt`） |
| UI 单按钮流程与过程卡（23 条） | ✅ 通过（`npm run build` 通过；DSL 三按钮由 `FRONTEND_DSL_ENABLED=false` 整体隐藏） |
| 根仓库全量 `npm test` | ✅ 1801 条（1799 pass / 2 skipped / 0 fail，串行无并行写入时实测） |
| 服务端 `vitest run` + `tsc --noEmit` | ✅ 923 条 / 0 错（合并前 captain 串行实测） |
| 能力快照（14 组件 / 68 service / 57 路由 / 8 资源） | ✅ `frontend:capabilities:check` 通过；新增顶层分区未登记会在**生成期** fail closed |
| 既有 DSL 链路 | ⚠️ 未改行为但**已下线**（入口 `FRONTEND_DSL_ENABLED=false`）；删除前置已完成（`docs/frontend-dsl-retirement.md`），零手术可删 3,364 行 |
| **真实 DeepSeek 调用** | ❌ **未验证**（全部为 stub/mock） |
| **真实微信编译 + 截图 + 可观察项** | ❌ **NOT_RUN**（工具已就绪：`E:\微信web开发者工具\cli.bat` 存在，`islogin` 实测 exit 0 + `IDE server listening on 127.0.0.1:40539` + `{"login":true}`；本轮未生成真实候选、未发起编译与截图） |
| **采用与撤销的端到端** | ⚠️ 自动化闭环已覆盖（`test/frontend-code-edit.user-accept.test.cjs`：生成 → 恢复 → 采用 → 重开/导出复核 → 篡改拦截）；**GUI 里没点过**，真实参考图与真实模型仍是 NOT_RUN |
| 用户验收制（2026-12-13） | ✅ 代码与测试已锁：循环只到 dryRun、`ok` 恒 false、采用记 `userAccepted:true`/`runtimeStatus:NOT_RUN`、导出按候选树摘要复核 |
| 禁止第二套组件（2026-12-13） | ⛔ **已于 2026-12-14 撤销**：改为允许新建/删除组件（提示词约束「不许留两套同职责实现」），沙箱守卫已删（§5.4） |
| 目标页源码下发 + 默认指令 + 「非结构性再来一轮」（2026-12-14） | ✅ 桌面侧测试已覆盖（`frontend-code-edit.preview.test.cjs`：源码只给目标页 / 第一轮只改样式会再要一轮）；服务端 `content` 解析有单测（`server/test/frontend-reconstruct.code-turn.test.ts` C13/C15b，**本机未跑 vitest**，只用 `tsc --noEmit` 验过类型）；**真实模型是否因此整页重写未验证** |

---

## 10. 已知遗留（记录不修，附位置）

| 编号 | 位置 | 问题 | 建议 |
|---|---|---|---|
| L1 | `server/src/agent/frontend-reconstruct/code-turn.service.ts:127-131` | 非法 JSON 分支用裸字符串码，未受契约联合类型约束 | 收窄参数为 `CodeTurnErrorCode \| CodeEditIssueCode`，或改走 `codeEditIssueError` |
| L2 | `test/frontend-code-edit-contract.test.cjs`（字面量扫描） | 未覆盖 `errorCode` 正则，换回本地字面量不会变红 | 把该正则加入扫描数组，或断言 `code-edit-schema.ts` 必须出现生成物常量 |
| L3 | `scripts/frontend-code-edit-contract.cjs`（`loadContract`） | 三处形状缺口：嵌套 `limitNotes` 幽灵键不报错；缺 note 渲染成 `// undefined`；`turnErrorCodes` 混入 `CODE_EDIT_*` 不判冲突 | 在 `loadContract` 补三处校验（当前由契约测试金标兜住） |
| L4 | `desktop/frontend-reconstruct-ipc.cjs`（约 1740） | 生成物非 RegExp 时有同值本地 fallback，契约被破坏会静默降级 | 改为缺失即抛错 |
| L5 | `desktop/frontend-reconstruct/code-loop.cjs:33-54` | 7 条 `CODE_TURN_*` 字面量 fallback，且"从生成物采纳"分支恒空（`TURN_ERROR_CODES` 是对象，分支只认数组） | 改读 `CONTRACT.TURN_ERROR_CODE_VALUES` |
| L6 | `desktop/frontend-reconstruct/code-loop.cjs:143` | `ISSUE_CODE_PATTERN` 比契约 `patterns.errorCode` 宽松（IPC 已兜底归一） | 直接换用契约 pattern |
| L7 | `test/frontend-code-edit.channel.test.cjs` | ~~缺正向 `ok===true`（PASS）断言~~ | 2026-12-13 语义变更：`ok` 恒 false，正向断言改为 `candidateGenerated===true` + `status==='NOT_RUN'` + `code==='CODE_LOOP_PREVIEW_ONLY'`（已补） |
| L8 | `desktop/frontend-reconstruct/code-edit.cjs`（`scrubAbsolutePaths`） | 正则会连 `https://…` 一起脱敏成 `<path>` | 限缩正则，避免将来消息里嵌 URL 被静默改写 |
| L9 | `server/src/agent/runtime/turn-runner.ts` | `runTurn`/`turnFailureCode`/`isBudgetTurnResult` 零生产调用者（H3 实际走 `runAgent` 工具循环） | 已派 **t40**：先迁移测试再删符号，并更正 `docs/agent-runtime-turn-runner.md`（不留死抽象） |
| L10 | `contracts/frontend-reconstruct.v1.json`（44 段） | 契约瘦身只剩 31 段可删；其余被桌面 `schema.cjs` 读取，硬删会让校验拿到 `undefined` 后**静默放行** | 与 Phase 3（桌面草稿分支移除）**同期删除**，禁止以「清单变短」为由提前删（见 `docs/frontend-dsl-retirement.md`） |
| L11 | `server/src/agent/frontend-reconstruct/code-edit-schema.ts:290` | `maxReplyCharacters` 取 runtime clamp 上界（`agentRunLimitBounds()`），不是契约值 —— 刻意如此（它是安全上界不是业务值），但与契约 `maxUserTextChars=20000` 数值巧合，易被误读 | 保留现有注释；改动该值前先读完 `:278-290` 的取舍说明 |
| L12 | 每次「修一处」都会让已签复核的字节失效 | 今晚已出现 3 次（`turn-issue.ts` 由 captain 改、`code-edit-schema.ts` 由 H6 改、`code-turn.tools.ts` 由 t38 改） | 跨任务修复前先给 captain 发 3 行报备；合并验收时统一按**当前哈希**重绑，不引用历史值 |
| L13 | `server/test/frontend-reconstruct.code-turn.test.ts` 的 C16 静态扫描 | 只扫 5 个文件「零 fs」，未覆盖新增的 `code-turn-capture.ts`（今天唯一给服务端加 fs 写盘能力的模块） | 扩成白名单式守卫：「全仓服务端零 fs 写入，除 capture 模块外出现 `writeFileSync/mkdirSync/createWriteStream` 即红」。**待用户首次真实运行有结论后第一件事就补** |
| L14 | `server/src/agent/frontend-reconstruct/code-turn.service.ts` | 模型在 `runAgent` 内部抛错时不保留 messages（未开 `preserveResultOnModelError`，开了会改 502 的 reason 语义 → 动 wire），因此「第 3 轮突然 401」这类事故只能看到 `capture_start` + `failure` 两行，前几轮 assistant 原文丢失 | 若要补须改 runtime 契约，属独立设计；诊断时先按现有证据判断，不要假设证据完整 |

---

## 11. 常用命令

```powershell
node scripts/frontend-code-edit-contract.cjs --check            # 契约漂移检查
node --test test/frontend-code-edit-contract.test.cjs           # 契约测试
node --test test/frontend-code-edit.sandbox.test.cjs            # 沙箱（全或无/路径/回滚）
node --test test/frontend-code-edit.loop.test.cjs               # 循环编排
node --test test/frontend-code-edit.channel.test.cjs            # IPC 通道两态
node --test test/frontend-code-edit.ui.test.cjs                 # UI 过程卡
cd server; npx vitest run frontend-reconstruct                   # 服务端 219 条
cd server; npx tsc --noEmit                                     # 服务端类型
npm test; npm run build                                         # 根仓库回归与构建
```

> 注意：并发有成员写 `desktop/` 时，`test/agent-workspace.repo-safety.test.cjs` 的
> 「desktop/ 指纹不变」会因跨进程竞争假失败，这不是回归信号；请在全量回归时保证没有并行写入。
