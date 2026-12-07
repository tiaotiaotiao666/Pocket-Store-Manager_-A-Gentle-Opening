# Workspace Agent：E 阶段验收交接（2026-11-26）

> **这是下一个会话的第一入口。** 读完这一份即可开工，不需要回看历史对话。
> 上一会话（lead）已完成 E-ALL 交付的一半验收，并发现一个未披露的产品级阻断。
> 下一个会话的任务：**复核 findings → 出验收结论 → 建修复轮次 → 交回执行方 → 复验 → 定 E 结论**。

---

## 0. 一句话现状

E 阶段（E1–E4）已由执行会话交付（head `713e8a2`，自报**开发态 PARTIAL**）。
底层能力真实验证通过，但 **UI 里无法把参考图送进模型**：用户在面板选图后，`runTurn` 的 payload 只有
`projectId/targetPage/utterance`，没有 `imageAssetIds`，运行按钮却仍可点击，**静默降级成纯文本生成**。
E1 的核心承诺（图片驱动源码修改）在产品用户路径上不成立，且交付的 `notDone` 没有列这一条。

因此：**E 不能按「开发态完成」接受**，结论应为 `PARTIAL / 需修复`，退回执行方修 E-F1。

---

## 1. 环境与分支事实（动手前必读）

| 项 | 值 |
| --- | --- |
| 主工作树 | `E:\智能开店app`，`main` @ `437bf5f`，**有用户未提交改动，绝对禁止 reset / checkout -- . / clean -fd** |
| origin/main | `74a9c80` |
| 执行工作树 | `.tmp/wt-exec`，分支 `loop/e1` @ **`713e8a2`**（干净，等待修复） |
| 上一轮验收工作树 | `.tmp/wt-verify-E-ALL`，detached @ `713e8a2`（`node_modules` 用 junction 指主树，可复用或删掉重建） |
| E-ALL 基线 | `ed42d53` |
| 交付物 | `.tmp/loop/rounds/E-ALL/{TASK.md, RESULT.md, RESULT.json}` |
| **验收记录** | `.tmp/loop/rounds/E-ALL/{ACCEPTANCE.md, lead-ui-image-probe.mjs, lead-*.log}` |
| 总线协议 | `.tmp/loop/README.md` |
| 总台账 | `.tmp/loop/ledger.md` |
| 机械校验器 | `node .tmp/loop/check-result.cjs <ROUND>` |
| 任务模板 | `.tmp/loop/rounds/_TEMPLATE/` |

⚠️ 主工作树 `E:\智能开店app` 是用户自己的开发树（`437bf5f` + 大量未提交改动）。
所有执行与验收都只在 `.tmp/` 下的 worktree 进行。**永不 reset/clean 主树。**

---

## 2. 上一会话已完成的验收（可直接复用，不必重跑）

| 检查 | 命令位置 | 结果 |
| --- | --- | --- |
| 范围核对 | 比对 `RESULT.json.changedPaths` 与 `git diff ed42d53..713e8a2 --name-only` | **64 == 64**，无缺失/多余；`templates/**`、`miniprogram/**`、Registry **0 改动** |
| 前端构建 | `.tmp/wt-verify-E-ALL` | `npm run build` **exit 0**，1740 modules |
| Runtime / 图片 | 同上 | `test/runtime/*.test.cjs` **116 tests / 115 pass / 1 skip / 0 fail**（skip = 文件 symlink EPERM，本机限制） |
| 核心 + UI 定向 | 同上，6 个文件（见 §6） | **163 tests / 163 pass / 0 fail / 0 skip**，exit 0 |
| E-ALL 离线验证器 | 同上 | `node scripts/e-all-verify/run.cjs --mode offline` **exit 0**（日志 `lead-eall-offline-rerun.log`） |
| 真实链原件 | `docs/evidence/e-all/real/` | 真实 Flash 链 21/24 次调用、四检查 PASS、partial 提交、adopt v2、undo/redo、exportTreeDigest |

原始日志都在 `.tmp/loop/rounds/E-ALL/`：
`lead-core-rerun.log`、`lead-eall-offline-rerun.log`、`lead-ui-image-probe.log`。

---

## 3. Findings（新会话逐条复核后再派修）

完整表格见 **`.tmp/loop/rounds/E-ALL/ACCEPTANCE.md` §3**。摘要：

### E-F1 · blocker · 产品里无法把参考图送进模型

证据链：

1. `src/components/agent/workspace/ReferenceImageField.jsx:29–38`
   选图只做 `FileReader.readAsDataURL` 拿预览，回调 `onSelect({name, bytes, mime, previewUrl})`，**没有 assetId**。
2. `src/hooks/workspaceAgentRun.mjs:405`
   `if (state.image && state.image.assetId) payload.imageAssetIds = [...]` → assetId 恒为 `null`，**永不上送**。
3. `desktop/main.cjs:419–424`
   `registerAgentToolsIpc(ipcMain, { userDataDir, checks:null, coordinator, emitProgress })`
   —— **没有注入 `attachments`**。
4. `desktop/agent-tools-ipc.cjs:1102–1104`
   `agent:add-image-asset` 在 `attachments` 缺失时恒返回 `AGENT_RUNTIME_TOOL_MISSING`。
5. `attachReferenceAsset(assetId)` 要求先有 `runId + turnId`，首轮 run 之前不存在 → 鸡生蛋。

独立复现（已跑过，日志在 `lead-ui-image-probe.log`）：

```powershell
node .tmp\loop\rounds\E-ALL\lead-ui-image-probe.mjs
```

```
selectedImage.assetId            = null
runPayloadKeys                   = ["projectId","targetPage","utterance"]
runPayloadHasImageAssetIds       = false
runDispatchedImage               = false
```

**为什么不只是"功能缺失"**：`workspaceModel.mjs:425–431` 已经正确算出
`visionStatus:'BLOCKED'` 和文案「本次运行不会携带图片」，但 `RunControlBar.jsx:30–36` 的
`runBlockers` 不含「未登记资产」→ 按钮可点、运行会真正发出一次纯文本请求。
E1 明确禁止"悄悄退化成纯文本生成"。用户会以为自己发的是图。

**修成什么样才算过**：

- 选图即可完成受控资产登记（或在首轮 run 前有可用 pick/attach 路径），拿到真实 `assetId`；
- 无 `assetId` 时运行按钮禁用并给出原因；
- 新增 UI 端到端回归：选图 → 运行 → payload 含 `imageAssetIds`；
- 负例：未登记/登记失败 → `BLOCKED`，且一次上游调用都不发。

### E-F2 · high · 四项检查在 UI 没有触发入口

`grep 'runCheck\|verifyWechat' src/**` → **0 命中**。`CandidatePanel` 只读展示 checks。
唯一触发是模型在 Runtime 内调 `run_check`。
需要决定并在文档写清：**是"检查由 Agent 触发、UI 只读"，还是 UI 要有「重跑检查」按钮**。
如果是前者，就别让用户以为能自己跑检查。

### E-F3 · high · "从同一版本导出"没有真正落地

`src/App.jsx:198–201`：`WORKSPACE_EXPORT_HOST = { executor:'MISSING' }`。
`LifecyclePanel` 只显示 `adoptedVersionId + treeDigest + exportTreeDigest` 并把用户引到"部署与导出"。
但 `exportProject` 导出的是**项目组合计划**，不是 adopted 版本树（`App.jsx:193–196` 自述）。
E 要求"采用 → 重开 → 导出同源"，现在只做到"判据可见"。

### E-F4 · medium · 页面侧真实写入未命中（执行方已自报）

真实链候选只有 `components/product-card/index.wxss`，`pages/menu/**` 0 变更。
`editor-policy` 已改为并列核对页面与组件（commit `d104f84`），但真实模型仍只改组件。

### E-F5 · medium · 真实链证据不在最终提交上

`RESULT.json.realChain.headAtRun = 0ea53f3`，最终 head = `713e8a2`，中间 4 个 commit。
严格验收要求证据绑定最终树；要么在 `713e8a2` 复跑（剩 3 次额度），要么给出逐 commit 不影响论证。

### E-F6 · low · 唯一一次修复是验证器注入的

`realChain.injected.injected = true`（验证器写坏 `pages/menu/index.json`）。
已按规定标注，合规；但**不得表述成"模型自然发现自己写错"**。

### 基线遗留（不是本轮引入，不要当回归）

- `mini:check` / `mirror:check` exit 1：fixture sha 与 Base 真源不一致 + `miniprogram/` 镜像摘要漂移；
  `ed42d53` 干净树上同样失败；修需 `mirror:sync`，本阶段禁止写 `miniprogram/**`。
- `isolation=none` 全量单进程跑时 W5 桩后端偶发失败（既有测试替换 `globalThis.fetch` 未复原）；
  官方 `npm test` 里 W5 PASS。
- 官方 `npm test` 仍余 2 条基线失败（`RESULT.json.baselineIssues`，需确认具体哪两条）。

---

## 4. 微信与 UIA 的真实状态（决定 E 的结论上限）

- **微信：BLOCKED。** `APPID_ERROR`（`touristappid` 占位）+ 模拟器 `reLaunch` 超时 ×10。
  → E3/E4 要求的 before/after 同 route 同尺寸截图、分类/详情/加减购/购物车/桌号/checkout 关键交互
  **全部没有**。
- **UIA：真实执行过。** `agent:smoke` 8/8；工作区面板 30 必需控件 + 5 条件控件 + 6 条如实断言，exit 0。
  但 **UIA 只证明控件存在且可读**，不证明"选图后真的把图送给了模型"——E-F1 正是它覆盖不到的地方。

**结论上限**：微信不可用时，即使 E-F1 修好，E 最也只能是
`开发态 PARTIAL（微信运行时 BLOCKED）`，不能写完整 PASS。

---

## 5. 下一个会话建议的执行顺序

1. **复核 E-F1**（5 分钟）：
   ```powershell
   node .tmp\loop\rounds\E-ALL\lead-ui-image-probe.mjs
   ```
   确认 `runPayloadHasImageAssetIds: false`。
2. **复核 E-F2/F3**：`grep -n "runCheck\|verifyWechat" src/` 应为 0 命中；看 `src/App.jsx:198–201`。
3. **复核 E-F5**：`node -e` 读 `RESULT.json.realChain.headAtRun` 与最终 head 比对。
4. **出验收结论**：`ACCEPTANCE.md` 已写好（verdict = `PARTIAL / 需修复`），可直接沿用或按复核结果修订。
5. **建修复轮次** `.tmp/loop/rounds/E-ALL-FIX/TASK.md`：
   - 必修：E-F1；
   - 按判断必修：E-F2（写清归属即可）、E-F3（实现导出或明确降级）、E-F5（复跑或论证）；
   - 谨慎：E-F4 需要真实模型预算，建议先 fake 证明策略生效再决定是否花额度；
   - **禁止扩范围**：不扩 8 页、不做 F/G、不碰 `templates/**` / `miniprogram/**` / Registry。
6. **交回执行会话**（`.tmp/wt-exec` / `loop/e1`），仍用「团队一次完成 + 集中复验」，不要恢复逐任务往返。
7. **复验**：在修复后的新 headSha 开干净 worktree，重跑 §6 全部命令 + `lead-ui-image-probe.mjs` 必须翻绿。
8. **定结论**：微信仍不可用 → `开发态 PARTIAL`，并明确剩余工作收敛为"微信环境与真实运行验收"。

---

## 6. 复验用确切命令

```powershell
# 1) 建干净验收树（不要在 .tmp/wt-exec 里验收）
git -c core.fsmonitor=false worktree add --detach .tmp/wt-verify-E-ALL-FIX <headSha>
# node_modules / server/node_modules 用 junction 指主树，避免重复安装

# 2) 构建
npm run build

# 3) Runtime / 图片
node --test --experimental-test-isolation=none test/runtime/*.test.cjs

# 4) 核心 + UI 定向（6 个文件）
node --test --experimental-test-isolation=none test/agent-workspace.coordinator.test.cjs test/agent-workspace.vertical-chain.test.cjs test/agent-tools-ipc.test.cjs test/desktop-contract.test.cjs test/workspace-agent-service.test.cjs test/e-all-workspace-ui.test.cjs

# 5) E0 回归（必须 0 FAIL；8 条 NOT_RUN 是实机专属）
node scripts/e0-verify/run.cjs --mode offline

# 6) E 阶段独立验证器
node scripts/e-all-verify/run.cjs --mode offline

# 7) E-F1 回归探针（修复后必须 runPayloadHasImageAssetIds: true）
node .tmp\loop\rounds\E-ALL\lead-ui-image-probe.mjs

# 8) UIA（窗口不可用要如实 BLOCKED，不能写 PASS）
npm run agent:smoke
```

---

## 7. 坑与注意事项（上一会话踩过的）

1. **验收树必须单独建**：`git worktree add --detach`，`node_modules` 用 junction 指主树，
   否则 `npm install` 会重装几百 MB。
2. **不要用 PowerShell 管道退出码当 node 退出码**：
   `node --test ... 2>&1 | Select-Object -Last 12` 的 `$LASTEXITCODE` 不可靠。
   正确做法：`node ... *> file.log; "exit=$LASTEXITCODE"`，再读日志。
3. **`RESULT.json` 是 UTF-8 无 BOM**：PowerShell 5.1 的
   `Get-Content -Raw | ConvertFrom-Json` 会因中文/换行报
   `传入的对象无效，应为“:”或“}”`。改用 `node -e "JSON.parse(fs.readFileSync(...))"`。
4. `git diff a..b --name-only` 在 PowerShell 里被 `..` 影响时，用完整 40 位 sha 字符串。
5. **Edit 工具偶发** `ReplaceFileW EIO (Win32 1175)`：重试一次即可（有时需改用 `write` 全量覆盖）。
6. **真实模型 Key** 只在 `server/.env` 的 `DEEPSEEK_API_KEY`；读进 `$env:DEEPSEEK_API_KEY`，**不打印、不落盘、不入证据**。
   官方端点 `https://api.deepseek.com`，模型 `deepseek-flash`。
7. **真实链预算**：E-ALL 已用 21/24，只剩 3 次。下一轮要**重新给预算上限**（建议 ≤12），不要复用旧额度概念。
8. **同机并发独占**：UIA/Electron 窗口、真实上游、端口 3000、`--user-data-dir` 同一时间只能一个 owner。
9. `ELECTRON_RUN_AS_NODE=1` 会让 `electron .` 退化成 Node 并崩；用 `npm run agent:app`。
10. **禁改清单**：`templates/**`、`miniprogram/**`、全局 Registry、`contract.generated.*`（手改）。
    交付物只能由 Composer 导出。

---

## 8. E 阶段完成定义（判断"修好了没有"的标尺）

### 开发态完成（不依赖微信）

- 用户在产品 UI 内：选 `menu` → 传参考图 + consent → 写设想 → 运行 → 看到真实进度 →
  看候选 diff/组件影响/四检查/ issues → submit → partial 二次确认 → adopt → undo/redo → 重开 → 导出；
- **参考图真的进模型**（E-F1 关闭）；
- `pages/menu/**` 与 `components/product-card/**` 都发生合理变化（E-F4）；
- 至少一次 issue→repair，且 revision/treeDigest 可追；
- 四检查 PASS 且绑定当前 attempt；
- R01-F1/F2/F3 保持关闭（取消/生命周期竞态/预算）；
- fake model、静态检查、UI、UIA、E0 回归全绿；
- 证据不混淆：真实 / stub-wiring / BLOCKED 三类分表。

### 完整 E（额外）

- 真实微信 before/after：同 route、同尺寸、同门店/身份；
- 分类、商品详情、加减购、购物车、桌号、进入 checkout 的真实交互；
- 截图与当前候选/版本 digest 绑定。

**微信不可用 → 只能开发态 PARTIAL，不得写完整 PASS。**

---

## 9. 总计划位置（E 之后还剩什么）

E 是**第一个可实际使用的核心功能**。E 之后按总计划：

```text
F：全 8 页（checkout / home / orders / product-detail / mine / merchant-orders）、
   新组件与页面 JS、路由与 Base/Catalog 缺口
G：统一会话、项目主流程、版本 UI、旧链退出
H：门店运营业务
I：生产化、安装包、真机与全量收尾
J：云端协作、真实支付（依赖外部条件）
```

依据：`docs/handoff/Workspace-Agent大规模重构与遗留收尾-Flash总计划.md` §9–§15。
E 只承诺 `menu + product-card` 垂直切片，**不代表全 8 页完成**。

---

## 10. 关键文件索引

### 交付与验收

- `.tmp/loop/rounds/E-ALL/TASK.md` — 本轮任务书（E1–E4 一次完成、文件所有权、DAG、硬门禁）
- `.tmp/loop/rounds/E-ALL/RESULT.md` / `RESULT.json` — 执行方交付（自报 PARTIAL）
- `.tmp/loop/rounds/E-ALL/ACCEPTANCE.md` — **lead 验收结论 + findings 全表**
- `.tmp/loop/rounds/E-ALL/lead-ui-image-probe.mjs` — E-F1 独立复现探针

### 契约与实现（都在 `713e8a2` 里）

- `contracts/workspace-agent.v1.json` — E 接口与错误码冻结
- `desktop/agent-workspace/run-coordinator.cjs` — 唯一执行所有者（run/turn/attempt/tools/checks/submit/adopt）
- `desktop/agent-runtime/{workspace-runtime,multimodal,editor-policy,redact}.cjs` — 工具循环、多模态、写入策略、脱敏
- `desktop/agent-tools-ipc.cjs` — 22 个 `agent:*` 命令
- `desktop/preload.cjs`、`src/services/workspaceAgent/index.js` — 桥与 facade（24 方法）
- `src/hooks/workspaceAgentRun.mjs` — UI 状态机（防串、错误态、导出绑定）
- `src/components/agent/workspace/**` — 14 个 UI 组件 + `workspace.css`
- `src/App.jsx:1309–1342` — 面板接入既有右栏；`src/App.jsx:198–201` — 导出宿主 MISSING

### 验证与证据

- `scripts/e-all-verify/{run.cjs,real-chain.cjs,lib/,probes/}` — E 阶段独立验证器
- `docs/evidence/e-all/{README.md,offline/,real/}` — 离线 55 条 + 真实链 + 微信 BLOCKED
- `scripts/e0-verify/run.cjs` — E0 回归入口
- `docs/evidence/workspace-agent/e0-v1/` — E0 真实证据（114 PASS / 0 FAIL / 8 NOT_RUN）
- `docs/evidence/m7/wechat/classic-noblock-menu.png` — 可复用的真实参考图
  （104,327 B，sha256 `df66d414b3d17bd213437e014390dbd9c4d3056ba9e16285f9fa52d9168eeb94`）

### 历史轮次

- `.tmp/loop/rounds/R01/` — E1-A 接口面（lead 判 REJECTED，已由 `95b044a` 关闭）
- `.tmp/loop/rounds/E1-FINAL/`、`R02/` — 已被 E-ALL 取代（各有 `SUPERSEDED.md`）
- `.tmp/loop/ledger.md` — 全部轮次台账

---

## 11. 给下一个会话的起手提示词

```text
读取 E:\智能开店app\docs\handoff\Workspace-Agent-E阶段验收交接-2026-11-26.md，
以及 .tmp\loop\rounds\E-ALL\{TASK.md,RESULT.md,ACCEPTANCE.md}。

背景：E 阶段（E1–E4）已交付在 .tmp/wt-exec（分支 loop/e1 @ 713e8a2），
执行方自报开发态 PARTIAL。上一会话已验完机械核对、build、Runtime/核心测试和 E 离线套件，
但发现 blocker E-F1：UI 选图后 runTurn 不携带 imageAssetIds，运行按钮仍可点，静默降级成纯文本；
交付 notDone 未披露这一条。

下一步：
1. 跑 .tmp\loop\rounds\E-ALL\lead-ui-image-probe.mjs 复核 E-F1；
2. 复核 ACCEPTANCE.md 里的 E-F2..E-F6；
3. 出验收结论（预计 PARTIAL / 需修复）；
4. 建 .tmp\loop\rounds\E-ALL-FIX\TASK.md，必修 E-F1，按判断修 E-F2/F3/F5，
   禁止扩范围（不扩 8 页、不碰 templates/** 与 miniprogram/**）；
5. 交回执行会话，仍用「团队一次完成 + 集中复验」；
6. 修完后在新 headSha 开干净 worktree，按交接文档 §6 复验；
7. 微信仍 BLOCKED 时结论上限是开发态 PARTIAL，不得写完整 PASS。

约束：不要动主工作树 E:\智能开店app（有用户未提交改动）；
不要 git reset/checkout -- ./clean -fd；
真实模型 Key 只在 server\.env，读进 $env: 不打印；
新给真实链预算上限（旧额度已用 21/24）。
```
