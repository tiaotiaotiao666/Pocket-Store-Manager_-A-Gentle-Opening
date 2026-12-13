# AGENTS.md

给在本仓库工作的编码 agent 的入口约定。项目背景、当前进度与阅读顺序见
[`docs/项目概览.md`](docs/项目概览.md) 与 [`docs/handoff/当前工作区交接.md`](docs/handoff/当前工作区交接.md)。

## 常用命令

```powershell
npm test                # node --test test/*.test.cjs
npm run build           # vite build
npm run desktop:dev     # vite + Electron（在普通终端里用）
npm run agent:app       # 同上，但适合 agent shell（见下方环境坑）
npm run agent:smoke     # 无障碍闭环走查：工作台 → 设置页 → 返回
npm run mini:check      # 小程序镜像结构校验
npm run mirror:check    # 校验 miniprogram/ 镜像是否与真源一致（MIRROR.json 摘要）
npm run mirror:sync     # 用 templates/base/ordering-base/1.0.0/src 覆盖同步 miniprogram/
npm run frontend:capabilities:check  # 校验图片驱动重构的能力快照与 Catalog/Base 同源
npm run frontend:verify -- --attempt <attemptDir> [--runtime]  # 候选 dry-run（可选真实微信验证）
node scripts/frontend-verify.cjs --attempt <attemptDir> [--runtime]  # 同上，直接入口
node scripts/frontend-contract.cjs --check   # 前端重构契约漂移检查（改 contracts/ 后必须 --write 再生成）
npm run app:capabilities:check    # 校验服务端 app-assistant 能力快照与 src/domain/appCapabilities.mjs 同源
npm run app:assistant:smoke       # 统一会话 UIA 走查（需先 npm run agent:app）
```

## 全应用统一会话 Agent（`app-assistant.v1`）

右侧栏在任意项目阶段都走同一个入口；契约源 [`contracts/app-assistant.v1.json`](contracts/app-assistant.v1.json)，
说明见 [`docs/app-assistant-contract.md`](docs/app-assistant-contract.md)，验收证据见
[`docs/evidence/app-assistant/README.md`](docs/evidence/app-assistant/README.md)。

- 服务端只返回 `proposal / needs-input / rejected`，**绝不返回 `applied`**；写入只发生在桌面 reducer。
- 字段目录唯一事实源是 `src/domain/appCapabilities.mjs`；服务端快照由 `npm run app:capabilities` 生成，
  不要手改 `server/src/agent/app-assistant/capabilities.snapshot.json`，也不要另写第二份字段限制。
- 字段批次原子应用；高风险项（清空、删菜、素材、AppID、模板、导出、候选采用）只登记为待确认，仍走原业务入口。
- 菜单图仍走 `agent-turn.v2`（只有 `vision.analyzed=true` 才写）；参考图只进既有候选链；
  服务端 proposal、自动测试全绿都不等于真实模型/微信运行时已验收。

## 图片驱动前端重构：用户私有候选链

单张参考图 → 受控 `FrontendPack` 候选 → 私有 workspace/Registry overlay → Composer dry-run 与微信验证 → 用户采用/撤销。
契约**说明**见 [`docs/frontend-reconstruct-contract.md`](docs/frontend-reconstruct-contract.md)，契约**机器可读事实源**是
[`contracts/frontend-reconstruct.v1.json`](contracts/frontend-reconstruct.v1.json)（生成 server/desktop 两份
`contract.generated.*`，不要手改生成物，也不要另写同义常量）。本地执行侧见
[`desktop/frontend-reconstruct/README.md`](desktop/frontend-reconstruct/README.md)，操作规范见
[`.codeartsdoer/skills/README.md`](.codeartsdoer/skills/README.md)。

- **DSL 链路已于 2026-12-07 下线**（入口单一常量 `src/domain/frontendReconstructSession.mjs` 的
  `FRONTEND_DSL_ENABLED = false`，改回 `true` 可整条恢复，代码一行未删）。下线原因：DSL 是对用户意图的
  误解（"模型不可信所以要限制表达形式"），实际代价是模型无法按参考图自由布局。删除前置见
  [`docs/frontend-dsl-retirement.md`](docs/frontend-dsl-retirement.md)（逐文件清单 + 三条必须齐全的删除证据）。
  删除执行要等用户那张真实参考图跑通之后，由 captain 另派任务；**任何人不得提前 `git rm`**。
- 下线前它的口径是：模型只产出有界 JSON DSL（`frontend-pack-draft.v1`），不产出任意 WXML/WXSS/JS/WXS/命令，
  不接受外部 URL、绝对路径或模型提供的输出目录。
- 候选只写应用私有 `<userData>/projects/<projectId>/frontend-runs/<runId>/attempts/attempt-<n>/`，
  **不写正式 `templates/**`、不改 `miniprogram/`、不重冻结全局 Registry**；正式资产入库仍走
  [`wechat-template-builder`](.codeartsdoer/skills/wechat-template-builder/SKILL.md)。
- 缺必需能力即 `rejected`；`partial`（微信验证未完成）不等于验收通过；微信工具不可用时如实标
  `BLOCKED`/`NOT_RUN`，不得用 React 预览截图冒充微信运行时截图。
- 固定验证入口只有 `npm run frontend:verify`（脚本 `scripts/frontend-verify.cjs`，退出码 0/1/2/3），
  内部只调用 `scripts/wechat-devtools-run.cjs`；不新增任意命令执行入口。
- 过程卡/报告只展示真实 trace 的工具标签、`runId`/`attempt`/状态/耗时，不展示源码、base64、
  完整 prompt 或密钥；没有真实证据时写 `BLOCKED`/`NOT_RUN`。
- 参考图重构入口在「页面骨架 → 参考图重构」；`project.json.frontendReconstruct` 只存识别/草稿/
  候选摘要和证据，不存图片正文。重开项目只回读资产并只读复核候选，**不自动重新识别/构建/验证**。

## 参考图重构「AI 直接改代码」（`frontend-code-edit.v1`，实验模式）

说明见 [`docs/frontend-code-edit.md`](docs/frontend-code-edit.md)，方案见
[`.codeartsdoer/plans/frontend-code-edit/plan.md`](.codeartsdoer/plans/frontend-code-edit/plan.md)。

- **2026-12-07 转向**：入口收敛为「上传参考图 → 用 AI 重构前端（实验）」单按钮；起点不再依赖 DSL 草稿，
  由 `desktop/frontend-reconstruct/base-candidate.cjs` 从 Base 骨架直接物化（137 文件 + 逐字节校验）；
  模型改为**工具循环**（7 个只读契约工具，见下），不再靠提示词猜我们有什么。

- 契约唯一事实源 `contracts/frontend-code-edit.v1.json`，生成 `desktop/frontend-reconstruct/code-edit-contract.generated.cjs`
  与 `server/src/agent/frontend-reconstruct/code-edit-contract.generated.ts`；改契约后必须
  `node scripts/frontend-code-edit-contract.cjs --write` 再 `--check`，不要手改生成物，也不要另写同义常量。
- 服务端 `POST /api/v1/agent/frontend-reconstruct/code-turn` **只返回** `code-edit.v1` 提案（`outcome` 只有
  `proposal/needs-input/rejected/model_error/truncated/time_limit/aborted`，**永不返回 applied**），
  **绝不写用户磁盘**；截断/超时/不可用一律 fail-closed（502），截断当步整体作废、残片不解析。
- 落盘只发生一次：桌面主进程 `desktop/frontend-reconstruct/code-edit.cjs` 全或无应用提案（路径白名单
  `pages/**`、`components/**` —— **候选目录里没有 `src/` 这一层**：真源 `templates/.../src` 的 `src` 只是
  仓库目录名，小程序约定是 `app.json` 与 `pages/` 同在工程根；禁改
  `app.*`/`project.config.json`/`env.js`/`sitemap.json`/`templates/**`/`miniprogram/**`），
  写前快照、失败可字节级回滚；拒绝一律返回契约 `CODE_EDIT_*` 码 + 更细 `reason`。
- 循环 `code-loop.cjs`：每轮 `code-turn → 落盘 → 投影刷新 → dryRun`，**到此为止就返回候选**；
  **不跑微信实时验收**（2026-12-13 用户要求下线：脚本不卡门禁，验收由用户自己在界面上完成）。
  **投影刷新不能省**（`candidate/` 改了必须重建 Composer 读的 overlay，否则后续构建拿旧副本）。
  终态只写 `NOT_RUN` + `CODE_LOOP_PREVIEW_ONLY`（并附 `staticOk`/issues 事实），**永不写 `PASS`**；
  静态编译没通过时 summary 必须写明「本地静态编译未通过」，但仍不替用户决定是否采用。
  轮次默认 3、硬上限 5（契约 `roundsDefault/roundsLimit`，越界拒绝不夹取）。
- **组件策略（2026-12-14 改口）**：原「禁止第二套组件」已撤销。现在**允许在 `components/` 下新建组件、也允许删除**
  不用的旧组件（沙箱守卫已删，`REASONS.DUPLICATE_COMPONENT` 常量保留但不再产生）。约束上移到提示词：
  「不许留两套同职责实现，不用的旧组件请 delete」，新建组件须在目标页 `index.json` 的 `usingComponents` 注册。
  写白名单仍是 `pages/**` + `components/**`，`app.*`/`project.config.json`/`templates/**`/`miniprogram/**` 照旧拒收。
- **模型必须看得见要改的页面（2026-12-14）**：请求 `candidateFiles[]` 允许 `content`（只给目标页四件套，
  单文件 ≤`maxFileContentChars`=12000、整轮 ≤`maxTotalFileContentChars`=16000，超限 400 不静默截断）；
  其它键（`data`/`text`/`source`…）仍然整包 400。清单截断前先排序（`prioritizeCandidateFiles`：目标页优先），
  否则 `components/` 会把 `pages/` 挤出 32 条上限、模型连页面文件名都看不到（2026-12-14 前真实如此）。预览模式还有默认指令（用户没写要求时）与
  「第一轮不算结构性（没动 `.wxml/.json`、只写一个文件）就再来一轮」的 `previewStepSize` 规则，
  逐轮 `preview.step` 记进 `round.json`。终态仍是 `NOT_RUN` + `CODE_LOOP_PREVIEW_ONLY`，绝不写 `PASS`。
  详见 [`docs/frontend-code-edit.md`](docs/frontend-code-edit.md) §5.4。
  起因：一轮只 patch 一个 `.wxss`（+32 行）、零拒收，成品和模板一模一样。
- IPC 通道 `frontend:run-code-loop` **默认不注册**，由 `desktop/main.cjs` 的 `enableCodeLoop: true` 打开；
  payload 只认 9 个键（`projectId/runId/attempt/mode/targetPages/image/instructions/maxRounds/wallClockMs`，
  另有内部键 `previewOnly`，生产恒为 `true`；`attempt` 缺省或 `null` 且 `mode:'base'` 时从 Base 骨架起跑，
  `mode:'attempt'` 必须带 `attempt`），
  返回体回传 `runId`+`attempt`（UI 重跑同一 attempt 用它，不要自己从前缀抠值），
  **`ok` 恒为 false**（脚本结论不当验收），候选是否落盘看 `candidateGenerated`，
  `staticOk`/`issues` 只是事实；回灌 issues 只送契约合法大写码。
- 模型侧能力：7 个**只读**契约工具（`list_components / get_component_contract / list_services /
  get_service_contract / get_backend_routes / get_store_shape / list_data_paths`），全部从能力快照读、零 IO；
  预算走统一 `turn-budget`（模型调用 ≤6 / 工具调用 ≤6），**预算耗尽必须 5xx + 明确 `CODE_TURN_*`，
  禁止映射成 429**（429 会被读成"被限流"，实际是模型打转）；失败回灌只走 `runtime/turn-issue.ts`
  归一器，message 必须非空、带「期望/实际」、同点重复带「第 N 次」；`trace` 只写不读、永不回灌 messages。
- 请求域名白名单由宿主配置：`<userData>/frontend-code-edit/request-domains.json`
  （`schemaVersion=frontend-code-edit-request-domains.v1`，只收域名与 `*.父域`，不收 IP）。缺失即 **fail-closed**。
- 边界诚实：文件级 symlink 检测在 Windows 需特权、本机为 `BLOCKED`（只有目录 junction 真实验过）；
  白名单只挡字面量绝对 URL，挡不住 `'https://'+host` 拼接；内容扫描是启发式，不是沙箱级隔离。
- 全过程**不许**声称"真实 DeepSeek / 真实微信运行时已验收"。微信实时验收已于 2026-12-13 下线：
  采用记录写 `userAccepted: true`，`runtimeStatus` 如实为 `NOT_RUN`，任何呈现层都不得把它读成"验收通过"；
  验收只有一条真实来源 —— 用户自己在界面上预览后点采用。
- 采用后的导出走**整棵复制**（`copyDirectCandidate`），产物**不是** Composer 产物：没有 `composition.lock.json`。
  AppID 写入与预览打开对它有独立口径（`applyAppidToDirectProduct` / `inspectDirectProduct`，判据是
  `generation-report.json.source === 'frontend-code-candidate'`）；**任何人不得给它补一份假的 lock**。
  分叉点只在 `desktop/composer-ipc.cjs` 的 `composer:apply-appid` 与 `desktop/devtools-launch.cjs`，
  详见 [`docs/frontend-code-edit.md`](docs/frontend-code-edit.md) §6.1。

## 小程序目录的身份：`miniprogram/` 是只读镜像，不是交付物

- 真源唯一：`templates/base/ordering-base/1.0.0/src`。`miniprogram/` 由
  `npm run mirror:sync` 从真源复制而来，根目录 `MIRROR.json` 记录真源路径、文件数与摘要。
- 不要手改 `miniprogram/`：手改会在下次同步被覆盖，也会让 `mini:check` 的摘要校验失败。
- 交付物只能由 Composer 导出（`node scripts/composer/cli.cjs --plan ... --out ...`），
  导出目录才是可以交给微信开发者工具的成果；`miniprogram/` 目录不得当作导出成果提交或汇报。
- `assets/tabbar/*.svg`、`components/poster-carousel/*` 是仅存在于镜像里的用户资产，
  同步脚本保留不删。

## 界面调试：优先用无障碍树，不要靠截图

本项目已接入 `agent-desktop`（devDependency），它读取 Windows UI Automation 树，
元素带 `@snapshot:eN` 形式的 ref，点击/输入后必须重新快照验证。完整说明见
[`docs/agent-accessibility-debugging.md`](docs/agent-accessibility-debugging.md)。

```powershell
npm run agent:snapshot                  # role | name | ref
npm run agent:find -- 设置与自检
npm run agent:click -- "设置与自检"      # 语义点击，默认不抢焦点
npm run agent:type -- "搜索项目" "源麦甜" # 省略文本表示清空
npm run agent:verify -- "运行环境与自检"  # 文本缺失则退出码 1
```

规则：

1. 改完界面先跑 `npm run agent:smoke`；新增关键控件时补一条 `agent:verify` 断言。
2. 新增可交互控件必须有可读名称：可见文本即可，纯图标按钮必须 `aria-label`；
   关键容器给 `role` + `aria-label`；需要稳定锚点时给 `id`（会映射为 UIA `automation_id`）。
3. 同一屏避免同名按钮；同名会导致 `AMBIGUOUS_TARGET`。
4. ref 只属于当次快照：`STALE_REF` / `AMBIGUOUS_TARGET` 时重新快照，不要复用旧 ref。
5. 截图只能作为辅助证据；不得把 React 预览截图当作微信运行时截图。

## 环境坑

- **`ELECTRON_RUN_AS_NODE=1`**：从 Electron 宿主派生的 shell 会继承它，使 `electron .`
  退化为纯 Node，在 `desktop/main.cjs:17` 抛 `TypeError: Cannot read properties of undefined (reading 'getPath')`。
  用 `npm run agent:app`，或先 `Remove-Item Env:ELECTRON_RUN_AS_NODE`。
- PowerShell 里传 ref 必须加单引号：`click '@s3rhd5srv3woid:e12'`。
- Chromium 首次构建无障碍树慢，快照超时用 `--timeout-ms 25000`（脚本默认已是 25000）。
- 不要用 `Set-Content -Encoding UTF8` 落盘 JSON（带 BOM），用 `agent:snapshot --out`。

## 边界

- `build.files` 不含 devDependencies，agent-desktop 只用于本机开发，不随安装包分发。
- 微信小程序页面内部仍用 `miniprogram-automator`；微信开发者工具 GUI 尚未用 agent-desktop 验证。
- 不要 `git reset --hard` / `checkout -- .` / `clean -fd`：工作区有未提交改动。
- 不要把密钥写入前端、导出工程、日志或仓库。
