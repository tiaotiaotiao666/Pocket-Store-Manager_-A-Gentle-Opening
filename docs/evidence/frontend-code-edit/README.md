# 参考图重构「AI 直接改代码」验收证据（T5，2026-12-07）

> **结论先行**：自动化回归全绿；但 **真实 DeepSeek 调用、真实微信编译/截图、可观察项达标、采用与撤销的端到端 —— 全部 NOT_RUN / BLOCKED**。
> 本目录只记录**实际跑过**的东西。没有跑过的项一律写 `NOT_RUN`/`BLOCKED`，绝不拿 mock 测试输出或 React 预览冒充运行时验收。

---

## 1. 本目录内容

| 文件 | 说明 |
|---|---|
| `README.md` | 本文件：验收口径、红线抽查、未验证项 |
| `regression-summary.txt` | T5 全量回归的**原始摘要**（由脚本从运行日志抽取，非手抄） |
| 截图 / 每轮 diff / 可观察项 | **无** —— 原因见 §4（未取得真实微信运行时） |

---

## 2. 已实测：命令 → 结果 → 退出码

全部在改完后一次性连跑，退出码逐条记录在 `regression-summary.txt`：

| 命令 | 结果 | 退出码 |
|---|---|---|
| `npm test` | 1760 条：1758 pass / **0 fail** / 2 skipped（captain 串行复跑，无并行写入） | 0 |
| `npm run build` | `vite v6.4.5 building for production... ✓ built in 3.75s` | 0 |
| `cd server; npx vitest run` | 54 文件 / 858 用例全绿 | 0 |
| `cd server; npx tsc --noEmit` | 无输出 | 0 |
| `node scripts/frontend-contract.cjs --check` | 契约无漂移 `sha256:33b503d8…`（既有 DSL 契约零漂移） | 0 |
| `node scripts/frontend-code-edit-contract.cjs --check` | 契约无漂移 `sha256:2fdb2be4…` | 0 |
| `npm run mini:check` | 通过 | 0 |
| `npm run app:capabilities:check` | 快照一致 `digest=3b590eed` | 0 |
| `npm run frontend:capabilities:check` | 通过 | 0 |

分链路定向用例（各执行方与复核方已跑过，摘要见 `docs/frontend-code-edit.md` §9）：

| 用例文件 | 条数 | 覆盖 |
|---|---|---|
| `test/frontend-code-edit-contract.test.cjs` | 10 | 契约形状/硬上限/同源/漂移拦截/合法与越界裁决 |
| `test/frontend-code-edit.sandbox.test.cjs` | 16 | 全或无、路径闸门、内容扫描、禁改清单、快照回滚、白名单 fail-closed |
| `test/frontend-code-edit.loop.test.cjs` | 18 | 每轮顺序、投影刷新、终态真实性、回滚、轮次/墙钟 |
| `test/frontend-code-edit.channel.test.cjs` | 9 | 通道启用/未启用两态、payload 白名单、`ok=(status==='PASS')` |
| `test/frontend-code-edit.ui.test.cjs` | 15 | 过程卡/会话快照/不透传 base64 与源码 |
| `server/test/frontend-reconstruct.code-turn.test.ts` | 19 | 200/422/502/499 矩阵、零写盘源码扫描 |

---

## 3. 红线抽查（T5 第 1 步）

| 红线 | 抽查方式与证据 | 结论 |
|---|---|---|
| **服务端零写盘** | `server/src/agent/frontend-reconstruct/**` 全目录 grep `node:fs` / `writeFile` / `mkdirSync` / `appendFile` → **0 命中**；出站自检 `assertCodeTurnResponseForWire` 拒绝 serialized 含 `"applied"`、拒绝 `operation.path` 为绝对路径 | 通过 |
| **桌面路径防护** | `desktop/frontend-reconstruct/code-edit-policy.cjs` 闸门顺序：控制字符 → 绝对路径/盘符/UNC → 反斜杠 → `.`/`..` 段 → 长度字符集 → 禁改清单 → 写作用域 → 扩展名；对应 16 条沙箱用例含对抗探针 | 通过（文件级 symlink 例外，见 §4） |
| **域名白名单 fail-closed** | 缺失 / 不可读 / JSON 非法 / 带协议 / 空列表 一律拒；拒绝消息只报域名，不报完整 URL 与查询串 | 通过 |
| **终态不伪造** | `code-loop.cjs:1226` 先判 `runtimeStatus !== PASS`；`:1256` 再判可观察项；`:1270` 才置 `STATUS.PASS`。IPC `ok: status === RUNTIME_PASS`（`frontend-reconstruct-ipc.cjs:2020`）。UI `buildCodeEditProcessView` 只在 `ok===true && status==='PASS'` 出 PASS，无数据一律 `NOT_RUN` | 通过 |
| **IPC/preload 只追加** | `frontend:run-code-loop` 默认不注册，`desktop/main.cjs:378` 显式 `enableCodeLoop: true` 才开；未启用恰为既有 8 个 channel（frozen `deepStrictEqual` 断言）；preload 只新增 `runCodeLoop` | 通过 |
| **code-turn 请求头/契约同源** | `frontend-reconstruct-ipc.cjs:1836` `'X-Agent-Contract': CODE_EDIT_CONTRACT.CONTRACT_VERSION`（不再误用 `frontend-reconstruct.v1`） | 通过 |

---

## 4. 未验证项（**不得当作验收通过**）

| 项 | 状态 | 依据 / 复现方式 |
|---|---|---|
| 真实 DeepSeek 模型调用 | **NOT_RUN** | 19 条 code-turn 用例全部使用 stub 模型；本轮未发出任何真实模型请求（凭据与成本由用户掌控）。复现：`npm run server:dev` 后按 `docs/frontend-code-edit.md` §8 走真实请求 |
| 真实微信编译 + 运行时截图 | **NOT_RUN（工具已就绪，本轮未执行）** | 复核更正：`cli.bat` **存在**于 `E:\微信web开发者工具\cli.bat`（904 B，`desktop/devtools-cli.cjs#resolveDevtoolsCli()` 实测解析到它）。本轮实测 `cli.bat islogin` → exit 0，输出 `√ IDE server has started, listening on http://127.0.0.1:40539` 与 `{"login":true}`，即**服务端口已开启且已登录**。因此该项不是"工具缺失"，而是**没有生成真实候选、没有发起 `cli auto`/`wechat-devtools-run.cjs`**，故记 `NOT_RUN`（不得记 PASS）。复现：按 `docs/frontend-code-edit.md` §8 跑一轮实验模式 |
| 可观察项达标（分区/组件/按钮/主题/锚点/动作） | **NOT_RUN** | 依赖上一条；`compareObservable` 默认要求真实运行时截图，无截图一律不 PASS |
| 采用 → 撤销端到端 | **NOT_RUN** | 需真实 PASS 作为前置；未 PASS 时采用按钮按设计保持禁用 |
| 文件级 symlink 逃逸 | **BLOCKED** | Windows 创建文件 symlink 需特权（EPERM），该断言被 skip；**目录 junction** 用例已真实跑通 |
| 视觉一致性人工确认 | **NOT_RUN** | 需用户看真实微信截图确认，不由 agent 代签 |
| 网络白名单运行时行为 | **NOT_RUN** | 只做了静态 fail-closed 单测；真实 `wx.request` 是否命中白名单需运行时观察 |

---

## 5. 安全扫描（步骤 5：0 命中）

扫描对象：契约 JSON、生成器、两份 generated、`code-*.cjs`、`code-*.ts`、IPC/preload/main、UI 两个组件、会话模块、5 个新增测试、`docs/frontend-code-edit.md`（共 22 个文件）。

模式：`sk-[A-Za-z0-9]{8,}`、明文密钥赋值（`api_key=` 等）、内联 `base64,<40+>`、本机绝对路径（`C:\Users` / `E:\智能开店`）、AppID（`wx[0-9a-f]{16}`）。

结果：**真实命中 0**。模式命中 3 处，全部是测试里的**负向断言 fixture**，不构成泄露：

- `test/frontend-code-edit.sandbox.test.cjs:56,463,467` 的 `wx0000000000000000` / `wx1111111111111111`：假 AppID，用于断言 `project.config.json` 不可被提案修改。
- `test/frontend-code-edit.ui.test.cjs:312,330` 的 `sk-abcdefghijklmnop` / `C:\Users`：这两串本身就在「**不得出现**」的断言列表里（`assert.equal(serialized.includes(needle), false)`）。

---

## 6. 复跑（用同样的命令即可复现上表）

```powershell
npm test
npm run build
cd server; npx vitest run; npx tsc --noEmit; cd ..
node scripts/frontend-contract.cjs --check
node scripts/frontend-code-edit-contract.cjs --check
npm run mini:check
npm run app:capabilities:check
npm run frontend:capabilities:check
node --test test/frontend-code-edit-contract.test.cjs
node --test test/frontend-code-edit.sandbox.test.cjs
node --test test/frontend-code-edit.loop.test.cjs
node --test test/frontend-code-edit.channel.test.cjs
node --test test/frontend-code-edit.ui.test.cjs
```

> 注意：并发有 teammate 在写 `desktop/` 时，`test/agent-workspace.repo-safety.test.cjs` 的「desktop/ 指纹不变」会因跨进程竞争假失败；这不是回归信号。本轮全量回归期间无并行写入，0 fail。

---

## 7. T5 判定

- **可宣布**：契约/服务端/沙箱/循环/IPC/UI 六层的**自动化**验收通过，既有 DSL 链路零回归，构建与能力快照同源。
- **不可宣布**：`plan.md` §7 的完成定义（真实参考图 → 编译通过 + 微信真实截图可观察项达标 + 采用 + 撤销）**尚未达成**，缺 §4 前四行。
- 本目录因此不含任何截图与「每轮 diff」：没有真实运行时，就不伪造运行证据。
