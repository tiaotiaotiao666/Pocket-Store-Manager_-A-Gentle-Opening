# C2-P 云端演示纵切本机演练

日期：2026-12-01（Asia/Shanghai）
环境：Windows + MySQL 5.7.26（`smart_store_test`）+ 本机生产构建（`server/dist`）
启动方式：`node dist/main.js` + `node dist/worker/main.js`，`SERVER_PROFILE=cloud`、`NODE_ENV=production`、
`CLOUD_EXPORT_ONLY=true`、演示登录开启（测试访问码不落库、不写入本文件）。

## 结果

| 检查 | 结果 |
| --- | --- |
| `/api/v1/health` | 200 `status=ok`、`profile=cloud`、真实 buildSha |
| `/api/v1/readyz` | 200；database/migrations/artifactStorage/worker 全 `ok`，worker `buildMatches=true` |
| 同源 `/` | 200 HTML，`Cache-Control:no-store`，CSP/`nosniff`/`no-referrer` 存在 |
| `GET /api/v1/cloud-export/meta` | 200；`synthetic-template`、`demoLoginEnabled=true`、固定 demoSpec；无密钥/路径 |
| 演示登录 | 200，返回真实 `usr_...` 用户与 session token |
| 创建项目 | 200，`projectId=p_08jmobd2jvw0cqlu` |
| 提交任务 | 201 `queued`；`jobId=job_0fucpz8zoxwdtypmnr13` |
| Worker 执行 | 状态 `succeeded`（真实 Worker 生成 ZIP） |
| 产物元数据 | `fileCount=141`、`bytes=145797`、`zipSha256=39312f…4e58`、`treeSha256=215c38…1afc`、`storageKind=local-dev-disk` |
| 认证下载 | 145,797 bytes，本地 SHA-256 与元数据一致 |
| ZIP 条目 | 142（树文件 141 + `cloud-export.binding.json`） |
| 服务端 `/verify` | `ok=true`，9 项 checks 全 true（zip-sha256/zip-safety/zip-extract/binding/tree 等） |
| `verify-artifacts.cjs` | `ok=true`、`checked=1`、`problems=[]`（磁盘文件 vs 数据库记录） |
| 同 commandId 重放 | 复用同一 `jobId`，`reusedJob=true`，未新建任务 |
| `healthcheck.mjs` | exit 0（liveness 200 + readiness 200） |

## 结论

**PASS（本机真实纵切）**：这是真实 API + 真实 Worker + 真实 MySQL + 真实磁盘 ZIP 的演练，
不是前端假进度或预置 ZIP。产物仍是固定边界 `synthetic-template`，不等于微信运行时验收。

## 未执行

- 浏览器人工点击演示页（未在本机启动浏览器自动化；页面逻辑由上述接口纵切与静态资源检查覆盖）；
- 公网 HTTPS/隧道、Linux systemd/nginx 下的同一链路：`NOT_RUN`，由码道按手册执行；
- 真实模型/生图/支付：明确不做。
