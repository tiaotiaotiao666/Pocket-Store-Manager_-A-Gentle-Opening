# DSL 链路退役前置（H6）：删除清单、保留清单、执行步骤与回滚药方

> 状态：**前置准备完成，未删除任何文件**。本文件是「删 DSL」这一动作的施工图，
> 由后续任务在用户用真实参考图跑通 code-edit 链路后执行。
> 生成时间：2026-12-07。任务：t35 / H6。作者：contract-owner。

---

## 0. 一句话结论

**「整套 DSL 链路 ≈ 7,400 行，可以整体删掉」这个前提不成立。**
按三层引用（直接 require + 传递可达 + 运行时注入）实测后：

| 类别 | 内容 | 行数 |
| --- | --- | --- |
| **A. 零手术可删**（对新人链路不可达） | 服务端草稿 DSL 生成器 7 个源文件 + 2 个测试文件 | **3,364** |
| **B. 需先切边可删**（有保留侧引用，符号级切边后即可删） | `server/schema.ts` 的草稿部分、`desktop/repair.cjs`、契约的 DSL 语法段 | ~2,600 |
| **C. 必留**（被新人链路真实使用，不是 DSL） | `types.ts`、`errors.ts`、`contract.generated.*`、`capabilities*`、`page-facts`、`render.cjs`、`schema.cjs`、`materialize.cjs`、`dry-run`、`compare`、`verify-runtime`、`registry-overlay`、`adoption`、`workspace`、`base-candidate` | ~13,800 |

其中三处**必须纠正** captain 初版清单（否则会把新人链路的基础设施删掉，见 §3.1）：

1. `server/.../types.ts`（514 行）**不能删** —— `capabilities.ts:20`、`page-facts.ts:20`、`code-turn-prompt.ts` 都在用它的 `FRONTEND_LIMITS` / `FRONTEND_TARGET_PAGES` / `FRONTEND_PAGE_FACTS_VERSION`。
2. `server/.../errors.ts`（219 行）**不能删** —— `capabilities.ts:17`、`page-facts.ts:17` 用 `FrontendReconstructError` / `frontendError`，`code-turn` 侧 502 映射也依赖它。
3. `desktop/.../materialize.cjs`（693 行）**不能删** —— 它持有 `loadPackagedFacts()`（:177），是**新人链路的能力快照加载器**（`index.cjs:46` 导出，H4 的 T9-15 实验 C 就是直接调它），另有 `ATTEMPT_SCHEMA_VERSION`（`base-candidate.cjs:24` 使用）。

**执行本文件的唯一硬规则**（§4.3.2，违反即事故）：任何段落的删除必须证明消费方同时消失，否则只能与消费方同期删除；不得以 `undefined` 静默通过为代价换取清单变短。

---

## 1. 口径：本清单是怎么量出来的

### 1.1 三层引用法（缺一层不许判「可删」）
1. **直接 require**：`require('…')` / `from '…'` / `import('…')` 的相对引用解析到仓库相对路径；
2. **传递可达**：以新人链路入口为根做可达图（入口见 §1.2），可达即「不能直接删」；
3. **运行时注入**：`desktop/frontend-reconstruct-ipc.cjs` 把模块函数**注入**给 `code-loop`，静态 require 图看不到这条边。
   实测注入点：`dryRun` / `verifyRuntime` 在 **ipc:866**、`listFiles` 在 **ipc:2179**、`compare` 在 **ipc:2216**、`materialize` 在 **ipc:195**。
   证据：`dry-run.cjs` 的**直接** require 者只有 `desktop/frontend-reconstruct/index.cjs`（:25），而 `index.cjs` 被 IPC require —— 只看直接 require 会得出「dry-run 无人用」的错误结论，这就是第三层的必要性。

### 1.2 新人链路入口（可达图根）
```
desktop/frontend-reconstruct-ipc.cjs          （组装方，注入一切）
desktop/frontend-reconstruct/code-loop.cjs    （编辑-验证循环）
desktop/frontend-reconstruct/code-edit.cjs    （沙箱落盘）
desktop/frontend-reconstruct/code-edit-policy.cjs
desktop/frontend-reconstruct/base-candidate.cjs（Base 起跑）
server/src/agent/frontend-reconstruct/code-turn.{controller,service,tools}.ts
server/src/agent/frontend-reconstruct/code-edit-schema.ts
```
实测可达 **58 个文件**。复跑：`node .resultverify/t35/cut.cjs`（脚本随本次任务提交在 `.resultverify/`，不入库；复跑命令见 §6）。

### 1.3 数字口径更正（留痕）
本任务第一版扫描把 `.tmp/`、`.resultverify/`、`.codeartsdoer/temp/`、`.tools/` 里的历史副本（大量 `*.original.cjs` 镜像）计入，得出「165 个相关文件」的虚高数字。
**只扫真实源码根（`server/src`、`server/test`、`desktop`、`src`、`scripts`、`test`、`contracts`、`docs`）后共 975 个文件**，初判三类：**DSL 专有 166 / 新链路 23 / 两边都有 13**。
教训：数字错了要留下错在哪，否则下一个人会重新错一遍。

### 1.4 同类坑：同名键跨契约碰撞（本仓库最易复发的假阳性）
`maxSummaryChars` / `maxModelCalls` / `maxToolCalls` / `maxWallClockMs` / `maxQuestions` 等键在 `frontend-reconstruct.v1.json`、`frontend-code-edit.v1.json`、app-assistant 三处**同名**。
纯文本匹配 `LIMITS.maxSummaryChars` 会把 code-edit / app-assistant 的消费点误算到 DSL 契约头上。
**判定归属必须先看该文件 import 的是哪份生成契约**：
```powershell
# 示例：判断某个文件用的是 DSL 契约还是 code-edit 契约
Select-String -Path desktop/frontend-reconstruct/code-loop.cjs -Pattern "require\('\./(code-edit-)?contract\.generated"
```

---

## 2. 保留清单（谁在用、凭据在哪一行）

| 文件 | 行数 | 谁在用（凭据） |
| --- | --- | --- |
| `server/.../capabilities.ts` | 367 | `code-turn-prompt.ts`（事实解析）、`code-turn.tools.ts`（工具事实源）；快照投影 `projectFrontendCapabilities` |
| `server/.../page-facts.ts` | 196 | `capabilities.ts:21`、`code-turn-prompt.ts`、`code-turn.tools.ts`（`get_store_shape` 等工具） |
| `server/.../capabilities.snapshot.ts` | 2,421 | `capabilities.ts:18`、`page-facts.ts`、`code-turn-prompt.ts`、`code-turn.tools.ts` |
| `server/.../capabilities.snapshot.json` | 2,415 | 由 `scripts/frontend-capabilities.cjs` 生成；桌面侧 `materialize.cjs:177 loadPackagedFacts()` 读取；服务端经 `.ts` 同源 |
| `server/.../types.ts` | 514 | `capabilities.ts:20`、`page-facts.ts:20`、`code-turn-prompt.ts`、`schema.ts`（草稿校验） |
| `server/.../errors.ts` | 219 | `capabilities.ts:17`、`page-facts.ts:17`；`code-turn` 的 502/`CodeTurnError` 映射 |
| `server/.../contract.generated.ts` | 152 | `page-facts.ts:19`（3 个 pattern + `FRONTEND_PAGE_FACTS_VERSION`）、`types.ts`、`schema.ts` |
| `desktop/.../dry-run.cjs` | 765 | `index.cjs:25` require + **ipc:866 注入**给 `code-loop` |
| `desktop/.../verify-runtime.cjs` | 670 | `index.cjs:27` + **ipc:866 注入**（真实微信验证的宿主，`PASS` 唯一来源） |
| `desktop/.../compare.cjs` | 601 | `dry-run.cjs:21`、`index.cjs:28`；用 `render.cjs:30-36` 的 `toWxmlDataExpression`/`THEME_CSS_VARS`/`containerDeclarations`/`textDeclarations` |
| `desktop/.../registry-overlay.cjs` | 369 | `code-loop.cjs`、`materialize.cjs`、`adoption.cjs`、`index.cjs:23`（投影必须重建，`PASS` 前置） |
| `desktop/.../adoption.cjs` | 597 | `desktop/composer-ipc.cjs`、`project-ipc.cjs`、`project-store.cjs`、`agent-workspace/versions.cjs`；`:64` 用 `^frun` 校验 runId |
| `desktop/.../workspace.cjs` | 321 | `adoption`、`base-candidate`、`code-edit`、`dry-run`、`materialize`、`index.cjs:22`；`:38` `require('./contract.generated.cjs')` 取 `PROJECT_ID_PATTERN`/`RUN_ID_PATTERN` |
| `desktop/.../base-candidate.cjs` | 363 | `frontend-reconstruct-ipc.cjs`（T7 的 Base 起跑入口）；`:24` 取 `ATTEMPT_SCHEMA_VERSION` |
| `desktop/.../render.cjs` | 712 | `compare.cjs:30-36`、`materialize.cjs`、`registry-overlay.cjs`、`index.cjs:21` |
| `desktop/.../schema.cjs` | 673 | `materialize.cjs`（`validateFacts`）、`render.cjs`、`index.cjs:20` |
| `desktop/.../materialize.cjs` | 693 | `base-candidate.cjs:24`、`dry-run.cjs:19`（`materializeCandidate`）、`index.cjs:24`、**`loadPackagedFacts`（:177）** |
| `desktop/.../contract.generated.cjs` | 201 | `workspace.cjs:38`、`render.cjs`、`schema.cjs`、`static-preview.cjs:8`、`ipc:41`、`scripts/frontend-capabilities.cjs:100` |
| `scripts/frontend-capabilities.cjs` | 1,762 | 能力快照生成器（H4）；`--check` 在校验链里 |
| `scripts/frontend-contract-cases.cjs` | 132 | DSL/新链路共用的事实用例加载器；H4 后剥离表已与生成器同源 |

**关于「只靠 re-export 能否不动文件位置就删 DSL」的结论：能，但只对 Phase 1 成立，且不需要 re-export。**
理由：Phase 1 的 7 个文件是**叶子**（`controller→service→tools/state/prompt/model-schema→schema`），没有任何保留文件 require 它们；删掉后 `agent.module.ts` 少注册一个 controller/service 即可，文件位置与目录结构完全不用动。
反过来，**Phase 2 的 `schema.ts` / `repair.cjs` 不是叶子**（分别被 `capabilities.ts`、`dry-run.cjs` 真实使用），re-export 治不了：必须做符号级提取（§4）。

---

## 3. Phase 1：零手术可删（服务端草稿 DSL 生成器）

判定依据：对 §1.2 全部入口**不可达**（`node .resultverify/t35/cut.cjs` 输出 `[不可达→可删]`）。

### 3.1 源文件（7 个，合计 1,793 行）
| 路径 | 行数 | 删后谁来接 |
| --- | --- | --- |
| `server/src/agent/frontend-reconstruct/controller.ts` | 67 | 无（DSL HTTP 端点随链路消失） |
| `server/src/agent/frontend-reconstruct/service.ts` | 544 | 无（草稿编排） |
| `server/src/agent/frontend-reconstruct/tools.ts` | 669 | 无（草稿工具集，与 code-turn 的 7 个只读工具无关） |
| `server/src/agent/frontend-reconstruct/state.ts` | 249 | 无 |
| `server/src/agent/frontend-reconstruct/prompt.ts` | 148 | 无（`code-turn-prompt.ts` 是新链路自己的） |
| `server/src/agent/frontend-reconstruct/model-schema.ts` | 102 | 无（草稿 JSON Schema） |
| `server/src/agent/frontend-reconstruct/index.ts` | 14 | 无（纯 re-export 门面，`agent.module.ts:11-12` 直接引 controller/service，不经它） |

### 3.2 测试文件（2 个，合计 1,571 行）
| 路径 | 行数 | 依据 |
| --- | --- | --- |
| `server/test/frontend-reconstruct.service.test.ts` | 1,327 | import `controller`/`service`/`tools`，全量测 DSL 端点 |
| `server/test/frontend-reconstruct.visual-style.test.ts` | 244 | import `prompt`/`tools`/`PROPOSE_FRONTEND_DRAFT_SCHEMA`，测草稿视觉档位 |

### 3.3 唯一越界改动（必须由范围更大的任务来做）
`server/src/agent/agent.module.ts:11-12` 的两条 import 与 `providers`/`controllers` 里的注册项要一起删（约 2 行 + 2 处数组项）。
**该文件不在 t35 inScope**，本次不动，改法写在这里供执行者照抄。

---

## 4. Phase 2：需先切边（符号级）

### 4.1 `server/.../schema.ts`（2,091 行）→ 先抽 facts 校验器
事实校验器与草稿校验器混在同一文件，保留侧只用前两者：

| 导出符号 | 行 | 归属 | 凭据 |
| --- | --- | --- | --- |
| `validateFrontendFacts` | 302 | **保留** | `capabilities.ts:19` 每次加载事实都调 |
| `buildFrontendCapabilityIds` | 414 | **保留** | `capabilities.ts:19`，`:251/:328` 使用 |
| `requireFrontendPageFactsForP1` | 2061 | **保留** | 页面级事实入口（与 `loadPackagedFacts` 同源） |
| `parseFrontendReconstructRequest` | 617 | 删 | DSL 请求解析 |
| `validateUiRequirement` / `validateCapabilityCoverageReport` | 1069 / 1135 | 删 | DSL 识别结果校验 |
| `validateFrontendPackDraft` / `collectFrontendDraftCapabilities` / `assertFrontendPlannedConsistency` / `validateFrontendReconstructResponse` | 1661 / 1821 / 1943 / 1985 | 删 | 草稿 DSL |
| `validateFrontendPackDraftForP1` / `validateFrontendReconstructResponseForP1` | 2069 / 2079 | 删 | 草稿 DSL |
| `isFrontendStateName` | 2089 | 删 | 草稿状态枚举 |

**切边步骤**：把 `validateFrontendFacts` / `buildFrontendCapabilityIds` / `requireFrontendPageFactsForP1` 及其私有 helper 抽到新文件 `server/src/agent/frontend-reconstruct/facts-schema.ts`，把 `capabilities.ts:19` 的 import 指过去，然后 `schema.ts` 整体删除。
**验收断言**：`cd server; npx tsc --noEmit` 与 `npx vitest run frontend-reconstruct` 全绿，且 `capabilities.test.ts` 中 facts 相关用例仍在跑。

### 4.2 `desktop/.../repair.cjs`（482 行）→ 先搬 `REPAIR_ISSUE_CODES`
`dry-run.cjs` 只用到 repair 的**一个常量数组**（不用它的修复逻辑）：
- `dry-run.cjs:20` require、`:133`、`:143`、`:465` 三处使用。
**切边步骤**：把 `REPAIR_ISSUE_CODES` 搬进保留侧（建议放进 `desktop/frontend-reconstruct/code-edit-policy.cjs` 或新建最小模块 `issue-codes.cjs`），`dry-run.cjs:20` 改指新家，然后删 `repair.cjs`。
**验收断言**：`node --test test/frontend-reconstruct.dryrun.test.cjs`（464 行用例）全绿；`node --test test/frontend-reconstruct.repair.test.cjs` 随文件一起删。

### 4.3 `contracts/frontend-reconstruct.v1.json`（253 行）→ 方案 A 瘦身，不是整体删除
**它其实是「FrontendPack 数据契约 + 草稿 DSL 语法」的混合体**。整体删除不成立，证据：`scripts/composer/schema.cjs:30` 读 `FRONTEND_PACK_PAGE_JSON_KEYS`（**交付导出 Composer 链**）、`static-preview.cjs:8` 读 `TARGET_PAGES`、`scripts/frontend-capabilities.cjs:100` 读契约、`workspace.cjs:38` 读两个 id 模式。

**保留段（8 组，原样不动）**
`$comment`、`contractVersion`、`factsVersion`、`pageFactsVersion`、`patterns`（projectId / runId / requestId / lowercaseId / action / dataPath …）、`enums.targetPages`、`enums.themeTokenKeys`★、`enums.sizeKeys`★、`keys.pageJson` 系列、`limits`（数据体量类）、`forbiddenTextPatterns`。
★ `themeTokenKeys` / `sizeKeys` / `maxFactsEntries` / `maxCoverageRisks` / `maxRequiredCapabilities` 是 **H4 能力快照生成器**的输入，删了会立刻炸 `frontend:capabilities:check`。

**删除段（DSL 语法）—— 下面是「全部候选」的并集（T1+T2+T3 = 77 段）；具体分批与时机以 §4.3.1 的四档表为准。**
- `enums`：`draftNodeTypes`、`layoutWrapModes`、`shadowStyles`、`borderWidths`、`alignSelfValues`、`overflowValues`、`textAlignValues`、`lineHeightSteps`、`letterSpacingSteps`、`layoutDisplayModes`、`buttonVariants`、`gradientDirections`、`regionTypes`、`layoutKinds`、`toolNames`、`stopReasons`、`responseStatuses`、`states`、`repairIssueCodes`、`draftErrorCodes`
- `limits`：`maxDraftPages`、`maxDraftNodesPerPage`、`maxDraftDepth`、`maxContainerChildren`、`maxComponentProps`、`maxComponentEvents`、`maxDraftStringChars`、`maxDisplayNameChars`、`maxButtonLabelChars`、`maxNavTitleChars`、`maxRepairRounds`、`maxRepairIssues`、`maxPages`、`maxRegionsPerPage`、`maxRegionDepth`、`maxRegionChildren`、`maxBindings`、`maxUnknownRegions`、`maxLowConfidence`、`maxInferredInteractions`、`maxUnsupported`、`maxQuestions`、`maxQuestionChars`、`maxReasonChars`、`maxLabelChars`、`maxVisualRefs`、`maxButtonDescriptionChars`、`minFontSizeRpx`、`maxFontSizeRpx`、`maxGapRpx`、`maxPaddingRpx`、`maxRadiusRpx`、`maxGridColumns`
  ⚠ `maxMustKeep` / `maxDegradations` / `maxRequiredCapabilities` / `maxCoverageRisks` / `maxFactsEntries` **保留**：`capabilities.ts:271,323,339,349` 与 `page-facts.ts:85,89,93,124` 仍在用（H4 事实层），不是 DSL 专属。
- `keys`：`draft`、`draftPage`、`component`、`slot`、`container`、`text`、`button`、`dataProp`、`literalProp`、`layoutStyle`、`textStyle`、`draftPageJson`
- `policies.requiredActionsByPage`（仅草稿校验用）
- `inferredForbiddenTokens`（唯一消费者 `schema.ts:987 assertNoActionReference()`，只被 `parseInferredInteractions()` 调用；草稿 DSL 一删，风险面随字段一起消失 —— 不是「忘记迁移」）

### 4.3.1 契约瘦身分四档（实测 86 个段逐个归位，不留「未表态」）

> 口径：对每个段取它在两份生成模块里的符号名，再统计「保留侧」引用。
> 保留侧 = `static-preview` / `verify-runtime` / `registry-overlay` / `adoption` / `workspace` / `base-candidate` / `materialize` / `index` / `dry-run` / `compare` / `code-loop` / `code-edit` / `code-edit-policy` + 服务端 `capabilities.ts` / `page-facts.ts` / `code-turn-*` / `code-edit-schema.ts` + `scripts/frontend-capabilities.cjs`。

| 档 | 段数 | 内容 | 何时可删 |
| --- | --- | --- | --- |
| **T1 零保留侧引用** | **31** | `enums`：`clientSurfaces`、`clientPhases`、`regionTypes`、`layoutKinds`、`toolNames`、`stopReasons`、`responseStatuses`、`states`；`keys.draftPageJson`；`limits`：`maxBodyBytes`、`maxUtteranceChars`、`maxPresentationPatchBytes`、`maxPages`、`maxRegionsPerPage`、`maxRegionDepth`、`maxRegionChildren`、`maxBindings`、`maxUnknownRegions`、`maxLowConfidence`、`maxInferredInteractions`、`maxUnsupported`、`maxQuestions`、`maxQuestionChars`、`maxReasonChars`、`maxLabelChars`、`maxRepairRounds`、`maxRepairIssues`、`maxModelCalls`、`maxToolCalls`、`maxWallClockMs`、`maxTraceToolCalls` | **S3 可删**（现在就安全） |
| **T2 只被桌面草稿校验/渲染用** | **44** | `enums`：`sizeSteps`、`layoutWrapModes`、`shadowStyles`、`borderWidths`、`alignSelfValues`、`overflowValues`、`textAlignValues`、`lineHeightSteps`、`letterSpacingSteps`、`layoutDisplayModes`、`buttonVariants`、`gradientDirections`、`draftNodeTypes`；`keys`：`draft`、`draftPage`、`component`、`slot`、`container`、`text`、`button`、`dataProp`、`literalProp`、`layoutStyle`、`textStyle`、`packPageJson`、`packPageJsonEmitted`；`limits`：`maxDraftPages`、`maxDraftNodesPerPage`、`maxDraftDepth`、`maxContainerChildren`、`maxComponentProps`、`maxComponentEvents`、`maxDraftStringChars`、`maxDisplayNameChars`、`maxButtonLabelChars`、`maxNavTitleChars`、`maxVisualRefs`、`maxButtonDescriptionChars`、`minFontSizeRpx`、`maxFontSizeRpx`、`maxGapRpx`、`maxPaddingRpx`、`maxRadiusRpx`、`maxGridColumns` | **随桌面 `schema.cjs` / `render.cjs` 的草稿分支一起删**（Phase 3） |
| **T3 需先切边** | **2** | `enums.repairIssueCodes`（先做 §4.2 把常量搬到保留侧）、`enums.draftErrorCodes`（先移除 `materialize.cjs` 的草稿校验分支） | 切边后随 S3 删 |
| **T4 必须保留** | **9** | `enums.targetPages`（`static-preview.cjs:8`、`scripts/frontend-capabilities.cjs:100`）、`enums.themeTokenKeys` / `enums.sizeKeys`（H4 生成器）、`limits.maxMustKeep` / `maxDegradations` / `maxRequiredCapabilities` / `maxCoverageRisks`（`capabilities.ts:271,323,339,349`）、`limits.maxFactsEntries`（`page-facts.ts:85`、H4 生成器）、`limits.maxSummaryChars`（**同名碰撞**：真实消费者 `code-loop.cjs:134` 读的是 **code-edit 契约**的 `LIMITS.maxSummaryChars`；本契约同名键删掉也无影响，但保留零风险） | 永不删 |

**这是对 captain 方案 A 的一处重要修正**：方案 A 原假设「契约 DSL 语法段可以一次删干净」，实测**被桌面 `schema.cjs`（673 行草稿校验器）挡住**——它引用 44 个段。因此契约瘦身拆成两批：T1 现在做，T2 必须与 Phase 3 同期。硬删 T2 会让 `desktop/frontend-reconstruct/schema.cjs` 在 require 生成模块时拿到 `undefined` 并在校验时静默放行（**比报错更危险**）。

### 4.3.2 硬规则（删除的必要条件，不是说明文字）

> **任何段落的删除必须证明消费方同时消失，否则只能与消费方同期删除；不得以 `undefined` 静默通过为代价换取清单变短。**

「证明消费方同时消失」= 三条证据齐全，缺一条就不许删：

1. **符号级零引用**：删除目标在生产代码里零引用（不是「看起来没人用」，而是 §1.1 三层引用法都查过：直接 require / 传递可达 / 运行时注入）。
2. **消费方同 commit 消失或改写**：消费它的文件在**同一个 commit** 里被删除或被改写为不再引用；跨 commit 分两次删 = 中间状态静默放行。
3. **删除后仍有测试覆盖该路径**：删除动作之后必须有一条测试仍然运行到这条路径并断言行为（不是断言「没有报错」）。

反面教材（本任务实测）：T1 的 31 段满足三条 → 现在可删；T2 的 44 段只有第 1 条不满足（`schema.cjs` 在用）→ 只能与 Phase 3 同期。若为「让清单更短」而先删 T2，`schema.cjs` 会把 `undefined` 当成合法枚举值继续校验，**一份非法草稿会一路编译通过**——这类故障没有任何报错可追。



**同步改动**：`scripts/frontend-contract.cjs` 的 `REQUIRED_TOP_KEYS`（:29-41）、`REQUIRED_ENUMS`（:43-70）、`REQUIRED_KEYS`（:72-87）、`REQUIRED_PATTERNS`（:89-109）四张硬清单必须同步，否则生成器先炸；然后 `node scripts/frontend-contract.cjs --write` 重生成两份 `contract.generated.*`。

**`$comment` 必须写明（一行，收益极大）**：
> 本契约现在只承载 FrontendPack 数据契约与共享 patterns/keys；草稿 DSL 语法已于 2026-12-07 移除。

### 4.4 其余需同步的测试文件
| 路径 | 行数 | 处理 |
| --- | --- | --- |
| `server/test/frontend-reconstruct.contract.test.ts` | 1,573 | 随草稿校验器一起删 |
| `server/test/frontend-reconstruct.capabilities.test.ts` | 1,000 | **拆分**：facts 用例保留，`prompt`/`tools`/`state`/草稿 `schema` 用例删除 |
| `server/test/frontend-reconstruct.parity.test.ts` | 89 | 改写为「瘦身后两份 generated 一致」的 parity |
| `test/frontend-reconstruct.repair.test.cjs` | 468 | 随 `repair.cjs` 一起删 |
| `test/frontend-reconstruct.renderer.test.cjs` | 942 | **保留**（render 保留），其中草稿专属用例按需删 |
| `test/frontend-reconstruct.materialize.test.cjs` | 849 | **保留**（materialize 保留） |

---

## 5. Phase 3：深水区（**不在**本清单执行范围内，需单独任务）

- `desktop/.../schema.cjs`（673）与 `render.cjs`（712）里**草稿专属**的校验/渲染分支：删掉它们要动 `materialize.cjs` 的物化路径与 `compare.cjs` 的比对口径，属行为改动，风险高于收益 → 建议**保留整个文件**，只在文件头注明「FrontendPack 数据管线，与草稿 DSL 无关」。
- `desktop/.../materialize.cjs` 的 `materializeCandidate`（`dry-run.cjs:449` 的 `opts.draft` 分支）：只要 `dry-run` 还在被 `code-loop` 以「已有候选投影」方式调用，这个分支就是死路径但**无害**；删它需同时改 `dry-run.cjs`。
- `desktop/frontend-reconstruct-ipc.cjs`（2,326）：DSL 通道（`frontend:run-*`）的摘除属该文件所有者范围，**t35 不动**。
- `src/`（React UI）里的 DSL 三按钮：`FRONTEND_DSL_ENABLED=false` 已默认下线，物理删除需 UI 任务。

---

## 6. 执行顺序与每步验证（机械可照抄）

> 每一步都独立可回滚：任意一步失败 → `git checkout -- <该步涉及的文件>` 即回到上一步。
> **禁止** `git reset --hard` / `git checkout -- .` / `git clean -fd`（工作区有未提交改动）。

| 步骤 | 动作 | 验证命令 | 期望结果 |
| --- | --- | --- | --- |
| **S0** | 记录基线（不删任何东西） | `git status --porcelain`；`node .resultverify/t35/cut.cjs` | 无 `D` 行；输出 `[不可达→可删]` 的正是 §3.1 那 7 个 |
| **S1** | 删 Phase 1 源文件（§3.1 七件）+ `agent.module.ts` 两条 import/注册 | `cd server; npx tsc --noEmit` | exit 0 |
| **S2** | 删 Phase 1 测试（§3.2 两件） | `cd server; npx vitest run frontend-reconstruct` | 全绿（用例数下降，但 0 失败） |
| **S3** | 契约瘦身 **只做 T1 的 31 段**（§4.3.1）+ 生成器四张清单 + `$comment` + `--write` | `node scripts/frontend-contract.cjs --check` | exit 0（sha256 变化，属预期） |
| **S3b** | （Phase 3）先删桌面 `schema.cjs`/`render.cjs` 的草稿分支，再删 T2 的 44 段 | `node --test test/frontend-reconstruct.renderer.test.cjs` + `node scripts/frontend-contract.cjs --check` | 双绿 |
| **S4** | 抽 `facts-schema.ts`（§4.1），`capabilities.ts` 改 import，删 `schema.ts` | `cd server; npx tsc --noEmit` + `npx vitest run frontend-reconstruct` | 双绿 |
| **S5** | 拆 `capabilities.test.ts`、删 `contract.test.ts`、改写 `parity.test.ts` | `cd server; npx vitest run frontend-reconstruct` | 全绿 |
| **S6** | 搬 `REPAIR_ISSUE_CODES`（§4.2），删 `repair.cjs` + `test/frontend-reconstruct.repair.test.cjs` | `node --test test/frontend-reconstruct.dryrun.test.cjs` | 全绿 |
| **S7** | `index.cjs` 摘掉 DSL 导出（`schema`/`render`/`repair` 里已删的部分） | `node --test test/frontend-code-edit.*.test.cjs test/frontend-reconstruct.desktop.test.cjs` | 全绿 |
| **S8** | 全量回归 | `npm test` + `npm run frontend:capabilities:check` + 两个契约 `--check` + `cd server; npx vitest run` | 全绿；快照仍是「…/ 8 资源 / …」 |

---

## 7. 回滚办法（git 层面）

```powershell
# 1) 只回滚某一步（推荐：按文件粒度，S1/S2/S4/S5/S6 都只碰少数文件）
git checkout -- server/src/agent/frontend-reconstruct/controller.ts server/src/agent/frontend-reconstruct/service.ts

# 2) 回滚整个「删除动作」= 回滚那一个 commit（删除必须作为一个独立 commit 提交）
git revert --no-edit <deletion-commit>
# 或未提交时：
git restore --source=HEAD --worktree -- server/src/agent/frontend-reconstruct desktop/frontend-reconstruct contracts scripts

# 3) 回滚后必须重跑的三条（否则工作区处于半删状态）
node scripts/frontend-contract.cjs --check
node scripts/frontend-code-edit-contract.cjs --check
npm run frontend:capabilities:check
```
**硬性要求**：删除必须**一个 commit 完成**（S1–S8 的改动不要拆成多个 commit 混进别的功能），否则「回滚药方」失效。

---

## 8. DSL 恢复药方（用户把 DSL 当后悔药，这里写在纸上）

DSL 恢复 = 恢复三个 commit 涉及的内容，**不需要重新设计**：

1. **恢复代码**：`git revert <deletion-commit>`（一个 commit 全部回来：7 个服务端源文件 + 2 个测试 + `schema.ts` 草稿部分 + `repair.cjs` + 契约 DSL 段 + 生成物）。
2. **若期间已有其他改动导致 revert 冲突**（例如 `capabilities.ts` 已改 import `facts-schema.ts`）：冲突只有两处，手动处理即可 ——
   - `capabilities.ts` 的 import 行（改回 `from './schema'`）；
   - `contracts/frontend-reconstruct.v1.json` 的 `enums/limits/keys/policies` 段（整段取 revert 侧）。
3. **恢复生成物**：`node scripts/frontend-contract.cjs --write` 后 `--check` 必须 exit 0。
4. **恢复 UI 入口**：`src/domain/frontendReconstructSession.mjs` 的 `FRONTEND_DSL_ENABLED` 改回 `true`（这是 T8 预留的一行开关）。
5. **验证恢复成功**（三条全绿才算恢复完成）：
   ```powershell
   cd server; npx vitest run frontend-reconstruct      # 应回到 200+ 用例全绿
   node scripts/frontend-contract.cjs --check          # exit 0
   npm test                                            # 全绿
   ```

---

## 9. 契约残留裁决（captain 点名的四项 + 证据）

| 项 | 裁决 | 证据 |
| --- | --- | --- |
| `enums.repairIssueCodes`（10 码） | **随 DSL 删** | 与 code-edit 契约 `issueCodes`（17 个 `CODE_EDIT_*`）**交集为空**；其中 4 个码（`MINI_CHECK_FAILED`/`CONSISTENCY_FAILED`/`SLOT_ANCHOR_MISSING`/`DRY_RUN_FAILED`）的**生产者仍在**（`dry-run.cjs:49,50`、`compare.cjs:52,122`），但这两个文件**不 require DSL 契约**（码是字面量）。运行时真实行为（实测 `code-loop.issuesFromDryRun`）：**带 code 的 issue 原样透传**（`MINI_CHECK_FAILED` 仍是 `MINI_CHECK_FAILED`，不丢不改名），`CODE_LOOP_*` 只是**无 code 时的兜底**（`code-loop.cjs:109,279,285`）。这 4 个码全部满足契约 `patterns.errorCode = ^[A-Z][A-Z0-9_]{2,63}$`，回灌 code-turn 不会被 400 拒。余下 6 个 `DRAFT_*` 随草稿校验一起消失 |
| `patterns.runId` | **保留在瘦身契约里（明确接管）** | 真实消费者是保留文件：`workspace.cjs:38`（`RUN_ID_PATTERN`）、`adoption.cjs:64`；`code-edit.v1.json` **完全不含 runId**（连字符串都没有）。搬进 code-edit 契约会连带污染 Composer 语义，故归属=「FrontendPack 数据契约的共享 patterns」 |
| `rounds` 相关 | **已由 code-edit 契约独占，DSL 侧随删** | 新链路 `roundsDefault=3/roundsLimit=5`，消费点 `code-loop.cjs:122-123`、`code-edit-schema.ts:251,255`；DSL `limits.maxRepairRounds=2` 只被 `repair.cjs:30`、`state.ts:24`、`tools.ts:93,579,646` 消费 |
| `inferredForbiddenTokens` | **删** | 唯一消费者 `schema.ts:987`；桌面侧只有生成文件自身的导出清单 |

**「删了枚举后这几个码仍被正常处理」的证据**（captain 追加要求）已落成断言，见 `test/frontend-dsl-retirement.test.cjs` 的 `R5`：
它把 `MINI_CHECK_FAILED` / `CONSISTENCY_FAILED` / `SLOT_ANCHOR_MISSING` 直接喂给 `code-loop` 的归一函数，断言 ①它们**不被静默丢弃**（`sanitizeIssues` 返回 `dropped:0`、原码保留）、②全部通过契约 `patterns.errorCode`（所以真删枚举也不会让回灌被 400 拒）、③`dry-run.cjs` / `compare.cjs` **没有** require DSL 契约生成物（枚举消失不可能影响它们）、④无 code 时的兜底确实是 `CODE_LOOP_*`。

---

## 10. 遗留（有意识的决定，不是没人管）

1. **`frontend-reconstruct/` 目录名沿用功能名，与已删除的 DSL 无关。** DSL 删净后该目录里剩下的正是新链路文件（`code-turn*` / `code-edit-schema` / `capabilities` / `page-facts`），名字依然准确。
   **若日后要按链路拆分目录**，必须同时改四处，缺一处就会连锁失败：
   - `scripts/frontend-capabilities.cjs` 的输出路径；
   - `package.json` 的 `build.files`；
   - `desktop/frontend-reconstruct/materialize.cjs` 的 `SNAPSHOT_DIR` 解析；
   - 3 个依赖该路径的测试（`test/frontend-capabilities.test.cjs`、`server/test/frontend-reconstruct.capabilities-script.test.ts`、`test/frontend-reconstruct.desktop.test.cjs`）。
2. **方案 A 的直接收益**：契约既然留（瘦身而非整删），`test/agent-workspace.repo-safety.test.cjs:108`「`workspace.cjs` 必须直接 `require('./contract.generated.cjs')`」这条断言**不用改**。方案 B（整体删契约、把 patterns 搬进 code-edit 契约）要改它 + `workspace.cjs` / `agent-workspace/paths.cjs` / `run-coordinator.cjs` / `composer/schema.cjs` / `static-preview.cjs` 五个保留文件 —— 改动面大一个数量级。
3. **`desktop/schema.cjs` / `render.cjs` 保留整文件**（虽含草稿分支）：见 §5 的理由。

---

## 11. 这份清单怎么保证不过期

`test/frontend-dsl-retirement.test.cjs`（`npm test` 每次跑）机械校验：
- **R1**：本文件里每个「必删/必留」文件都真实存在，且**行数与表格逐项一致**（谁改了行数没更新清单 → 变红）；
- **R2**：Phase 1 的 7 个文件对新人链路**仍然不可达**（用 require 图现算，不引用本文件的结论）；
- **R3**：保留清单里每一条都至少有一个**保留侧引用者**（防止把基础设施误判成可删）；
- **R4**：契约每个段都落在「保留集合」或「删除集合」里且两集合不交、并集 = 实测段集合（新增段必须表态）；
- **R5**：`MINI_CHECK_FAILED` / `CONSISTENCY_FAILED` / `SLOT_ANCHOR_MISSING` 仍被正常处理（不丢弃、合规 errorCode、生产者不依赖 DSL 契约、无码时兜底为 `CODE_LOOP_*`）；
- **R6**：本文件存在且含「DSL 恢复药方」「回滚」「目录名沿用功能名」三个锚点（文档被删/改坏 → 变红）。

结论：**本文件不是一次性文档，而是被测试钉住的事实**。
