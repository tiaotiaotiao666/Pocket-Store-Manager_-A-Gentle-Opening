# C5-A2 管理页面与 Electron 云代理交接

- 日期：2026-12-13（2026-12-14 补本地部署预演与发布证据，见第 12 节）
- 状态：**C5-A2 已实现并本地提交（未 push）；本地部署预演已闭环（release 资产清单 + 各阶段退出码 + HTTP 证据，见第 12 节）**
- 适用任务：C5-A2（同源 `/admin` 只读管理页、Electron 显式本机直连/云端代理传输、云代理失败无静默回退）
- 上游契约：`docs/handoff/C5-A1-统一模型出口与管理API交接.md`（`model-proxy.v1`、七个只读管理 API、`PlatformAdminGuard`）
- 起始基线：`97c223f76700ac57076a8c59ad6804d32f15e031`（分支 `main`）
- 一句话结论：**管理页与云代理传输都已落地并取到真实证据；真实模型调用仍为 `REAL_MODEL_NOT_RUN`，Windows 根构建仍为 `WINDOWS_ENV_BLOCKED`，公网部署与微信运行时不在本阶段。**

---

## 1. /admin 静态路径与配置

- 仓库源目录：`cloud-admin/`（`index.html` / `app.js` / `styles.css`，原生 HTML/CSS/JS，无新框架、无构建链）。
- 部署复制：`deploy/scripts/build.sh` 把 `cloud-admin/` 复制到 `server/public/cloud-admin/`（缺资产 → `ADMIN_SOURCE_MISSING` / `ADMIN_BUILD_FAILED`）。
- 运行期目录：`CLOUD_ADMIN_DIST_DIR`（`server/src/cloud-export/cloud-export.config.ts` 的 `adminDistDir`）。
  留空时 `deploy/scripts/start.sh` 默认 `<app>/server/public/cloud-admin`；目录缺 `index.html` → `ADMIN_DIST_MISSING`（服务启动失败，不静默降级）。
- 服务端挂载：`server/src/main.ts` 的 `ADMIN_ROUTE_PREFIX = '/admin'` + `installAdminStatic(app, distDir)`，**必须先于 cloud-demo 静态安装**（否则会被 demo 的 SPA 回落吞掉）。
  - 只对 `/admin` 与 `/admin/` 返回 `index.html`（`Cache-Control: no-store`、`Content-Security-Policy: script-src 'self'`、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`）。
  - 其余未命中的 `/admin/*` 一律 `404 {"code":"ADMIN_ASSET_NOT_FOUND"}`，不回落成 HTML。
  - 非 GET/HEAD 直接放行给后续路由；`express.static` 使用 `index:false, redirect:false`。
- 路由不被覆盖：`/api/v1/**`、cloud-demo 根路径、ZIP 下载路由与 `/api/v1/health` 均保持原行为（已有真实服务测试覆盖）。

## 2. 管理员授权与登录步骤

1. 打开 `https://<host>/admin`（静态 HTML 可公开加载，不含任何数据）。
2. 用现有演示登录换取项目自己的 Bearer Session：`POST /api/v1/cloud-export/demo/login`（访问码由用户输入，页面只把它放进 `sessionStorage`，不写 URL、不打印控制台）。
3. 管理员身份**只由服务端数据库决定**（`users.is_platform_admin`）；页面里的任何 `role=admin` 标记都无效。
4. 演示环境需要管理员时，只用现有离线脚本显式授权（部署包没有任何公开提权通道）：
   ```bash
   # 先登录一次拿到用户 id（管理 API 或数据库），再离线授权
   node server/scripts/grant-platform-admin.cjs --list
   node server/scripts/grant-platform-admin.cjs --user-id <id> --grant --confirm
   node server/scripts/grant-platform-admin.cjs --user-id <id> --revoke --confirm
   ```
   该脚本没有 `--help`，参数即上面三种组合。
5. 页面状态语义（不自动循环重试）：
   - `401`：未登录或会话失效 → 清 Session，只给「重新登录」按钮；
   - `403`：已登录但不是平台管理员 → 只给**手动**重试；
   - `503`：暂时无法核实管理员身份 → 只给**手动**重试；
   - 其它 API 错误：显示脱敏错误，不伪造空数据。

## 3. 管理 API 消费方式

七个接口全部只有 `GET`，全部由 `PlatformAdminGuard` 保护：

```
/api/v1/admin/overview
/api/v1/admin/model-calls
/api/v1/admin/providers
/api/v1/admin/quotas
/api/v1/admin/audit-logs
/api/v1/admin/jobs
/api/v1/admin/artifacts
```

- 查询参数由服务端 `parseAdminQuery` 校验：`page`（≤1000）、`pageSize`（≤100），未知参数 → `400 ADMIN_QUERY_INVALID`。
- 页面只做有界分页与筛选（时间 / Provider / model / operation / status），只显示 `requestId`、耗时、Token、图片数与脱敏 `errorCode`；**不显示 Prompt、base64、完整响应或 Key**。
- Provider 页只读显示 `configured`、模型与安全配置字段；页面没有任何密钥输入框、保存按钮或假编辑按钮。
- 配额页以 `limits.enforced` 决定展示：`true` → 「限流已启用」，`false` → 「仅记账」（绝不把 `enforced:false` 显示成「限流已生效」）。
- 本阶段没有管理写操作：页面不显示启用/禁用/删除/充值/改密钥按钮。
- 所有动态文本走 `textContent`（源码中没有 `innerHTML =` 赋值），无 `localStorage`，无 `console` 输出。
- `jobs` / `artifacts` 的「列表 + 分页」是在 A1 汇总字段上的**纯追加**：`items` / `listTotal` / `page` / `pageSize`，既有字段语义未改。
  - `jobs.items`：`id / projectId / state / progressStage / progressPercent / errorCode / attempts / createdAt / updatedAt`
  - `artifacts.items`：`id / jobId / projectId / state / bytes / fileCount / storageKind / createdAt`
  - SQL 不含 `owner_id` / `storage_key` / `sha256` / `error_message`。

## 4. Electron：local-direct / cloud-proxy

- 设置项：`modelTransport`，取值 `local-direct`（**默认**）| `cloud-proxy`，存在桌面设置里（`desktop/settings-store.cjs`）。
- UI：`src/components/settings/SettingsPanel.jsx` 新增「模型传输」下拉，并显示**当前实际模式**与云会话状态（`settings:model-transport:get` → `{mode, cloud:{environment, signedIn}}`，不含 Token）。
- 选择层：`desktop/model-transport.cjs`（`createModelTransportSelector`）
  - 默认与任何未知值一律 `local-direct`（不静默改默认）；
  - `cloud-proxy` 只调用云 transport，失败直接抛错。
- 云 transport：`desktop/model-cloud-transport.cjs`（`createCloudModelTransport`）
  - 复用云导出的 origin 与 Bearer Session（`desktop/cloud-export.cjs` 新增主进程专用 `modelProxy.session()/invalidate()/status()`，**不进 IPC channels**）；
  - 要求有效 HTTPS origin（非 HTTPS → `CLOUD_PROXY_ORIGIN_INVALID`；`allowInsecureOrigin` 仅测试/本地回环用）；
  - 不读 safeStorage Key，不把本机 Key 发给服务端；不依赖 CloudIDE Cookie；
  - 只在 `model:chat` 的传输选择层接线，**没有**把桌面 Agent 工具循环搬到服务端。
- IPC 变化：
  - `settings:model:chat` 走选择层，结果新增 `transport` / `requestId` / `provider`；
  - 新增 `settings:model-transport:get`；
  - `cloud-proxy` 模式下 `settings:model:test` 直接返回 `MODEL_TRANSPORT_CLOUD_PROXY`，不读本机 Key。
- `desktop/agent-runtime/model-chat.cjs` / `workspace-runtime.cjs` 只透传 `cloudTransport` 与 `getTransportMode`，并新增 `transportMode()`。

## 5. 云代理请求与响应映射

请求（桌面 → `POST /api/v1/model-proxy/chat`）只允许白名单字段：

```
messages / tools / tool_choice / response_format / max_tokens / temperature
```

- 禁止且**从不发送**：`baseUrl` / `apiKey` / `provider` / `model` / `url` / `headers`（出现即 `CLOUD_PROXY_REQUEST_INVALID`，不静默丢弃）。
- 消息字段：`role` / `content` / `name` / `tool_calls` / `tool_call_id`；`content=null` 只允许出现在带 `tool_calls` 的 assistant 消息上。
- 多模态：继续支持 `text` 与内联 `data:image/(png|jpeg|webp);base64,...` 片段（最多 4 张由服务端把关，桌面侧只做形状校验）。
- 请求体上限 2 MiB（与 `MODEL_PROXY_MAX_BODY_BYTES` 默认一致，服务端权威）。

响应（`model-proxy.v1` → 与本机 direct 对等的形状）：

| 服务端字段 | 桌面映射 |
| --- | --- |
| `contractVersion` | 必须为 `model-proxy.v1`，否则 `CLOUD_PROXY_RESPONSE_INVALID` |
| `message.content` | `content`（`null` → `''`） |
| `message.toolCalls[].id / name / argumentsText` | `toolCalls[].id / name / arguments`（**id 原样保留，绝不重新生成**） |
| `usage` | `{promptTokens, completionTokens, totalTokens}` 或 `null` |
| `finishReason` | `finishReason` |
| `truncated` | `truncated` |
| `provider` / `requestId` | `provider` / `requestId` |

## 6. 工具往返合同（本地执行边界）

桌面端继续负责：本地文件工具、读项目、应用候选、diff、编译/校验、截图与候选验证、撤销与持久化。
服务端 `model-proxy` 只完成**一次** ChatCompletion。

多轮工具循环：

1. assistant 返回的 `toolCalls` 转为下一次请求的 `tool_calls`（保留 `id`、`type=function`、`name`、`arguments`）；
2. 工具结果以 `role=tool` + **原** `tool_call_id` 带回（`name` 一并保留）；
3. 不重新生成 `tool_call_id`，不丢失 `name` / `arguments` 或 tool 与调用的对应关系；
4. `assistant content=null` 仅在存在 `tool_calls` 时使用；
5. 不调用 `WORKSPACE_RPC_UNAVAILABLE` 的云工具入口冒充本地工具执行。

## 7. 无 fallback 证据

`desktop/model-cloud-transport.cjs` 内**没有任何回退分支**（`describe()` 返回 `{transport:'cloud-proxy', fallback:false}`）；
`desktop/model-transport.cjs` 在 cloud 模式下只调用 cloud，失败直接抛错，不切换模式、不读 safeStorage、不调用本机 direct。

失败一律返回真实脱敏错误码：
`CLOUD_PROXY_UNREACHABLE`（网络）、`CLOUD_PROXY_SESSION_EXPIRED`（401，并让云会话失效 → 要求重新登录）、
`CLOUD_PROXY_FORBIDDEN`（403）、`CLOUD_PROXY_RATE_LIMITED`（429）、`CLOUD_PROXY_UPSTREAM_ERROR`（5xx）、
`CLOUD_PROXY_TIMEOUT`（超时）、`CLOUD_PROXY_RESPONSE_INVALID`（非法响应）、`CLOUD_PROXY_REQUEST_REJECTED`（400）、`CLOUD_PROXY_PAYLOAD_TOO_LARGE`（413）。

测试证据：`test/c5-a2-model-transport.test.cjs` 对 8 类失败逐一断言 **本机 direct spy 调用次数为 0**，
并断言只发出一次云请求、401 使会话失效、日志只含 `transport/code/status/requestId/latencyMs`（无 Key / Token / Prompt / base64）。
用户手动切回 `local-direct` 是一次**新的用户操作**，不是失败后的自动降级。

## 8. 部署包新增文件

- `cloud-admin/index.html`、`cloud-admin/app.js`、`cloud-admin/styles.css`（仓库源，`build.sh` 复制到 `server/public/cloud-admin/`）。
- `desktop/model-cloud-transport.cjs`、`desktop/model-transport.cjs`（`scripts/check-packaging.cjs` 已把它们加入必需文件集）。
- `server/src/main.ts`（`installAdminStatic`）、`server/src/cloud-export/cloud-export.config.ts`（`CLOUD_ADMIN_DIST_DIR`）。
- 部署脚本与文档：`deploy/scripts/build.sh`、`deploy/scripts/start.sh`、`deploy/scripts/preflight.cjs`、
  `deploy/env/cloud.env.example`、`deploy/README.md`、`docs/码道部署执行手册.md`（新增第 15 节）。
- 不需要公开静态源代码之外的任何秘密。

## 9. 测试与真实证据

| 命令 | 环境 | 结果 |
| --- | --- | --- |
| `node --test test/c5-a2-model-transport.test.cjs` | Windows / Node 22.16.0 | exit 0，**16 pass / 0 fail** |
| `npx vitest run test/c5-a2-admin-static.test.ts test/c5-a2-admin-page.test.ts test/c5-a2-admin-readonly.test.ts`（server） | Windows | exit 0，**3 files / 30 tests passed** |
| `node --test test/c5-a2-real-integration.test.cjs`（`C5A2_DATABASE_URL` 指向真实 MySQL） | Windows + Docker MySQL 8.0 | exit 0，**1 pass**（见下） |
| `npx vitest run`（server 全量） | 真实 MySQL（源库 `smart_store` + 测试库 `smart_store_test`） | exit 0，**63 files / 1008 tests passed** |
| `npm test`（根全量） | Windows | exit 1，**1845 tests / 1834 pass / 4 fail / 7 cancelled** = 已知根基线，无新增回归 |

真实本地集成（C）具体证据：

- 真实 NestJS（`server/dist/main.js`）+ 真实 MySQL + 真实 `POST /api/v1/model-proxy/chat` 路由；
- **伪上游**：本地受控 HTTP 服务（明确标注，不是真实模型）；服务端 `DEEPSEEK_API_KEY` 用的是伪上游 Key，**没有**从 safeStorage 取 Key；
- 请求从桌面 `settings:model:chat` 发出 → 云代理 → 伪上游返回 `tool_calls` → **本地**执行 `read_file`（真实读盘）→ **本地**应用候选 + diff + `node --check` 校验 → 第二轮把 `tool_call_id` 原样带回 → 伪上游返回最终文本；
- 断言：桌面 direct spy = **0**；桌面→服务端请求体不含 `baseUrl/apiKey/provider/model/url/headers`；上游第二次请求里 `tool_calls[0].id` 与 `tool_call_id` 都是 `call_real_1`；真实台账 `model_call_logs` 出现 2 条 `model-proxy-chat` / `success`；
- 同一真实服务上还验证了 `/admin` 200（含 CSP）、`/api/v1/admin/overview` 的 401 / 403 / 200 与 `/admin/nope` 404。

## 10. NOT_RUN / BLOCKED

- `REAL_MODEL_NOT_RUN`：没有安全的服务端真实模型配置，**未执行任何真实模型调用**；C 的上游是伪上游。
- `WINDOWS_ENV_BLOCKED`：Windows 侧根 `npm run build`（vite/esbuild）保持阻塞，未改 Defender / 权限 / node_modules / 构建脚本绕过；构建与部署预演走 Linux/WSL。
- 公网部署、隧道、push、OBS/S3/OSS、云端 ZIP 海报打包、`posterAssetId` 真实化、C4 微信运行时验收、历史 miniprogram 镜像修复、Provider 密钥编辑、用户/任务状态管理写操作、新模型供应商：**本阶段均未做**。
- 未在真实 Electron GUI 里做人工点击验收（本阶段为自动化测试 + 真实服务证据）。

## 11. 下一阶段边界

- 云端海报（OBS/S3/OSS、ZIP 打包、`posterAssetId` 真实化）与最终联合验收不在本阶段。
- 本阶段只保证：管理页只读、云代理只替换模型传输、本地工具与候选验证留在桌面端、云代理失败不静默回退。
- 后续 CodeArts 只部署时，管理员授权必须用第 2 节的离线脚本完成；不要在部署包里加任何公开提权通道。

## 12. 本地部署预演与发布证据（2026-12-14）

本节补齐上一轮中断的两项：**release 包中 `cloud-admin` 静态资产的真实文件清单**、**本地部署预演全流程退出码**。补充第 9 节，不改动任何实现代码。

### 12.1 中断现场核实（只读，未做任何写操作前完成）

| 检查项 | 实际状态 |
| --- | --- |
| 主仓库 HEAD | `65b1a51006cb4183a337bd9ec7c967867735f2db`（`main`，与基线一致） |
| 主仓库工作区 | 只有 `scripts/dev-desktop.cjs`、`scripts/huawei-probe.py` 两个未跟踪用户脚本，未读取/修改/提交 |
| WSL `~/c5a2/repo` HEAD | `65b1a51006cb4183a337bd9ec7c967867735f2db`，工作区干净 |
| 上一轮 release worktree | 已创建，HEAD 同为基线、工作区干净，但 **`server/node_modules`/`server/dist`/`server/public` 全部不存在** |
| `current` 符号链接 | 不存在 |
| `.deploy-state/run`、`logs` | 均为空 → 上一轮没有启动过 API/Worker |
| 3210 端口 | 无监听，无遗留 API/Worker 进程 |
| 目标库 `smart_store_cloud` | 存在但无表、无 `_prisma_migrations` → migrate 未执行过 |
| `deploy/.env` | 存在，权限 `600`，只确认存在性与权限，未读取/输出任何访问码、密码、Key、Token |

结论：上一轮只完成了 `git worktree add`（release 目录 2026-12-14 00:19 生成），install/build/migrate/start 均未跑。因此**没有"重放已有结果"的风险**，也无需 `rm` 清库或强制重置。

### 12.2 恢复方式（续跑，不是重放）

1. 删除该**不完整**的 release worktree（已核实：HEAD 等于基线、工作区干净、无任何构建产物、无 `current` 链接）——`git worktree remove --force` 退出码 0。
2. 从 `preflight.sh` 开始重跑，`release.sh` 首次在 `nest build` 阶段遇到 **Node 22.22.1 的 V8 崩溃**（`Fatal error: unreachable code`，退出码 133，非项目代码问题）；原地重试 `npm run build` 退出码 0。
3. release 目录已存在时不再重跑 `release.sh`（该脚本对已存在 release 会 `RELEASE_EXISTS` 拒绝），改为**续跑其剩余两步**：`install.sh` 已在前次 run 完成（`npm ci` + `prisma generate`）；`build.sh` 退出码 0；`switch_current` 用 `lib.sh` 相同原子写法（`ln -sfn` + `mv -Tf`）切换，退出码 0。
4. 之后 `migrate → start → healthcheck → verify-artifacts → HTTP 验证 → stop` 全部由本轮实际执行。

> V8 崩溃属本机 Node 运行时偶发问题（同一命令 3 次重试中仅首次崩溃），不修改任何构建脚本或 `node_modules` 规避；若 CodeArts 侧出现同样现象，重跑构建即可。

### 12.3 release 中 cloud-admin 三个文件的真实清单

release SHA：`65b1a51006cb4183a337bd9ec7c967867735f2db`
release 目录：`.deploy-state/releases/65b1a51006cb4183a337bd9ec7c967867735f2db/server/public/cloud-admin/`

| 文件 | 字节数 | sha256 | 与仓库源 `cloud-admin/` 一致 |
| --- | --- | --- | --- |
| `index.html` | 3076 | `fc12f53cdb75152c15f735f905847cc9ea0df94751adc325a0dd632119b11db4` | 是 |
| `app.js` | 29382 | `f694d39046cb8b5e218d5ba1a40a015f2182ea464f88dddc9c7733d54ab49a96` | 是 |
| `styles.css` | 4025 | `c867140fee1289b22f64b771f510bddc8b9024bc273b6fdf23780e127e63a6c8` | 是 |

- 依据是 `ls`/`stat`/`sha256sum` 对 release 目录的实际读取，不是 `build.sh` 的代码推断。
- 同一 release 内另有 `server/public/cloud-demo/{index.html,app.js,styles.css}`，`server/public` 共 6 个文件。
- `server/build-info.json`：`{"commitSha":"65b1a51006cb4183a337bd9ec7c967867735f2db","builtAt":"2026-12-14T02:07:01.638Z"}`。
- 构建产物：`server/dist/main.js`（14613 字节）、`server/dist/worker/main.js`（5252 字节）。

### 12.4 各阶段退出码

环境：WSL Ubuntu（Node 22.22.1 / npm 10.9.4）、一次性容器 `c5a2-mysql`（MySQL 8.0.46，127.0.0.1:3307，库 `smart_store_cloud`）、MySQL 客户端用官方 minimal tarball + 本地 ncurses5 库。

| 阶段 | 命令 | 退出码 | 结果 |
| --- | --- | --- | --- |
| preflight | `deploy/scripts/preflight.sh` | 0 | 环境变量检查通过；告警 `CLOUD_DEMO_DIST_DIR`/`CLOUD_ADMIN_DIST_DIR` 未显式设置（`start.sh` 走默认 `<app>/server/public/...`） |
| release（首次） | `deploy/scripts/release.sh 65b1a51…` | **133** | `npm ci` + `prisma generate` 完成；`nest build` 时 Node V8 fatal（运行时偶发），非代码缺陷 |
| release（续跑 install） | `install.sh` 效果 | 0 | 首次 run 内已 `npm ci` + `prisma generate` 成功（既有状态核实） |
| release（续跑 build） | `build.sh` | 0 | 迁移清单检查通过、`cloud-export.v1` 合同自洽检查通过、admin/demo 静态复制完成、`build identity: 65b1a51…` |
| release（续跑切换） | `switch_current`（与 `lib.sh` 同款原子写法） | 0 | `current → .deploy-state/releases/65b1a51…` |
| migrate | `deploy/scripts/migrate.sh` | 0 | 本次执行 6 条，**6/6 applied**；`{"status":"ok","expectedCount":6,"appliedCount":6,"pending":[],"checksumMismatch":[],"unknownApplied":[]}`；库内 25 张表 |
| start | `deploy/scripts/start.sh` | 0 | api/worker 启动，内置就绪等待通过（`ok:true`，`buildSha` 一致） |
| healthcheck | `deploy/scripts/healthcheck.sh` | 0 | liveness 200 / readiness 200，`database/migrations/worker/artifactStorage` 全 `ok` |
| verify-artifacts | `verify-artifacts.cjs --json`（release 内副本） | 0 | 见 12.6：`ok:true`、`checked:1`、`problems:[]` |
| stop | `deploy/scripts/stop.sh` | 0 | SIGTERM 优雅停止，pid 文件清空，3210 无监听 |

### 12.5 运行中服务的真实 HTTP 验证

全部经由本机回环 `http://127.0.0.1:3210`，不经过公网/隧道。

| 请求 | 结果 |
| --- | --- |
| `GET /api/v1/health` | 200，`status=ok`、`profile=cloud`、`buildSha=65b1a51006cb4183a337bd9ec7c967867735f2db` |
| `GET /api/v1/readyz` | 200，`buildSha` 与 release SHA 一致；`process/config/database/migrations/artifactStorage/worker` 全 `ok` |
| `GET /admin` | 200，`Cache-Control: no-store`、`Content-Security-Policy: default-src 'self'; script-src 'self'; …; frame-ancestors 'none'`、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`；标题「口袋店长 · 只读管理台」 |
| `GET /admin/app.js` | 200，`text/javascript`，29382 字节 |
| `GET /admin/styles.css` | 200，`text/css`，4025 字节 |
| `GET /admin/nope` | 404 `{"code":"ADMIN_ASSET_NOT_FOUND","message":"管理页资源不存在。"}`（不回落成 HTML） |
| `GET /api/v1/admin/overview`（无鉴权） | 401 `AUTH_REQUIRED` |
| 演示登录完成后（普通用户） | 403 `PLATFORM_ADMIN_REQUIRED` |
| 离线脚本 `--grant --confirm` 后 | 200；`model-calls`/`providers`/`quotas`/`audit-logs`/`jobs`/`artifacts` 六个只读接口全部 200 |

- 管理员身份来自数据库 `users.is_platform_admin`，授权只用第 2 节离线脚本（输出 `PLATFORM_ADMIN_GRANTED userId=usr_… isPlatformAdmin=1`），演示账号即 `cloud-demo-account`。
- `overview` 响应体只有计数（`users/cloudProjects/jobs/artifacts/stores/products/modelCalls`），不含 `apiKey`/`password`/`accessCode`/`token` 字段（已按此规则逐项核对；命中的 `promptTokens` 只是计数字段名）。
- 全过程未输出演示访问码、Session/Token 值、数据库密码或连接串。

### 12.6 产物链路复验（本地回环真实执行）

- 经演示登录 → `POST /cloud-export/projects` → `POST /cloud-export/jobs`（`specDigest` 用 `sha256:canonicalJson(specSubset)`）→ worker 生成 ZIP。
- 任务 `job_jxlzukvdqlz8jra97wpm`：`queued → succeeded`，耗时 2.0s；ZIP 142441 字节、142 个 ZIP 条目，`zipSha256=55f15acb29edfa28194f18634c3e6abbd6c64715bf6dbc2ab52e9136892f6e46` 与任务记录一致，字节数一致。
- `GET /cloud-export/jobs/:id/verify` → `ok:true`，`zipSha256`、`treeSha256` 均与期望值一致（"独立复验通过：ZIP/文件树摘要与产物记录一致"）。
- `verify-artifacts.cjs`（数据库 vs 磁盘）→ 退出码 0，`checked:1`、`problems:[]`；记录 `fileCount=141` 与 ZIP 实际 142 条目属于脚本允许的"额外含绑定清单"情形。

### 12.7 收尾状态

- `stop.sh` 已停止本轮自己的 api/worker（SIGTERM 优雅退出），`.deploy-state/run` 的 pid 文件已清空，3210 无监听。
- 未停止、未删除用户其他服务：`artex-postgres`、`c5a2-mysql` 容器及其 `smart_store`/`smart_store_test` 库均保持原样；未修改任何 Windows 侧设置。
- `deploy/.env` 仍在（权限 `600`），未输出其中任何秘密值。本轮产生的临时资源只有 release 目录、迁移后的 `smart_store_cloud` 库、`.deploy-state/logs` 与 `~/c5a2/work` 下的证据日志/产物 ZIP。

### 12.8 仍为 NOT_RUN / BLOCKED（不变）

- `REAL_MODEL_NOT_RUN`：未配置真实服务端模型凭据，本阶段**没有**任何真实模型调用（第 9 节的伪上游结论不变）。
- 公网部署、隧道、OBS/S3/OSS 云端海报、`posterAssetId` 真实化、微信 C4 运行时验收、历史 miniprogram 镜像修复：均未做。
- 真实 Electron GUI 人工点击验收：仍为自动化 + 真实服务证据，未做人工 GUI 验收。
- 本次通过的是**本机回环预演**，不等于公网部署通过；release 里存在静态源码也不等于已部署。
