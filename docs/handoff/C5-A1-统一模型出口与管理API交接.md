# C5-A1 统一模型出口与管理 API 交接

> 日期：2026-12-13。状态：服务端实现 + focused 测试 + server 全量回归 + **真实 MySQL 8.0 迁移/双实例验证**完成；本地提交（未 push）。
> 起始基线：`main` @ `43cd0a89a776bc797094c1789e88db1b2e36cc12`。
> 一句话结论：服务端所有真实上游模型 HTTP 请求现在只有一个出口（ModelGateway），每次真实上游请求落一条可重启持久化的 `model_call_logs`；平台管理员身份、AdminAuditLog、数据库配额、只读 `/api/v1/admin/**` 与 `POST /api/v1/model-proxy/chat` 已就绪，供 C5-A2 直接消费。
> **本交接只覆盖 C5-A1。C5-A 整体（/admin 页面、Electron 改造、OBS/云端海报打包）未完成。**

本地提交（均在 `main`，未 push、未 force）：

| 提交 | 说明 |
| --- | --- |
| `c5c23308647633966591e0e944bc7961ee01f5b7` | feat(server)：C5-A1 统一模型出口、持久化台账与配额、平台管理员只读管理 API 与纯模型代理 |
| `0781513d638edda2e0531b8d6984971f1ae82570` | docs(handoff)：新增 C5-A1 交接并更新交接索引 |
| `d68ad0e` | fix(server)：纯模型代理保留多轮工具往返字段（`tool_calls` / `tool_call_id` / `name`）并收紧消息结构校验 |
| `ae80321` | fix(server)：管理端分组别名加反引号（MySQL 保留字 `key`）并在查询失败时写 `error` 审计 |

## 1. 起始基线与工作区

- 仓库：`Pocket-Store-Manager`，分支 `main`，起始 HEAD `43cd0a89a776bc797094c1789e88db1b2e36cc12`（只读核对通过）。
- 工作区原有两个**用户保留**的未跟踪脚本，全程未读、未改、未提交：`scripts/dev-desktop.cjs`、`scripts/huawei-probe.py`。
- 本阶段未读取、未输出 `.env` / `.env.local` / `.credentials.yaml` 或任何真实 Key / AppSecret / 访问码 / Session / 数据库密码。

## 2. 实际架构

```
HTTP 请求 → Guard（SessionAuthGuard / PlatformAdminGuard）
          → ModelRequestContextInterceptor（把 requestId/userId/sessionId/route 放进 ALS）
          → 业务 Provider（保留全部解析与业务逻辑）
          → fetchImpl = ModelGateway.createFetch(...)   ← 唯一模型出口
                ├─ 配额原子预检/预留（超限 → 不发上游）
                ├─ 真实上游 HTTP（rawFetch，可注入）
                ├─ 读 body 取真实 usage / 图片数量（不保存正文）
                ├─ 写 model_call_logs（成功/失败都写）
                └─ 上游返回 usage 时累计 model_usage_counters 的 token
```

新增目录：

- `server/src/model-gateway/`：`model-gateway.service.ts`（出口）、`model-call-log.repository.ts`（台账）、`model-quota.service.ts`（配额）、`model-request-context.ts`（ALS + 拦截器）、`model-gateway.types.ts`、`model-gateway.tokens.ts`、`model-gateway.module.ts`（`@Global`）。
- `server/src/admin/`：`admin.controller.ts`、`admin.service.ts`、`admin-query.ts`（参数白名单）、`admin-audit.service.ts`、`admin.module.ts`。
- `server/src/model-proxy/`：`model-proxy.controller.ts`、`model-proxy.service.ts`、`model-proxy.module.ts`。
- `server/src/common/auth/platform-admin.guard.ts`。

关键实现约束（改动时不要破坏）：

1. **Provider 零改造**：Provider 仍然只调用 `fetchImpl(url, init)`；用 `withModelGatewayContext(init, ctx)` 在 `init` 上挂一个 Symbol 键附加 `operation/provider/model/imageCount`，Gateway 在**真正发请求前**用 `stripModelGatewayContext` 剥离，上游与测试 stub 都看不到它。
2. **不重复计数**：`AsyncLocalStorage`（`insideGateway`）判断嵌套调用；已在 Gateway 内时直接透传 `rawFetch`，不记账、不扣配额。
3. **一次真实上游请求一条台账**：多轮工具循环每次 `model.complete()` 各记一条；失败（网络/超时/上游非 2xx/正文非 JSON）也落台账。
4. **配额在发上游之前**：`quota.reserve` 失败即抛错，不产生上游请求，也不写台账（台账只描述真实发生的上游请求）。
5. **Token 只取真实 `usage`**：上游没返回就写 `NULL`，不估算、不冒充。
6. **不记录敏感内容**：表结构里根本没有 prompt / 图片字节 / Authorization / 上游正文 / openId 列；日志只写脱敏元数据与稳定错误码。
7. **响应兼容**：Gateway 读完 body 后用 `new Response(bodyText, { status, headers })` 重建，Provider 的解析、超时、取消、多模态、`tool_calls`、`finish_reason`、`max_tokens`/`reasoning_effort`、业务错误码语义全部原样保留。
8. **测试可注入但不绕过 Gateway**：`MODEL_GATEWAY_RAW_FETCH` 注入的是**最底层 raw fetch**；新增测试一律走真实 `ModelGateway`。`PosterGenerationService` / `ModelProviderService` 用 `@Optional() @Inject(MODEL_GATEWAY_FETCH)`，未注入时回落全局 `fetch`（保持既有测试 `new XxxService()` + `vi.stubGlobal('fetch')` 继续可用）。

## 3. 模型调用迁移矩阵

| # | 调用路径 | 原入口 | 新入口 | 是否写台账 |
| --- | --- | --- | --- | --- |
| 1 | Agent 抽取（文本/视觉） | `DeepseekAgentProvider.callCompletion` → `/chat/completions`（scheduler 槽位内，视觉可重试） | `AGENT_FETCH` = `gateway.createFetch({provider:'deepseek', operation:'agent-chat'})`；调用点用 `withModelGatewayContext` 覆写 `operation` 为 `agent-extract` / `agent-extract-vision` | 是（每次上游请求一条） |
| 2 | AgentModule 的 `DeepseekChatModel`（store-setup / app-assistant / frontend-reconstruct / code-turn） | `AGENT_FETCH` 直连上游 | 同上 Gateway 出口，`operation='agent-chat'`（chat-model 只附加 `provider/model/imageCount`，不覆盖 operation） | 是 |
| 3 | WorkspaceAgentModule 的 `DeepseekChatModel`（多轮工具循环） | `createScheduledFetch(...)` + `ensureUpstreamFetchGuard` 兜底 | `createScheduledFetch(gateway.createFetch({provider:'deepseek', operation:'workspace-agent'}), scheduler, 'workspace-agent')` | 是（每轮一次上游请求记一条） |
| 4 | `DeepseekPresentationProvider` 模板修改 / 候选推荐 | `requestJson` → `/chat/completions` | Gateway 出口，`operation='template-revise'` / `'template-candidates'` | 是 |
| 5 | frontend-reconstruct / code-turn / AI 直接改代码 | 经 #2 的 `DeepseekChatModel` | 同 #2 | 是 |
| 6 | 正式海报生图 | `PosterGenerationService.generate` → `/images/generations` | `MODEL_GATEWAY_FETCH`（`generation.module.ts` 提供），`operation='poster-image'`，`imageCount` 取上游 `data.length` | 是 |
| 7 | 旧版 icons / images / style 路由 | `generation/model-provider.service.ts` 三处全局 fetch（`/images/edits`、`/images/generations`、`/chat/completions`） | `callModel(...)` → `MODEL_GATEWAY_FETCH`，`operation='legacy-icon-edit' / 'legacy-icon-image' / 'legacy-image' / 'legacy-style-vision'`；`GENERATION_LEGACY_ROUTES_ENABLED=false` 时仍返回 410 | 是（路由开启时） |
| 8 | 纯模型代理（C5-A2 用） | 新增 | `ModelProxyService.chat` → `gateway.request(...)`，`operation='model-proxy-chat'`，`route='/api/v1/model-proxy/chat'` | 是 |
| — | 微信 `code2Session`、普通业务 API、已生成图片下载（`fetch(record.url)`）、ZIP 下载、健康检查 | 保持原样 | **不纳入 Gateway**（非模型调用） | 否 |

## 4. 数据表与迁移

迁移目录：`server/prisma/migrations/20261213000000_c5a1_model_gateway_admin/migration.sql`
清单：`server/prisma/expected-migrations.json` 已更新为 6 条，`node scripts/migration-manifest.cjs --check` 通过。

兼容性口径：

- 只新增 3 张表 + 1 个带默认值的列；**不删除、不改写任何既有列**，历史 users / sessions / stores / orders / cloud_* 数据完全保留。
- `users.is_platform_admin TINYINT(1) NOT NULL DEFAULT 0`：迁移后**没有任何用户自动成为平台管理员**。
- MySQL 5.7 / 8.0 兼容：建表用 `CREATE TABLE IF NOT EXISTS`，`users` 新列用普通 `ALTER TABLE ... ADD COLUMN ... DEFAULT 0`（5.7 不支持 `ADD COLUMN IF NOT EXISTS`）；重复执行由 `scripts/migrate.cjs` 的 `_prisma_migrations` 记录跳过。

| 表 | 主键 | 关键列 | 索引 |
| --- | --- | --- | --- |
| `model_call_logs` | `id` CHAR(26) | `request_id` / `user_id` / `session_id` / `operation` / `route` / `provider` / `model` / `status` / `latency_ms` / `prompt_tokens` / `completion_tokens` / `total_tokens` / `image_count` / `upstream_status` / `error_code` / `created_at` | `created_at`；`(user_id, created_at)`；`(provider, model, created_at)`；`(status, created_at)`；`(operation, created_at)` |
| `model_usage_counters` | `(subject_key, period_key)` | `request_count` / `image_count` / `prompt_tokens` / `completion_tokens` / `total_tokens` / `created_at` / `updated_at` | `period_key` |
| `admin_audit_logs` | `id` CHAR(26) | `actor_user_id` / `request_id` / `action` / `target_type` / `target_id` / `outcome` / `route` / `created_at` | `created_at`；`(action, created_at)`；`(actor_user_id, created_at)` |

`server/prisma/schema.prisma` 已同步新增 `User.isPlatformAdmin` 与 `ModelCallLog` / `ModelUsageCounter` / `AdminAuditLog` 三个模型。

## 5. 管理 API 合同（只读）

前缀 `/api/v1/admin`，全部 `@UseGuards(PlatformAdminGuard)`，只有 GET。成功后写一条 `outcome=allowed` 的审计（`admin.<x>.read`）。

| 接口 | 返回 | 允许的查询参数 |
| --- | --- | --- |
| `GET /overview` | `users` / `cloudProjects` / `jobs{total,byState}` / `artifacts{total,totalBytes}` / `stores` / `products` / `modelCalls{total,success,failed,promptTokens,completionTokens,totalTokens,imageCount}` | 无（除分页键外一律 400） |
| `GET /model-calls` | `{items[], page, pageSize, total}`，行字段同台账表（无 prompt/图片/Key/上游正文） | `page`、`pageSize`、`from`、`to`、`provider`、`model`、`operation`、`status`（`success`/`failed`） |
| `GET /providers` | `{providers[], quota}`；每项 `provider/purpose/configured/baseUrl(仅 origin)/models/timeoutMs/notes`；密钥只出现 `configured: true/false` | 无 |
| `GET /quotas` | `{periodKey, limits, usage{items,page,pageSize,total}}`；只暴露 `subjectKey`，不暴露 openId / session | `page`、`pageSize` |
| `GET /audit-logs` | `{items[], page, pageSize, total}` | `page`、`pageSize`、`action` |
| `GET /jobs` | `{total, byState, recent24h}`（跨用户统计，仅平台管理员） | 无 |
| `GET /artifacts` | `{total, totalBytes, byState}`（跨用户统计，仅平台管理员） | 无 |

分页与参数约束（`admin-query.ts`）：`page ∈ [1,1000]`、`pageSize ∈ [1,100]`，默认 1 / 20；**未知键一律 400 `ADMIN_QUERY_INVALID`**；筛选值走 `token` / `enum` / `datetime` 白名单；**不接受任何客户端指定的 SQL、Prisma where 或排序字段**（排序固定 `created_at DESC, id DESC`）。

鉴权结果（已在真实 Nest 路由上测试）：

| 场景 | 结果 |
| --- | --- |
| 无 Session | 401 `AUTH_REQUIRED` + `admin.access.denied` 审计 |
| 普通用户 | 403 `PLATFORM_ADMIN_REQUIRED` + denied 审计 |
| 门店 Owner（`is_platform_admin=0`） | 403 `PLATFORM_ADMIN_REQUIRED`（门店身份不产生平台管理员权限） |
| 无法核实管理员身份（DB 异常） | 503 `PLATFORM_ADMIN_VERIFY_UNAVAILABLE`（失败关闭，绝不放行） |
| 平台管理员 | 200 + `admin.<x>.read` allowed 审计 |

普通用户/店主仍只能走原有归属校验接口；`/api/v1/admin/**` 不改变任何 merchant 权限语义。

## 6. 管理员授权方式（无任何 grant-admin HTTP API）

```
# 在服务端或运维跳板机执行（需要 DATABASE_URL）
node scripts/grant-platform-admin.cjs --list
node scripts/grant-platform-admin.cjs --user-id <userId> --grant  --confirm
node scripts/grant-platform-admin.cjs --user-id <userId> --revoke --confirm
```

幂等、必须显式 `--confirm`、只打印 `userId / displayName / 标记`，不打印任何密钥、访问码或 session token。本仓库**不存在**任何在线授予管理员的接口。

## 7. 配额语义

- 计数落在 `model_usage_counters`（真实 MySQL），**不是进程内 Map、不是单机文件**：共享同一数据库的多个实例看到同一份用量，重启不丢。
- 主体键：`user:<userId>`；无法归属用户时落到单一 `anonymous` 桶。**主体是 userId 而不是 sessionId，新建会话不会清零。**
- 周期：UTC 自然日（`period_key = YYYY-MM-DD`）。
- 口径分离：`request_count`（请求次数）、`image_count`（图片次数）、`prompt_tokens/completion_tokens/total_tokens`（Token）。
- 请求次数/图片次数：**发上游之前**用 `UPDATE ... WHERE 计数 + 增量 <= 上限` 做原子预检/预留，行锁串行化，两个实例同时抢同一行也不会越界；`affectedRows = 0` → 抛 `MODEL_QUOTA_EXCEEDED`（超限请求**不发送上游**）。
- Token：只在上游真实返回 `usage` 后累计；上游未返回时列保持 `NULL`（未知），不估算。
- 未启用或未配置上限时：**只记账、不拦截**，`/api/v1/admin/providers` 与 `/api/v1/admin/quotas` 会如实返回 `enforced: false`，不会把「未启用」说成「限额生效」。
- 限额生效但存储不可用：失败关闭，抛 `MODEL_QUOTA_UNAVAILABLE`。

## 8. 新环境变量（已写入 `deploy/env/cloud.env.example`）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `MODEL_PROXY_MAX_BODY_BYTES` | `2097152`（2 MiB） | 纯模型代理请求体上限，允许 64 KiB–8 MiB；越界值回落默认值 |
| `MODEL_QUOTA_ENABLED` | 未启用 | **只有显式 `true` 才拦截**；否则只记账 |
| `MODEL_QUOTA_REQUESTS_PER_DAY` | 无 | 每日请求次数上限（未配置 = 不限） |
| `MODEL_QUOTA_IMAGES_PER_DAY` | 无 | 每日图片次数上限 |
| `MODEL_QUOTA_TOKENS_PER_DAY` | 无 | 每日 Token 上限（累计后比较） |

安全说明：这些都是**非敏感**配置；模型 Key / baseUrl / 模型名仍由服务端既有变量（`DEEPSEEK_API_KEY`、`DEEPSEEK_API_BASE_URL`、`DEEPSEEK_MODEL`、`DEEPSEEK_VISION_MODEL`、`IMAGE_API_*`）控制，客户端永远拿不到。平台管理员身份不在环境变量里配置，只能用离线脚本授权。

## 9. 纯模型代理接口（C5-A2 直接消费）

`POST /api/v1/model-proxy/chat`，`@UseGuards(SessionAuthGuard)`（**不是**管理员接口），body-parser 上限 = `MODEL_PROXY_MAX_BODY_BYTES`。

请求体（**白名单字段**，多一个字段即 400）：

```jsonc
{
  "messages": [
    { "role": "system|user|assistant|tool", "content": "文本" | [ { "type": "text", "text": "…" }, { "type": "image_url", "image_url": { "url": "data:image/png;base64,…" } } ] }
  ],
  "tools": [ { "type": "function", "function": { "name": "read_file", "parameters": { } } } ],   // 可选
  "tool_choice": "auto|none|required|{ \"type\":\"function\", \"function\":{\"name\":\"…\"} }", // 可选
  "response_format": { "type": "json_object|text" },   // 可选
  "max_tokens": 1..32000,                              // 可选
  "temperature": 0..2                                  // 可选
}
```

**消息级字段白名单**（`role` / `content` / `name` / `tool_calls` / `tool_call_id`）：白名单外字段一律 400 `MODEL_PROXY_INVALID_REQUEST`，**不静默丢弃**。

多轮工具往返必须能原样带回（C5-A2 工具循环依赖它）：

```jsonc
{
  "messages": [
    { "role": "user", "content": "读文件" },
    { "role": "assistant", "content": null,
      "tool_calls": [ { "id": "call_1", "type": "function", "function": { "name": "read_file", "arguments": "{\"path\":\"a\"}" } } ] },
    { "role": "tool", "tool_call_id": "call_1", "name": "read_file", "content": "file-content" }
  ]
}
```

消息结构校验（全部 400 `MODEL_PROXY_INVALID_REQUEST`）：

- `role === 'tool'` 必须带 `tool_call_id`；非 `tool` 角色带 `tool_call_id` 拒绝。
- 只有 `assistant` 可以带 `tool_calls`；`tool_calls` 1–32 个，`id` 匹配 `^[A-Za-z0-9_.-]{1,128}$`，`type` 只能 `function`，`function.name` 匹配 `^[A-Za-z0-9_.-]{1,64}$`，`function.arguments` 必须是字符串且 ≤ 20000 字符。
- `content: null` 只允许「assistant 且带 `tool_calls`」；其它情况 `content` 必须是字符串或非空片段数组。
- `name`（可选）匹配 `^[A-Za-z0-9_.-]{1,64}$`。

**客户端禁止传入**（出现即 400 `MODEL_PROXY_FIELD_FORBIDDEN`）：`baseUrl` / `base_url` / `apiKey` / `api_key` / `key` / `authorization` / `Authorization` / `provider` / `model` / `endpoint` / `url` / `headers`。Provider、baseUrl、模型名、Key 全部由服务端控制。

限制：messages 1–64 条；图片片段 ≤ 4 且必须是 PNG/JPEG/WebP 内联 data URL（≤ 800000 字符）；单条文本 ≤ 20000 字符、总文本 ≤ 64000 字符；tools 1–32 个且 `function.name` 匹配 `^[A-Za-z0-9_.-]{1,64}$`；请求体 ≤ `MODEL_PROXY_MAX_BODY_BYTES`（超限 413）。

成功响应（`contractVersion: "model-proxy.v1"`）：

```jsonc
{
  "contractVersion": "model-proxy.v1",
  "requestId": "req_…",
  "provider": "deepseek",
  "model": "deepseek-chat",
  "message": { "role": "assistant", "content": "…或 null", "toolCalls": [ { "id": "call_1", "name": "read_file", "argumentsText": "{…}" } ] },
  "finishReason": "stop|tool_calls|length|…",
  "usage": { "promptTokens": 0, "completionTokens": 0, "totalTokens": 0 },  // 上游未返回时为 null
  "truncated": false
}
```

错误只返回脱敏稳定错误码（不回传上游响应正文）：

`MODEL_PROXY_INVALID_REQUEST`(400) / `MODEL_PROXY_FIELD_FORBIDDEN`(400) / `MODEL_PROXY_PAYLOAD_TOO_LARGE`(413) / `MODEL_PROXY_NOT_CONFIGURED`(503) / `MODEL_PROXY_QUOTA_EXCEEDED`(429) / `MODEL_PROXY_QUOTA_UNAVAILABLE`(503) / `MODEL_PROXY_UPSTREAM_AUTH_FAILED`(502) / `MODEL_PROXY_UPSTREAM_RATE_LIMITED`(503) / `MODEL_PROXY_UPSTREAM_ERROR`(502) / `MODEL_PROXY_UPSTREAM_REJECTED`(502) / `MODEL_PROXY_UPSTREAM_UNAVAILABLE`(502) / `MODEL_PROXY_UPSTREAM_TIMEOUT`(504) / `MODEL_PROXY_RESPONSE_INVALID`(502)。

边界（**C5-A2 必须遵守**）：

- 只代理**一次** ChatCompletion；不执行本地文件工具、不运行 Composer、不复用 `WORKSPACE_RPC_UNAVAILABLE` 的云端工具执行入口。
- 云代理失败就是失败：**服务端不存在「回退到本机 Key」的概念**，也不会自动降级到 direct 通道（每次只发一次上游请求，测试已断言）。
- 该接口走同一 ModelGateway、同一配额、同一 `model_call_logs`。

## 10. 实际测试证据

新增 focused 测试（全部通过）：

| 命令 | 退出码 | 结果 |
| --- | --- | --- |
| `npx vitest run test/c5a1-model-gateway.test.ts` | 0 | 17 passed |
| `npx vitest run test/c5a1-model-quota.test.ts` | 0 | 11 passed |
| `npx vitest run test/c5a1-admin-and-proxy.test.ts` | 0 | 21 passed |

回归：

| 命令 | 退出码 | 结果 |
| --- | --- | --- |
| `npx tsc --noEmit -p tsconfig.json`（server） | 0 | 无类型错误 |
| `npm test`（server，`vitest run`） | 1 | Test Files 12 failed / 48 passed (60)；Tests **838 passed / 140 skipped / 0 failed**。12 个失败文件与基线完全一致，全部是 DB 依赖用例（b1-*、c1-cloud-export.*、c2p-demo.slice），它们连的是默认测试库 `127.0.0.1:3306`，本机该端口无库。基线为 12 failed / 789 passed / 140 skipped → 新增 49 条测试全部通过，无新增失败 |
| `npm run build`（server，`nest build`） | 0 | 构建通过 |
| `npm test`（根，`node --test test/*.test.cjs`） | 1 | 1828 tests：1817 pass / 4 fail / 7 cancelled。4 个失败全部读取**本阶段未修改**的文件（`src/App.jsx`、`src/components/**`、`miniprogram/` 镜像清单、templates base），属基线既有失败；7 个 cancelled 为超时/事件循环类用例 |
| `npm run build`（根，`vite build`） | 1 | **环境阻塞**：esbuild 0.25.12 大输入临时文件删除被拒绝（`remove …: Access is denied`）。与本仓库代码无关，可用一行命令独立复现（见下） |
| `npm run build:wechat` | — | **NOT_AVAILABLE**：根 `package.json` 不存在该脚本（全仓库 grep 0 命中） |
| `npm run check:packaging`（根） | 0 | 383 个必需文件、18 条 files 规则通过（仅提示 `dist/index.html` 未构建） |
| `node scripts/frontend-capabilities.cjs --check` | 0 | 能力快照与生成结果一致（新增 8 条路由后已用生成器重新生成） |
| `npm run migrations:check`（server） | 0 | 迁移清单检查通过（6 条） |
| `node deploy/scripts/preflight.cjs`（用 `cloud.env.example` 取值 + 占位访问码/SHA） | 0 | 环境变量检查通过（仅 `CLOUD_DEMO_DIST_DIR` 不存在告警）→ C5-A1 新增变量不破坏 preflight |

> 2026-12-13 验收收口补充（本表之后的新证据）：server 全量已在**真实 MySQL** 上全绿、根测试已与起始基线 `43cd0a8` 逐项对照、根构建已在干净 Linux 环境通过 —— 详见第 14 节。

esbuild 环境问题复现（与仓库代码无关）：

```
node -e "const esbuild=require('esbuild');const big='const a=1;'.repeat(400000);esbuild.transform(big,{loader:'js',target:'es2019'}).then(r=>console.log('OK',r.code.length)).catch(e=>console.log('FAIL',e.message))"
# FAIL remove C:\Users\…\Temp\esbuild-xxxx: Access is denied.
```

### 10.1 真实 MySQL 验证（本机 MySQL 8.0.46 容器，端口 3307）

> 说明：以下全部针对**真实 MySQL 8.0.46**（Docker 容器 `mysql:8.0`，仅本机 127.0.0.1:3307），不是内存替身。验证库为一次性库（`c5a1_empty` / `c5a1_upgrade2` / `c5a1_quota`），验证后容器已删除；未触碰任何既有容器或用户数据库。

迁移（`DATABASE_URL` 指向一次性库）：

| 检查 | 命令 | 退出码 | 结果 |
| --- | --- | --- | --- |
| 空库初始化 | `node scripts/migrate.cjs` | 0 | 6 条迁移全部执行（含 `20261213000000_c5a1_model_gateway_admin`，4 statements） |
| 重复执行 | `node scripts/migrate.cjs` | 0 | 本次执行 0 条，当前 6/6（幂等，不破坏数据） |
| 迁移状态 | `node scripts/migrate.cjs --check` | 0 | `ok`（期望 6，已应用 6） |
| 空库结构核对 | `node scripts/verify-empty-migrations.cjs` | 0 | 通过 |
| 从基线已有数据升级 | 先只应用前 5 条迁移并登记 + 写入 2 个用户 / 2 个会话，再执行 `node scripts/migrate.cjs` | 0 | **只执行新增的第 6 条**；升级后 `users=2 / sessions=2` 一条不丢；`model_call_logs` / `model_usage_counters` / `admin_audit_logs` 三表建成；`users.is_platform_admin` = `tinyint(1) NOT NULL DEFAULT 0`，两名既有用户均为 0（没有任何人自动变管理员） |
| 升级后重复执行 + `--check` | 同上 | 0 / 0 | 0 条执行、`ok` |

双实例共享同一数据库（**两个独立 `node dist/main.js` 进程**，端口 3310 / 3311，同一 `DATABASE_URL`；上游模型由本机伪服务代替，Gateway / 配额 / 台账 / 鉴权均为真实代码）：

| 检查 | 结果 |
| --- | --- |
| 跨实例累计 | 实例 A 2 次 + 实例 B 1 次 → 全部 200；`model_usage_counters`：`subject_key=user:<userId>`、`period_key=2026-12-13`、`request_count=3`、`total_tokens=54`（3×18，来自上游真实 usage） |
| 超限不发上游 | 第 4 次（换实例 B）→ 429 `MODEL_PROXY_QUOTA_EXCEEDED`；本机伪上游计数仍为 3 |
| 台账 | `model_call_logs` 3 条 `success`（`operation=model-proxy-chat`、`provider=deepseek`、`model=deepseek-chat`、`upstream_status=200`、真实 token 11/7/18）；超限请求**不写**台账 |
| 重启持久化 | 重启实例 B 后再发 → 仍 429 `MODEL_PROXY_QUOTA_EXCEEDED`（用量与台账在库里，不随进程丢失） |
| 新建会话不清零 | 同一用户新建 session 行后再发 → 仍 429（主体是 `userId` 不是 `sessionId`） |
| 主体隔离 | 另一用户 → 200，`model_call_logs` 增至 4 条 |
| 管理员鉴权（真实库） | 无 Session → 401 `AUTH_REQUIRED`；非管理员用户 → 403 `PLATFORM_ADMIN_REQUIRED`；离线脚本授权后 → 7 个只读接口全部 200 |
| 管理员参数负向 | `page=0` → 400 `ADMIN_QUERY_INVALID`；未知键 `orderBy` → 400 `ADMIN_QUERY_INVALID` |
| 审计 | `admin_audit_logs` 落库：2 条 `admin.access.denied`（含无 Session 的 `actor_user_id=NULL`）+ 各接口 `admin.<x>.read` allowed |

> 这轮真实库验证还**抓到并修掉一个真实缺陷**：`overview` / `jobs` / `artifacts` 的分组别名原来写成 `AS key`，而 `key` 是 MySQL 保留字，真实库直接 1064 语法错误（单测用的假库发现不了）。已改为反引号别名，并补了「分组 SQL 必须是反引号别名」的回归用例；管理读路径同时改为失败也写 `outcome=error` 审计。

## 11. NOT_RUN / BLOCKED

| 项 | 状态 | 原因 / 复现命令 |
| --- | --- | --- |
| 真实最小文本调用 / 真实生图调用 | **NOT_RUN** | 本机未提供可用模型配置；10.1 的双实例验证用的是**本机伪上游服务**（只证明 Gateway/配额/台账/鉴权真实），**不是真实模型调用**，未用 Mock 冒充真实模型 |
| server 全量里 12 个 DB 依赖失败文件 | **BASELINE**（非本阶段引入）→ **2026-12-13 已解除** | 它们连默认测试库 `127.0.0.1:3306`；2026-12-13 收口时用一次性真实 MySQL 容器 + 仓库支持的环境变量复跑 server 全量，60/60 文件、978 测试全通过（见 14.2） |
| 根 `npm run build`（vite） | **BLOCKED（环境）→ Windows 仍阻塞，Linux 已通过** | esbuild 0.25.12 大输入临时文件删除被拒（`remove …: Access is denied`），已用与仓库无关的一行命令独立复现；2026-12-13 在干净 Linux 容器 `npm ci` + `npm run build` 退出码 0（见 14.3） |
| `npm run build:wechat` | **NOT_AVAILABLE** | 根 `package.json` 无该脚本 |
| 部署 preflight 之外的 release / healthcheck / verify-artifacts | **NOT_RUN** | 需要真实部署环境与运行中的服务；本阶段不部署 |
| 当前 SHA 的公网部署 | **NOT_RUN** | 本阶段禁止部署 |
| 真实 Electron 云模式（消费 model-proxy） | **NOT_RUN** | C5-A2 工作 |
| 微信运行时 / C4 验收 | **NOT_RUN** | 不在本阶段范围 |

已从 BLOCKED 转为**真实证据**（详见 10.1）：空库初始化、从基线已有数据升级、重复执行迁移不破坏数据、两个独立应用实例共享同一数据库（配额跨实例 / 重启持久化 / 新建会话不清零 / 超限不发上游）、管理员鉴权与审计落库。

## 12. 部署端需要执行的新步骤（本阶段未执行）

1. 按 `deploy/env/cloud.env.example` 补齐 `MODEL_PROXY_MAX_BODY_BYTES` 与 `MODEL_QUOTA_*`（`MODEL_QUOTA_ENABLED` 只有显式 `true` 才拦截）。
2. 执行迁移（`npm run db:migrate:up` 或既有部署迁移流程），确认 6 条迁移全部 applied。
3. 用离线脚本授权平台管理员：`node scripts/grant-platform-admin.cjs --user-id <userId> --grant --confirm`（迁移后默认没有任何管理员）。
4. 其余 release / healthcheck / verify-artifacts 流程不变。

## 13. C5-A2 应从这份交接继续的工作

- 消费 `POST /api/v1/model-proxy/chat`（合同见第 9 节）：只做一次 ChatCompletion 代理；不得假设存在本机 Key 回退或 direct 自动降级。
- 实现 `/admin` 页面时直接消费第 5 节的只读接口；鉴权失败按 401 / 403 / 503 区分处理。
- 需要新增管理写操作时，先复用 `AdminAuditService.record(...)` 写审计；本阶段**没有**实现 Provider 密钥替换、用户状态修改、任务状态修改，也不要伪造这些审计。
- 配额展示以 `/api/v1/admin/quotas` 的 `limits.enforced` 为准，未启用时不要显示成「限额已生效」。

## 14. 验收收口附录（2026-12-13，窄范围，不进入 C5-A2）

本附录只回答三个证据问题：根测试 4 fail / 7 cancelled 是否属于基线、server 全量能否在真实数据库运行、根构建是否存在可用环境。**本轮未发现 C5-A1 回归，因此没有修改任何实现代码**，只新增本附录。

### 14.1 根测试：当前 19e41e4 与起始基线 43cd0a8 逐项对照

方法（不是「读未修改文件」推断，而是真跑基线）：

- 在 agent 自己的工作区用 `git worktree add --detach <tmp>/baseline-wt 43cd0a89a776bc797094c1789e88db1b2e36cc12` 建临时 worktree（HEAD 精确为该 SHA，`git status` 干净、无 `.env`、不含两个用户保留脚本）；`node_modules` 用 Junction 只读复用主仓库，未重装依赖、未改主仓库工作区。
- 同一 Node v22.23.2 / npm 10.9.8、同一环境变量口径下，两边都跑根 `npm test`（`node --test test/*.test.cjs`）。

计数：

| 运行 | tests | pass | fail | cancelled | skipped | 退出码 |
| --- | --- | --- | --- | --- | --- | --- |
| 当前 19e41e4（主仓库） | 1828 | 1817 | 4 | 7 | 0 | 1 |
| 基线 43cd0a8（第 1 次，worktree 缺 `.tmp/`） | 1828 | 1814 | 5 | 7 | 2 | 1 |
| 基线 43cd0a8（第 2 次，补建空 `.tmp/` 后） | 1828 | 1815 | 4 | 7 | 2 | 1 |

逐项对照（文件:行、测试名、failureType、错误文本两边完全一致）：

| # | 文件:行 | 测试 | 当前 | 基线 | 脱敏错误 |
| --- | --- | --- | --- | --- | --- |
| 234 | `test/agent-workspace.c4-slice.test.cjs:103` | C4 人工切片：B1 attempt → B2 版本 → C3 overlay 导出 | fail | fail | compose 失败 `SOURCE_BUNDLE_FILE_HASH_MISMATCH` `pages/menu/index.wxml`（expected `sha256:1547a4fe…` / actual `sha256:4545944b…`，两边哈希逐字相同） |
| 1032 | `test/frontend-code-edit.ui.test.cjs:450` | T23-1 App.jsx 注入真实身份 | fail | fail | `必须从 domain 引入 FRONTEND_CODE_EDIT_ROUNDS` |
| 1038 | `test/frontend-code-edit.ui.test.cjs:690` | T27-1 DSL 三按钮单开关下线 | fail | fail | `dslEnabled 分支必须闭合在动作行的 </div> 之后` |
| 1799 | `test/w5d-table-source.test.cjs:137` | miniprogram/ 是受控镜像 | fail | fail | 镜像内容与清单摘要不一致（镜像已陈旧），需重跑 `node scripts/sync-miniprogram-mirror.cjs` |
| 908 | `test/export-service.test.cjs:176` | Composer 校验：IPC 抛异常或超时 | cancelled | cancelled | `cancelledByParent` / `Promise resolution is still pending but the event loop has already resolved` |
| 909 | `test/export-service.test.cjs:196` | 目标预检：IPC 无回执超时 | cancelled | cancelled | 同上 |
| 910 | `test/export-service.test.cjs:213` | 打开目录失败可重试文案 | cancelled | cancelled | 同上 |
| 1813 | `test/workspace-agent-service.test.cjs:104` | facade 超时 / AbortSignal | cancelled | cancelled | 同上 |
| 1814 | `test/workspace-agent-service.test.cjs:121` | facade onProgress / cancelRun | cancelled | cancelled | 同上 |
| 1815 | `test/workspace-agent-service.test.cjs:145` | 默认单例解析 | cancelled | cancelled | 同上 |
| 1816 | `test/workspace-agent-service.test.cjs:157` | 静态边界 | cancelled | cancelled | 同上 |

结论：**ROOT_BASELINE_FAILURE**。基线在同一环境下逐项出现完全相同的 4 fail + 7 cancelled（连 #234 的 expected/actual sha256 都一致），当前既无新增失败也无失败内容变化 → 不是 C5-A1 回归；按要求不修历史失败，**不得宣称根全量测试通过**。

两处「只在基线 worktree 出现」的差异已查清，均为**临时 worktree 环境**造成，不是代码差异：

- 第 1 次基线多出的 #148（`test/agent-source-facts.test.cjs:113`）报 `ENOENT: mkdtemp '…\.tmp\c1-facts-test-XXXXXX'`：`.tmp/` 被 `.gitignore` 忽略、不进 worktree，而主仓库存在该目录。在 worktree 补建空 `.tmp/` 后重跑，#148 变为 `ok`，fail 回到 4。
- 基线 2 个 skipped（#1671 / #1672）的原因写在用例里：`t.skip('工作区级 start-all.ps1 不存在（干净克隆环境）')` —— 该脚本在用户工作区（仓库父目录）存在且不在版本库内，临时 worktree 的父目录没有它。当前 SHA 在真实工作区跑时这两条是**执行并通过**的（0 skipped）。

### 14.2 server 全量测试（真实 MySQL）

- 临时库：本轮自建一次性容器 `c5a1-srvtest-mysql`（`mysql:8.0` / MySQL 8.0.46，端口 3308，`MYSQL_ALLOW_EMPTY_PASSWORD=1`）。连接串无密码段，**命令行与本文档都不含任何数据库密码**；未停止 Docker Desktop、未删除或重启 `artex-postgres`、未触碰任何既有容器或用户数据库，验证后容器已删除。
- 实际命令（`server/` 目录）：`npm test`（即 `vitest run`），在同一条 shell 里设置仓库支持的环境变量：
  - `TEST_DATABASE_URL` —— `server/test/helpers/b1-fixtures.ts` 读取（默认 `mysql://root@127.0.0.1:3306/smart_store_test`）
  - `CLOUD_EXPORT_TEST_DATABASE_URL` —— `server/test/helpers/c1-cloud-export.ts` 读取
  - `DATABASE_URL` —— `C1_SOURCE_DATABASE_URL` 的缺省回退
  - 三者均指向 `mysql://root@127.0.0.1:3308/c5a1_server_test`（库名含 `test` 以通过测试守卫；迁移由 `prepareDatabase()` 自行 `CREATE DATABASE IF NOT EXISTS` + `npx prisma migrate deploy` 完成，6 条全部 applied）
  - 未改任何测试文件硬编码库地址、未删 DB 依赖用例、未把连接失败改成 skip、未用 focused 替代全量。
- 结果：**退出码 0**；`Test Files 60 passed (60)`；`Tests 978 passed (978)`；fail 0 / skipped 0 / cancelled 0；耗时 225.28s（vitest v5.0.5）。
- 本阶段新增用例在真实库下全部通过：`c5a1-model-gateway.test.ts`(17)、`c5a1-model-quota.test.ts`(11)、`c5a1-admin-and-proxy.test.ts`(21)。
- 与上一轮对照：无库时 `Test Files 12 failed | 48 passed (60)`、`Tests 838 passed | 140 skipped | 0 failed`；接入真实临时库后 12 个 DB 依赖文件全部恢复执行，140 条 skipped 全部真实跑过 → **A1_SERVER_PASS**（真实数据库下的 server 全量，不是 focused）。

### 14.3 根 `npm run build`

Linux（干净环境，与 19e41e4 完全相同的代码）：

- 环境：`node:22-slim` 容器，Debian GNU/Linux 12 (bookworm)，内核 `6.6.87.2-microsoft-standard-WSL2`；Node **v22.24.0** / npm **10.9.9**；源码为 `git archive HEAD`（19e41e4）解包，不含任何未跟踪文件与凭据。
- 命令：`npm ci` → 退出码 0；`npm run build`（真实脚本 `vite build`）→ **退出码 0**。
- 产物：`dist/index.html` 951 B、`dist/assets/index-sPNa0MDN.css` 189.80 kB、`dist/assets/index-DuoxbN4y.js` 1,054.06 kB（gzip 331.60 kB），`dist/` 共 1.3 MB；`✓ 1746 modules transformed`、`✓ built in 2.31s`（仅 chunk > 500 kB 提示）。
- 唯一环境适配：本机 GitHub Release 不可达，`electron` postinstall 下载二进制会挂起，因此只设置 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`（及 `ELECTRON_BUILDER_BINARIES_MIRROR`）让同一 lockfile 的二进制走国内镜像；**未改 `package.json`、未改 lockfile、未改构建脚本、未删除或替换 node_modules**，`vite build` 本身不消费 electron 二进制。
- 判定：**BUILD_PASS_LINUX**。

Windows（当前 SHA，保留）：**WINDOWS_ENV_BLOCKED** —— `vite build` 退出码 1，`[vite:esbuild-transpile] remove C:\Users\…\Temp\esbuild-…: Access is denied.`（esbuild 0.25.12）；与仓库代码无关的一行独立复现同样报 `Access is denied`。未改 Windows Defender / 权限 / 系统策略，未删改 node_modules，未改构建脚本绕过 esbuild。

### 14.4 微信小程序构建脚本

- `npm run build:wechat`：**NOT_AVAILABLE**（根 `package.json` 无该脚本，全仓库 grep 0 命中；未新增该脚本迎合旧 Prompt）。
- 按 `package.json` 中真实存在的脚本，在同一 Linux 环境实际运行：

| 脚本 | 退出码 | 结果 |
| --- | --- | --- |
| `npm run mini:check`（`scripts/validate-miniprogram.cjs`） | 1 | 8 页面 / 15 组件目录 / 55 JS / 26 WXSS 静态校验通过，但「镜像身份校验失败：镜像内容与清单摘要不一致（镜像已陈旧）」——与根测试 #1799 同一基线问题 |
| `npm run mirror:check`（`--check` 只读） | 1 | 同一镜像陈旧原因 |
| `npm run mini:dup-check` | 0 | 137 个文件一致、允许差异 0、错误 0（13 条「仅镜像存在」警告），镜像一致性检查通过 |
| `npm run mini:pages` | 1 | 「B2 页面级集成冒烟（真实后端）」等待超时：首页加载门店 —— 需要运行中的真实后端，本轮容器内未起服务，属环境限制 |

### 14.5 仍未运行 / 需在 C5-A2 或最终联合验收完成

| 项 | 状态 |
| --- | --- |
| release / healthcheck / verify-artifacts | NOT_RUN（需真实部署环境与运行中服务） |
| 真实模型调用（最小文本 / 真实生图） | NOT_RUN（10.1 双实例用的是本机伪上游服务，未用 Mock 冒充真实模型） |
| 当前 SHA 的公网部署 | NOT_RUN（本阶段禁止部署） |
| 真实 Electron 云模式（消费 model-proxy） | NOT_RUN（C5-A2） |
| 微信运行时 / C4 验收 | NOT_RUN（不在本阶段范围） |
| 根全量测试「通过」 | 不成立：4 fail + 7 cancelled 为基线既有，按要求保留 |
| `miniprogram/` 镜像陈旧（#1799 / mini:check / mirror:check） | 基线既有，本阶段未修（属镜像同步，不在本阶段范围） |

### 14.6 本轮收尾

- 未发现 C5-A1 回归 → **未修改任何实现代码**，仅新增本附录（文档）。
- 临时资源已清理：一次性 MySQL 容器、基线临时 worktree（含 Junction）、Linux 构建容器（`--rm` 自删）、临时构建源目录。
- 未 push、未 force、未 reset、未 clean、未改写历史；未读取或修改 `scripts/dev-desktop.cjs` 与 `scripts/huawei-probe.py`；工作区仍只有这两个用户保留脚本未跟踪。
