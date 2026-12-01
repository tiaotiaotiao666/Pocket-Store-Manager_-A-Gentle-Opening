# cloud-export.v1 云端导出合同

机器可读事实源：[`contracts/cloud-export.v1.json`](../contracts/cloud-export.v1.json)；
校验器：[`scripts/cloud-export-contract.cjs`](../scripts/cloud-export-contract.cjs)（纯函数，`--check` 校验合同自洽）；
回归：[`test/cloud-export-contract.test.cjs`](../test/cloud-export-contract.test.cjs)。

本阶段**只冻结合同与判定规则**：不实现 Worker、ZIP 上传、Electron 云导出 UI，也不创建任何云资源。
后续实现只能照这份规则写，不允许各写一份同义常量。

## 1. 权威关系（不可协商）

- **本地 `project.json` 仍是唯一编辑权威**，云不参与编辑。
- 云端只接受**不可变导出快照**（`sourceKind = local-project-json | local-composer-plan`）。
- **不自动回写、不实时双写**：任务提交后本地继续改，已提交任务不受影响；
  想让云端重新构建，只能生成新快照（`projectRevision` 递增 → `specDigest` 变化）。
- Worker **只按 `jobId` 回写**，客户端不能自造 `jobId`。

## 2. 请求必需字段

| 字段 | 说明 |
| --- | --- |
| `contractVersion` | 固定 `cloud-export.v1`；其它值 → `EXPORT_VERSION_CONFLICT` |
| `requestId` / `commandId` | 请求追踪 + 幂等键（`commandId` + 规范化 `specDigest`） |
| `projectId` / `projectRevision` | 项目身份与业务版本；`p_[a-z0-9]{8,24}` |
| `sourceKind` | `local-project-json` / `local-composer-plan` |
| `store` | `storeId` + `storeConfigVersion` + `catalogVersion` + `environment` |
| `template` | 模板/Recipe/Registry/CompositionPlan-Lock 的 id 与 sha256 摘要 |
| `media` | `posterAssetId` + 媒体 sha256/mimeType |
| `appid` | `postProcess`（`project.json` / `none`），禁止 `touristappid` 残留 |
| `runtime` | `apiBaseUrl` + `environment` + `mode` |
| `specDigest` | 规范化快照摘要，必须与内容一致 |

`specDigest` 只覆盖 `digests.specDigestCovers` 列出的字段（键排序后 JSON，无空白），
所以字段顺序不影响摘要；任何实质字段变化都会让旧摘要过期 → `EXPORT_SPEC_EXPIRED`。

## 3. 任务状态与错误码

- 状态：`queued / running / succeeded / failed / reconciling / cancelled`。
- `reconciling` = 服务端在核对 Worker 上报与产物摘要，客户端此时**不得**重试同一 `commandId`。
- 稳定错误码：`EXPORT_SPEC_EXPIRED`(409) / `EXPORT_SPEC_CONFLICT`(409) /
  `EXPORT_VERSION_CONFLICT`(409) / `EXPORT_FORBIDDEN`(403) / `EXPORT_INCOMPATIBLE`(422) /
  `EXPORT_STORE_BINDING_MISSING`(422) / `EXPORT_NOT_ALLOWED_SOURCE`(422) /
  `EXPORT_QUOTA_EXCEEDED`(429) / `EXPORT_UPSTREAM_FAILED`(502) / `EXPORT_JOB_NOT_FOUND`(404)。

## 4. 硬性禁止

- 普通用户不能传任意上游 `apiBaseUrlOverride`、服务器路径、命令、源码（wxml/wxss）、
  参考图候选或 Worker 脚本；出现即 `EXPORT_NOT_ALLOWED_SOURCE`。
- 生产导出不得使用共享演示店（`store-demo-001`）或预览店（`store-preview-*`），
  缺少显式门店绑定一律 `EXPORT_STORE_BINDING_MISSING`，**禁止静默回退**。
- `apiBaseUrl` 必须 HTTPS，且不得是回环或内网地址；`store.environment=production`
  时 `runtime.environment` 必须是 `production` 且 `mode` 也必须是 `production`。

## 5. 最小 Prisma 演进设计（本阶段不做迁移）

现状：`server/prisma/schema.prisma` 只有用户/门店/商品/订单/会话等业务模型，
**没有项目/导出任务**概念，云端无法承载导出。目标模型（字段名为建议值）：

```prisma
model Project {
  id            String   @id @default(cuid())
  ownerId       String
  name          String
  createdAt     DateTime @default(now())
  updatedAt     DateTime @updatedAt
  revisions     ProjectRevision[]
  members       ProjectMember[]
  jobs          ExportJob[]
  @@unique([ownerId, name])
  @@index([ownerId, updatedAt])
}

model ProjectRevision {
  id              String   @id @default(cuid())
  projectId       String
  revision        Int                  // 客户端 projectRevision，单调递增
  documentSha256  String               // 规范化 project.json 摘要（内容寻址）
  documentBytes   Int
  createdBy       String
  createdAt       DateTime @default(now())
  specs           ExportSpec[]
  @@unique([projectId, revision])
  @@index([projectId, createdAt])
}

model Asset {                          // 私有对象存储（OBS）里的资产语义
  id          String   @id @default(cuid())
  projectId   String
  kind        String                   // poster | icon | upload
  sha256      String
  bytes       Int
  mimeType    String
  storageKey  String                   // 私有 bucket key，永不下发给普通用户
  createdAt   DateTime @default(now())
  @@unique([projectId, sha256])
  @@index([projectId, kind])
}

model ExportSpec {                     // cloud-export.v1 的规范化快照
  id            String   @id @default(cuid())
  projectId     String
  revisionId    String
  specDigest    String                 // sha256:...
  sourceKind    String
  storeId       String
  storeConfigVersion Int
  catalogVersion     Int
  environment   String                 // preview | production
  payload       Json                   // 规范化快照全文（不可变）
  createdBy     String
  createdAt     DateTime @default(now())
  jobs          ExportJob[]
  @@unique([projectId, specDigest])
}

model ExportJob {
  id            String   @id @default(cuid())
  projectId     String
  specId        String
  commandId     String                 // 幂等键（与 specDigest 联合唯一）
  state         String                 // queued|running|succeeded|failed|reconciling|cancelled
  errorCode     String?
  attempts      Int      @default(0)
  leaseOwner    String?                // Worker 租约，避免双跑
  leaseExpiresAt DateTime?
  createdAt     DateTime @default(now())
  updatedAt     DateTime @updatedAt
  artifact      ExportArtifact?
  @@unique([projectId, commandId, specDigest])
  @@index([state, createdAt])
}

model ExportArtifact {
  id          String   @id @default(cuid())
  jobId       String   @unique
  treeSha256  String
  zipSha256   String
  bytes       Int
  storageKey  String
  expiresAt   DateTime?
  createdAt   DateTime @default(now())
}

model ProjectMember {                  // 归属/协作：导出权限的最小前提
  id        String   @id @default(cuid())
  projectId String
  userId    String
  role      String                     // owner | editor | viewer
  createdAt DateTime @default(now())
  @@unique([projectId, userId])
}
```

设计要点：

- **归属**：`Project.ownerId` + `ProjectMember` 决定 `EXPORT_FORBIDDEN`；
  任务查询按 `projectId ∈ 当前用户可访问项目` 过滤，不做「凭 jobId 就能读」。
- **幂等**：`ExportJob @@unique([projectId, commandId, specDigest])` + `ExportSpec @@unique([projectId, specDigest])`
  一起保证「同 commandId 同摘要复用同一 job/artifact」；同 commandId 不同摘要由校验器判 `EXPORT_SPEC_CONFLICT`。
- **内容寻址**：`ProjectRevision.documentSha256`、`Asset.sha256`、`ExportArtifact.*Sha256`
  让「同一份内容」天然复用，不需要额外去重表。
- **Redis 不是真相**：任务状态、幂等键、产物摘要都落 MySQL；Redis 只做短期租约/通知缓存，
  丢了可以从库里重建（见部署边界文档）。
- **迁移范围**：本阶段不执行 `prisma migrate`。若 C0-B 的保存失败/导出归属修复需要落库，
  只加与它直接相关的最小改动并在交接文档里说明；否则一律留到 C1 的迁移窗口。

## 6. 与桌面现状的差距（如实登记）

- 桌面正式导出（`runDeployExport`）目前**没有**构造这份快照，也**不**走云端；
  它只负责本地 Composer 导出，C0-B 修的是「必须显式绑定 storeId + 业务版本，禁止回退演示店」。
- 云端 Submit/Status/Cancel 三个端点本阶段**未实现**（`NOT_RUN`）：
  合同与校验器已就绪，实现要等 C1（Prisma 迁移 + 鉴权 + Worker 租约）。

## 7. C1 落地后合同的实际形态（追加项，未删改既有键）

C1 已实现 `POST /projects`、`GET /projects`、`GET /projects/:id`、`POST /jobs`、`GET /jobs/:id`、
`POST /jobs/:id/cancel`、`POST /jobs/:id/retry`、`GET /jobs/:id/artifact`（ZIP 下载）。
实现过程中只**追加**合同键，`node scripts/cloud-export-contract.cjs --check` 通过：

- `template.compositionPlan` + `template.embeddedPlan`：Worker 需要不可变 Plan 才能执行；服务端校验
  `compositionPlanDigest === planDigest(compositionPlan)`，然后用 `serverOverrides`
  （`runtime.apiBaseUrl`、`store.storeId`、`storeConfigVersion`、`catalogVersion`）生成 effectivePlan。
  Plan 已被 `specDigest` 间接覆盖，客户端改 Plan 一定换摘要。
- `response.allowedKeys` 增加 `projectId`、`storeId`、`fileCount`、`artifactState`、`storageKind`：
  任务响应里镜像产物只读元数据，客户端不必再猜内部接口。
- `artifact.storageKinds=["local-dev-disk"]`、`artifact.bindingFile`、`artifact.treeSha256ExcludesBinding`：
  ZIP 内附 `cloud-export.binding.json` 记录身份/门店/runtime/Composer 摘要，树摘要故意不含它（避免自指）。
- 新增错误码：`EXPORT_PROJECT_NOT_FOUND`(404)、`EXPORT_PROJECT_EXISTS`(409)、
  `EXPORT_PROJECT_STORE_MISMATCH`(422)、`EXPORT_JOB_STATE_INVALID`(409)、`EXPORT_STALE_ATTEMPT`(409)、
  `EXPORT_COMPLETION_CONFLICT`(409)、`EXPORT_ARTIFACT_NOT_FOUND`(404)、`EXPORT_RATE_LIMITED`(429)、
  `EXPORT_STORAGE_UNAVAILABLE`(503)、`EXPORT_STORAGE_FAILED`(502)、`EXPORT_PROFILE_REQUIRED`(403)、
  `EXPORT_DEV_LOGIN_DISABLED`(403)、`EXPORT_COMPOSE_FAILED`(502)、`EXPORT_ZIP_FAILED`(502)、
  `EXPORT_ARTIFACT_VERIFY_FAILED`(500)。
- **幂等范围实现得比本文第 5 节草案更严**：唯一键是 `(project_id, command_id)`，同 commandId 换规格 →
  409 `EXPORT_SPEC_CONFLICT`，不新建任务。理由见交接文档 12.2。
- **仍未实现**：海报上传端点（`media.posterAssetId="none"` 表示无海报，其它值只能引用已存在且归属同项目的
  `cloud_assets`）；产物过期清理；OBS 适配（C1 只有 `local-dev-disk`，且不得称其为 OBS）。

## 8. C2-P 演示/公开端点（追加项，未删改既有键）

C2-P 只追加以下合同键，服务端实现与合同源一起校验：

| 端点 | 鉴权 | 说明 |
| --- | --- | --- |
| `GET /api/v1/cloud-export/meta` | 无 | 公开元信息：`contractVersion`、真实 `buildSha`、`profile`、`demoLoginEnabled`、`generationMode='synthetic-template'`、`storageKind='local-dev-disk'`、配额上限、固定 `demoSpec`；**不含**任何密钥/连接串/绝对路径 |
| `POST /api/v1/cloud-export/demo/login` | 无（访问码） | 仅 `SERVER_PROFILE=cloud` + `CLOUD_DEMO_LOGIN_ENABLED=true` 时开放；恒定时间比较 `CLOUD_DEMO_ACCESS_CODE`；成功返回真实 `sessions` 行 token，失败 `EXPORT_DEMO_LOGIN_DENIED`(401)，未开启 `EXPORT_DEMO_LOGIN_DISABLED`(403) |
| `GET /api/v1/cloud-export/jobs/:jobId/verify` | Bearer（owner） | 服务端重新读盘、重算 ZIP SHA-256 与树摘要、重新扫描 ZIP 安全边界，**不信任数据库里的摘要**；返回 `ok` 与逐项 `checks`，失败仍 HTTP 200 但 `ok=false` |

- `demo/login` 是**共享演示账号**（固定 openId `cloud-demo-account`），不是生产身份体系；演示结束应关闭。
- `meta.demoSpec` 是固定边界模板规格（固定门店/模板/摘要/`media=none`/`appid=none`），
  浏览器只需要补 `projectId`、`commandId`、`requestId` 并按合同重算 `specDigest`；不允许用户传任意源码/上游地址。
- 演示页复算 ZIP 的 SHA-256 与 EOCD 条目数与服务端元数据对比；服务端 `/verify` 再做独立磁盘复验，
  两道检查都不通过时页面必须显示失败，不能显示“成功”。
- `readyz` 的 `checks.migrations` / `checks.artifactStorage` / `checks.worker` 只在 cloud profile 作为硬闸门；
  local profile 仍保持“数据库可用即 200”，避免影响桌面端既有 readiness 语义。
