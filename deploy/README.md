# deploy/：C2-P 可重复部署包

本目录只放部署入口、模板与校验脚本，**不放云资源、不放密钥、不复制 business code**。
完整步骤见 [`../docs/码道部署执行手册.md`](../docs/码道部署执行手册.md)。

## 目录

```text
deploy/
  env/cloud.env.example          # 环境变量模板（复制为 deploy/.env，chmod 600）
  scripts/
    preflight.sh / preflight.cjs # 机器/环境/目录前置检查
    install.sh / build.sh        # npm ci + prisma generate / Nest 构建 + 演示页与管理页复制
    release.sh                   # git worktree --detach + 构建 + 原子切换 current
    migrate.sh                   # 仓库迁移执行器（不依赖 prisma schema-engine）
    start.sh / stop.sh / restart.sh / status.sh
    healthcheck.sh / healthcheck.mjs
    backup.sh / restore.sh / rollback.sh
    verify-artifacts.cjs         # 产物文件与数据库记录一致性抽查
    db-url.cjs / lib.sh          # 连接串解析与公共函数
  systemd/                       # API/Worker 单元模板（二选一，不要与 start.sh 同时用）
  nginx/                         # 同源 HTTPS 反代模板
```

## 最短路径

```bash
cp deploy/env/cloud.env.example deploy/.env && chmod 600 deploy/.env
$EDITOR deploy/.env
bash deploy/scripts/preflight.sh
bash deploy/scripts/release.sh <commit-sha>
bash deploy/scripts/migrate.sh
bash deploy/scripts/start.sh
bash deploy/scripts/healthcheck.sh
```

## 约定

- 所有脚本以仓库根为 `APP_ROOT`；可用 `ENV_FILE`、`STATE_DIR`、`APP_DIR` 覆盖默认值。
- `release.sh` 只创建 `git worktree`，不执行 `git reset/checkout/clean`，不改当前工作区。
- `start.sh` 是直接进程模式；生产也可用 `systemd/`，二者不要同时启动。
- `deploy/.env`、`.deploy-state/`、`server/public/cloud-demo/`、`server/public/cloud-admin/`、`server/build-info.json` 均不入库。
- 演示页只生成固定边界 `synthetic-template`，不代表微信运行时验收。

## C5-A2：/admin 只读管理页

- 仓库新增 `cloud-admin/`（`index.html` / `app.js` / `styles.css`），`build.sh` 会把它复制到
  `server/public/cloud-admin/`，因此**release 包真实包含管理页与静态资源**。
- 运行期由 `CLOUD_ADMIN_DIST_DIR` 指定目录（留空时 `start.sh` 用
  `<app>/server/public/cloud-admin`；缺 `index.html` 直接 `ADMIN_DIST_MISSING` 失败）。
- `/admin` 只挂载在 `/admin` 前缀下：不覆盖 `/api/v1/**`、cloud-demo 根路径与 ZIP 下载路由；
  未命中的 `/admin/*` 一律 404 JSON，不回落成 HTML。
- 静态 HTML 可以公开加载；所有真实数据都来自 `PlatformAdminGuard` 保护的
  `/api/v1/admin/**`。页面里没有管理员标记、Token、Key。
- 管理员授权只能由离线脚本显式完成（`node server/scripts/grant-platform-admin.cjs`），
  部署包不提供任何公开的提权通道。
