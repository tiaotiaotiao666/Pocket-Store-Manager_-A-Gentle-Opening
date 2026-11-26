# E-ALL 独立验证证据

本目录是 **E-ALL（t5）独立验证器**的产物，由 `scripts/e-all-verify/run.cjs` 生成，
与产品实现无关（只读探针，仓库只写本目录）。用例设计、退出码与边界见
[`scripts/e-all-verify/README.md`](../../../scripts/e-all-verify/README.md)。

## 复现

```powershell
node scripts/e-all-verify/run.cjs --mode offline   # 49 个用例（46 用例 + 3 守卫）
node scripts/e-all-verify/run.cjs --mode real      # 真实能力探测（本轮全 BLOCKED）
```

| 文件 | 内容 |
| --- | --- |
| [`offline/run-report.json`](offline/run-report.json) | 机器可读：每条用例 id/面/期望/实际/结论/日志锚点 |
| [`offline/SUMMARY.md`](offline/SUMMARY.md) | 同一批结果的表格摘要（给人看） |
| [`offline/raw.log`](offline/raw.log) | 逐用例逐步骤原始日志（报告里的 `logPath` 指到这里） |
| [`real/run-report.json`](real/run-report.json) · [`real/SUMMARY.md`](real/SUMMARY.md) · [`real/raw.log`](real/raw.log) | 真实能力面：`BLOCKED` 原因逐条说明 |

## 最近一次结果

- 被测提交：`0ea53f3`（分支 `loop/e1`，基线 `ed42d53`）
- 离线：**PASS 55 / FAIL 0 / BLOCKED 0**（退出码 `0`）——`t7-F1` 已由 `0ea53f3` 修复，`W01` 转 PASS
- 真实能力面（`--mode real`）：**BLOCKED 3 / PASS 4**（退出码 `2`，缺真实模型/微信授权 → 明确 BLOCKED，不用替身冒充）
- 真实链（E4）：**开发态 PARTIAL**（场景 1–3、submit/adopt/undo/导出同源全部真实验证通过；微信运行时 BLOCKED、真实模型未覆盖 `pages/menu` 外壳）

按面统计：`input(6) inject(4) lifecycle(16) evidence(6) facade(5) redaction(5) presentation(5) advisory(1) wiring(4) guard(3)`。

已闭合：`t2-F1`（`T03`）由 `0bea060` 修复；`t5-F1`（`F02`/`F05`）由 t11 修复；`t10-F1`（`T05`，字节预算两侧不一致）由 `3694455` 修复；`t7-F1`（`W01`，未接线码语义）由 `0ea53f3` 修复 —— 四条用例本轮均 PASS。

已闭合：`t2-F1`（`get_diff` 64 项预算，`T03`）由 `0bea060` 修复；`t5-F1`（IPC 失败信封丢 code，`F02`/`F05`）由 core-owner 的 t11 修复，本轮两用例均 PASS（静态扫描确认 `agent-tools-ipc.cjs` 里已无未声明的 `CODES.X` 引用）。

## 覆盖的六面（t5 验收口径）

| 面 | 用例 | 断言要点 |
| --- | --- | --- |
| 输入面 | `N01`–`N06` | 缺图 `asset_not_found`、缺项目 `project_missing`、坏图三类（`unsupported_type`/`mime_mismatch`/`asset_digest_mismatch`）、截断 PNG 被结构校验拒、多图 `too_many_images`、>2 MiB `image_too_large`、调用方**只能收紧**上限、无视觉能力 fail-closed（`AGENT_VISION_UNAVAILABLE`）、图片只走 `assetId` 通道（data URL/路径/穿越/超 4 项/非字符串 → `AGENT_PAYLOAD_INVALID` 且 startRun 零落盘）、`classifyImageEvidence` 不许把"文本里有 assetId"算成看过图 |
| 注入面 | `I01`–`I04` | `invokeTool`/`continueTurn` 未授权字段被拒且不落 `run.json`；命令注入文本原样当文本（平台自建 repair 指令、路径先脱敏、指令有界）；工具面无任何命令类参数（`MODEL_TOOL_NAMES` 与 `buildToolDefinitions` 同源、无 `child_process`）；IPC 未知键（含 `__proto__`）→ `AGENT_PAYLOAD_INVALID` 且无原型污染；6 类路径注入（绝对/穿越/反斜杠/空段/盘符/UNC）全拒且候选树逐字节不变 |
| 生命周期与预算 | `C01`–`C04` `L01`–`L06` `B01`–`B06` | 在途取消四入口；submit/adopt/第二个 direct 并发 → `AGENT_ATTEMPT_BUSY`；迟到的 direct 结果 → `AGENT_ATTEMPT_IMMUTABLE`；提交后取消 `too-late`；失败/取消/并发/重开都**不退还**预算，第 3 回合 `AGENT_TURN_LIMIT`；`chmod 0444` 注入写盘失败 → `AGENT_IO_FAILED`、0 次模型调用、预算不消耗 |
| 证据面 | `E01`–`E06` | 提交后写入/继续回合 `AGENT_ATTEMPT_IMMUTABLE`、重复提交 `AGENT_RUN_ALREADY_SUBMITTED`（候选树与 `attempt.json` 零变化）；检查后再写 → `AGENT_EVIDENCE_STALE` + `EVIDENCE_STALE_RERUN_CHECKS` + `nextAction:"rerun-checks"`，重跑后放行；`partial` 未确认 → `AGENT_PARTIAL_CONFIRM_REQUIRED`/`confirm-partial`，确认后 v1→v2；导出树被篡改 → `AGENT_EVIDENCE_STALE` 且 attempt 仍 `submitted`，还原+重跑后恢复；无证据时四项 `NOT_RUN` + `partial=true`、`verify_wechat` 先于 dry-run 被拒且 runner **零调用**；`E06` 同源导出绑定：**自己在磁盘上按同一 `treeSha256` 口径重算**（排除 `composition.lock.json`/`generation-report.json`/`生成报告.md`）必须等于落盘值，且不排除时摘要不同（证明排除清单生效），四方一致（提交证据 / dry-run 证据 / adopt 重算 / `attempt.json`+`getAttemptState`），并与源码树 `treeDigest` 不混同 |
| 呈现面 | `F01`–`F05` | 失败信封字段齐备（`ok/code/message≤240/data:null/issues/meta`，未知 channel 也给冻结码）；六个 facade 通道失败必须带 `AGENT_*` 码（**F02 FAIL**）；进度 `stage` ⊂ `PROGRESS_STAGES`、事件字段固定、无路径；direct 通道/检查注册表/微信验证器缺失 → `AGENT_RUNTIME_TOOL_MISSING` 且不声称已验证；静态：`CODES.X` 引用必须已声明（**F05 FAIL**） |
| 脱敏 | `R01`–`R05` | candidate view 恰好 21 个字段；issues 截断 ≤240；repair 请求键集合 == `["utterance"]`；`get_diff`/`getAttemptState`/`getRun`/IPC 信封只有摘要（无源码正文、绝对路径、Key、data URL） |

另有 `T01`–`T05`（可见性：`filesTruncated*` 恒存在、>64 变更时 5 个 `pages/**` 全保留、`get_diff` 预算不再被 unchanged 占满、`checks[]` 恒四项、**字节预算先撞线时两出口变更集必须一致**）与
`W01`–`W04`（接线自检：缺凭据/上游断网/参考图资产缺失/微信运行时不具备，**都必须如实失败且零上游调用**）与
`G01`–`G03`（验证器自身：断言工具确实会失败、临时根自清、**证据卫生**：报告与日志不含 Key/data URL/盘符或 UNC 路径/本机路径片段）。

## 待修缺陷（FAIL 如实保留，修好后自动转 PASS）

| finding | 用例 | 位置 | 问题 | 需要怎么修 |
| --- | --- | --- | --- | --- |
| `t7-F2` | 真实链 notDone | `desktop/agent-runtime/editor-policy.cjs`（系统提示词） + 模型行为 | 真实模型（`deepseek-flash`）对 `components/product-card/index.wxss` **命中**、对 `pages/menu/**` **完全未命中**：`describe().editor.requiresComponentChangeForCardVisual=true` 与提示词第 3 条都写了「视觉请求至少改动 product-card 内部文件」，但没说清「页面外壳也要有可见变化」，模型就只改了组件；平台侧只有 `missingAreas` 事后核对组件、**没有页面侧对应核对**。 | 二选一：①在 `editor-policy` 里补一条**页面侧**事后核对（如 `missingAreas` 同时回报 `pages/<page>` 未命中）；②在提示词第 3 条并列写「页面外壳（间距/标题/背景）至少一处可见变化」。两条都不改模型自由度，只把「是否达成」变成可判定事实；`scripts/e-all-verify/real-chain.cjs` 的 `scene2-change-hit` 观测已经能把这件事量化（`pageFiles` / `componentFiles`）。 |
| `t14-F1` | 复审 low（不阻塞） | `desktop/agent-workspace/run-coordinator.cjs:1167` | 两出口在**异常 limits** 下降级目标不同：视图回落 `LIMITS_EXTRA.maxCandidateViewFiles`，模型面把非法 `diffMaxFiles` 交给 `sliceChangedDiff`（→Infinity，不截断）。默认常量（64 / 512KiB）在位时不可达，但显式传不完整 limits 会重新出现「UI 截断、模型看到全部」。 | 抽出共用 `resolveDiffBudgets(limits)`（同一套回落），两出口都调它，并补一条 limits 缺省字段的回归用例。 |

已修复台账：`t7-F1`（`W01`，未接线/未配 Key 时的码语义）由 `0ea53f3` 修复并转 PASS；`t2-F1`（`T03`）由 `0bea060`、
`t5-F1`（`F02`/`F05`）由 t11、`t10-F1`（`T05`）由 `3694455` 修复，本轮四条用例全部 PASS。

## 真实链（E4 / t7）

真实链有**独立入口**，与离线套件分开跑，证据也分文件（`stub` 与 `real` 严格区分）：

| 文件 | 是什么 | 模型 |
| --- | --- | --- |
| `real/wiring-selftest.json` | 接线自检：用**桩模型**把整条产品路径跑通（IPC facade → Coordinator → 真 Runtime → 工具循环 → 真 check 注册表 → submit/adopt/undo/redo/导出摘要独立重算），**零上游调用** | 桩，不是真实链证据 |
| `real/real-chain.json` | 真实上游调用结果（需 Electron + 真实 keyStore；预算上限 24，逐次记账 `call n/24`） | 真实 DeepSeek |
| `real/real-vision.json` | 场景 1 单独入口（`--vision-only`，**只花 1 次调用**）的视觉最小确认证据 | 真实 DeepSeek |
| `real/real-chain.attempt1-netfail.json` | 一次真实**传输失败**的原样留档（`DEEPSEEK_UNREACHABLE` → `AGENT_TXN_ABORTED`），说明网络错误仍归事务失败 | 真实 DeepSeek |
| `real/wechat-verify.json` / `real/wechat-shots/` | 微信运行时判定（本地进程，零上游）：CLI 登录/编译/自动化端口/页面与交互 | 不涉及模型 |

接线自检（`node scripts/e-all-verify/real-chain.cjs --wiring-selftest`）实测 **PASS，4 次桩调用**：
参考图 1 个 image part、解码 104327 B 与原件一致；`pages/menu` + `components/product-card` 都有变更；
四检查经 `run_check` 工具真实执行并绑定当前 attempt/treeDigest；受控注入坏 `pages/menu/index.json`（**标 injected**）
→ source.check/composer.dry-run 真实 FAIL → `continue-turn` 修复 → 重新 PASS → submit(partial) →
未确认 adopt 被 `AGENT_PARTIAL_CONFIRM_REQUIRED` 拒 → 确认采用 → undo/redo → 导出摘要独立重算与落盘一致。

### 证据文件总表（一眼分清 stub-wiring / real / BLOCKED）

三个结论类型互不冒充：**`stub-wiring`** = 桩模型接线自检（零上游，**不是**真实链证据）；**`real`** = 真实 DeepSeek 上游调用；
**`BLOCKED`** = 能力/环境不可用（微信运行时），如实标记、不当 PASS 用。

| 文件 | 类型 | 被测 sha | 上游调用 | 结论 | 内容 |
| --- | --- | --- | --- | --- | --- |
| `real/wiring-selftest.json` + `.log` + `.trace.log` | **stub-wiring**（桩） | `0ea53f3` | 4（桩，不计真实额度） | PASS | 整条产品路径零上游跑通：图片 1 part/104327 B、页面+组件变更、四检查、注入→FAIL→修复→PASS、submit/adopt/undo/redo/导出摘要 |
| `real/real-vision.json` + `.log` + `.trace.log` | **real** | `0ea53f3` | 1 | PASS | 场景 1 视觉最小确认：`image_parts` / `multimodal=true` / 1 part / 104327 B 与原件逐字节相等 |
| `real/real-chain.json` + `.log` + `.trace.log` | **real** | `0ea53f3` | 12 | PARTIAL | 场景 2/3 + submit/adopt/undo/redo/导出同源；组件真改、页面未命中（notDone）；微信 BLOCKED |
| `real/real-chain.attempt1-netfail.json` + `.log` | **real**（失败留档） | `0ea53f3` | 1 | PARTIAL | 一次真实传输失败原样留档：`DEEPSEEK_UNREACHABLE` → `AGENT_TXN_ABORTED`（复核"网络错误仍归事务失败"） |
| `real/wechat-verify.json` + `.log` | **BLOCKED** | 同 `real-chain.json` 那一次运行 | 0（本地进程） | BLOCKED | `islogin` 真实 PASS；`cli open --project` 返回真实 `APPID_ERROR（touristappid 占位）`；无截图 → 不判 PASS |
| `real/wechat-shots/` | **BLOCKED** | 同上 | 0 | 空目录 | 没有截图就是没有证据，不补、不占位 |
| `real/run-report.json` + `SUMMARY.md` + `raw.log` | `--mode real` 能力探测 | `0ea53f3` | 0 | BLOCKED（3 BLOCKED / 4 PASS） | V01–V03 缺真实授权/运行时 → BLOCKED；V04 静态保证 real 组无替身 |

另有一次 `maxModelCalls=3` 的试点运行（同 sha `0ea53f3`、6 次调用、结论 PARTIAL：真实模型 3 次预算全用于读文件、0 写入），
其 JSON 已被后续 12 次的正式运行覆盖，过程结论记录在此与 t7 交付说明里（保留事实，不补造文件）。

### 真实上游实测（`real/real-chain.json`，被测 sha `0ea53f3`，累计 21/24 次调用）

装配是产品真实路径：`agent:run-turn`(IPC) → `RunCoordinator` → `agent-runtime.createDirectWorkspaceRuntime` →
`modelChat` → `desktop/model-credentials.cjs#chat`；`describe().ready=true` 作只读门禁，密钥只用一次性
`safeStorage` 解密进进程内存（`Local State` 拷贝到临时 profile 解密，用户真实 userData 只读）。

| 场景 | 真实结果 |
| --- | --- |
| 1 视觉最小确认（1 次调用） | `kind=image_parts`、`multimodal=true`、**1 个 image part**、解码 **104327 B** 与原件逐字节相等，`model=deepseek-flash` |
| 2 首轮编辑（6 次调用） | `components/product-card/index.wxss` **真实改动**（+99/−97 行）；`pages/menu/**` **未命中**（如实记录，未代补、未改 prompt 重跑） |
| 3 issue→repair（5 次调用） | 首轮四检查全 PASS → **受控注入**坏 `pages/menu/index.json`（标 `injected`，经产品 `write_files` 工具写入）→ `source.check=FAIL`、`composer.dry-run=FAIL` **真实失败** → `continue-turn`（issue-driven repair，标 `natural`）→ 四检查重新 PASS（绑定新 treeDigest） |
| 提交与采用 | `submit(partial=true, revision=7)` → 未确认 adopt 被 `AGENT_PARTIAL_CONFIRM_REQUIRED` 拒 → 确认采用 `v1→v2` |
| undo/redo/重开 | `agent:versions`/`undo`/`redo` 全部真实成功，`status=adopted` |
| 导出同源 | `attemptState.exportTreeDigest` = `sha256:f818dd6b…`；用 `scripts/composer/digest.cjs` 在磁盘上**独立重算**（排除 `composition.lock.json`/`generation-report.json`/`生成报告.md`）与之逐字相等，且与不排除时**不同**（排除清单真实生效）；同源判据 = `adoptedVersionId + treeDigest + exportTreeDigest` |

调用账（`real-chain.log` / `real-vision.log` 逐条可查）：场景 1 试跑 2 次（第 1 次是我把响应字段读错层级，已修）+
预算过紧的一次 6 次（`maxModelCalls=3`，真实模型 3 次全用于读文件、0 写入）+ 一次传输失败 1 次（`DEEPSEEK_UNREACHABLE`
→ `AGENT_TXN_ABORTED`，正好复核 `t7-F1` 的“网络错误仍归事务失败”）+ 本轮 12 次（产品默认 6 次/回合）。

**非目标变更的取证（captain 要求）**：候选视图里除了组件样式，还有一个 `added` 的 `source-bundle.json`（28 行）。
它不是策略漏口——`desktop/agent-workspace/run-coordinator.cjs:2118` 明确「`source-bundle.json` 只能由平台派生，模型不得写入」，
即平台派生的合法伴随文件（顺序契约 `写 → derive bundle → 检查`），且模型侧写入该路径会被 `AGENT_PAYLOAD_INVALID` 拒。

微信运行时（`real/wechat-verify.json`）：`cli.bat islogin` **真实 PASS**（`{"login":true}`），
`cli open --project` 对本轮真实候选导出树返回真实错误
`APPID_ERROR：导出工程使用 touristappid 占位，开发者工具拒绝打开` → 结论 **BLOCKED**（附真实 stdout）。
早期用桩链导出树实测过一次「模拟器 `reLaunch` 超时 ×10」，同样是真实错误、同样 BLOCKED。
按验收口径：微信不可用即 E 总体只能**开发态 PARTIAL**，且**没有**任何 React 预览截图被当作微信运行时证据。

**真实链侧待办（不是缺陷，是事实）**：真实模型对 `components/product-card` 命中、对 `pages/menu/**` 未命中；
`describe().editor` 已声明 `requiresComponentChangeForCardVisual:true` 且系统提示词要求「页面 + 组件都要动」，
模型仍只改了组件。产品既有「至多一次定向修复」已用于修注入问题，无法在同一次 attempt 内再追一次页面，故如实记入 notDone。

## 已知非阻塞项

- `A01`：`c4-slice` 的 `SOURCE_BUNDLE_FILE_HASH_MISMATCH` 是**基线既有**问题——fixture 声明
  `sha256:1547a4fe…` 与 Base 真源 `3d7f1b9ed…` 早已不一致（运行时实际 `4545944b…`），
  且 `ed42d53..HEAD` 未触碰 `test/fixtures`/`templates/base`/`scripts/composer`/`desktop/frontend-reconstruct`。
  与 E1–E4 无关，不阻塞验收。

## 真实面为什么是 BLOCKED

`--mode real` 只做能力探测，不伪造：

- `V01` 模型链：密钥存储存在，但真实上游调用属于 **t7**，需 captain 单独批预算 → `BLOCKED`（本轮 0 次上游请求）。
- `V02` 微信：CLI 与 `scripts/wechat-devtools-run.cjs` 都在位，但真实截图需开发者工具已登录并获批执行 → `BLOCKED`。
- `V03` 真实多模态：依赖 V01 的密钥 + 预算 → `BLOCKED`。
- `V04` 自检：探测只暴露存在性/字节数（无 Key、无路径），且 real 组**不含任何替身构造**，
  结构上保证"没有真实能力就 BLOCKED，绝不静默退化成 fake"。

## 设计归属（E-ALL-FIX：E-F1 / E-F2 / E-F3）

这一节单独写清三条产品口径，避免「方法名/按钮名」被读成「UI 已有能力」。

### E-F1 · 参考图必须真的进首轮 run（选图 = 受控资产登记）

- 选图只有一条产品路径：桌面 App 注入的 picker =
  `projectService.pickImages(1)` → `attachImages(projectId,[token])` → `assets[0].assetId`
  → `readAsset` 回读本地预览。面板/hook **不碰** `window.smartStore`、不拼路径、不造 id。
- 拿到 `assetId` 之前，图**永远不是 READY**：只有本地预览（`File`/data URL）一律 `BLOCKED`
  （码 `UI_IMAGE_ASSET_REQUIRED`），运行按钮禁用并写明原因，hook 的 `run()` 再拦一次
  （`facade.runTurn` 调用 0 次、上游 0 次）。登记失败、用户取消登记、浏览器模式没有宿主资产链
  全部按同一口径处理。
- **没有「确认本轮纯文本运行」这类绕过勾选**：要跑纯文本必须先「移除已选参考图」，
  那时 `image=null`，视觉分析如实标 `NOT_RUN` 并在通知里留痕，且不得声称「按图修改」。
- 固定探针：`scripts/e-all-verify/probes/ui-image-asset.probe.mjs`
  （正例 = 真资产链 → 真 Runtime 资产解析器 → 真 controller payload；负例 A = 无 assetId；
  负例 B = pick/attach 失败或浏览器无资产链；外加 RunControlBar 层 disabled + 可读原因）。
  探针里的**模型/微信**都是 stub，证据标 `stub-wiring`，不冒充真实上游。

### E-F2 · 四项检查由 Agent/Runtime 触发，UI 只读（本轮不新增触发入口）

- `source.check` / `composer.dry-run` / `mini.check` / `output.consistency` 只能由运行时里
  **模型调用 `run_check` 工具**产生，绑定当前 `attempt` + `treeDigest`。
- 工作区面板只读展示四态（PASS/FAIL/BLOCKED/NOT_RUN）+ `stale` 标记；**不提供「重跑检查」入口**，
  用户不能单独重跑任何检查。本轮**刻意不新增**按钮，避免扩范围。
- 没有任何检查事实时（`checks` 为空）面板显式显示 `NOT_RUN`（`ws-checks-not-run`），
  **空 checks 不等于 PASS**。
- `facade` 里保留 `runCheck/verifyWechat` 方法名 **不等于** UI 有入口：hook 里没有任何
  `facade.runCheck(...)` / `facade.verifyWechat(...)` 调用（`test/e-all-workspace-ui.test.cjs` 有静态断言守着）。
- 回归：`test/e-all-workspace-ui.test.cjs` 的「E-F2 候选面板」「E-F2 空 checks」两条。

### E-F3 · adopted 版本树导出执行器未接（本轮如实降级，不新扩导出链）

- 保留的**判据**：`adoptedVersionId + treeDigest + exportTreeDigest`（同源判据可核对）。
- **未实现**：adopted 版本树 → 可交付目录的导出执行器。面板固定写
  `MISSING / NOT_RUN`（`ws-export-executor-not-implemented`，`data-export-executor-state="NOT_RUN"`）。
- 面板只提供两个动作：①「核对导出判据」；②「去项目的导出入口」——
  后者打开的是项目既有「部署与导出」，导出的是**项目组合计划（Composer plan）**，
  **不是** adopted 版本树（`ws-export-project-entry-note`）。任何分支都不出现「已导出」。
- 本轮不为消 finding 去新扩 Composer/IPC 大导出链；该执行器如实列入 RESULT 的 `notDone`。

## 未覆盖（诚实声明）

- 真实模型/微信运行时链路的**结果质量**（模型是否真改对页面、微信截图是否还原参考图）——那是 t7 的真实链，本轮不发起。
- Electron 端到端 UI 交互（点击/无障碍树）——由 UI 侧验证负责；本套件只验证 UI 依赖的 facade 契约与 envelope 形状。
- 并发多进程、跨设备、断电等运维级场景。
