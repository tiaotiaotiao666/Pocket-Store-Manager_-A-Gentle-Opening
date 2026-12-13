# C5-A2 管理页面与 Electron 云代理交接

- 日期：2026-12-13
- 状态：**C5-A2 已实现并本地提交（未 push）**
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
