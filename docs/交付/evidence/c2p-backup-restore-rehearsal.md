# C2-P 备份 / 恢复演练记录

日期：2026-12-01（Asia/Shanghai）
环境：Windows 10/11 + MySQL 5.7.26（`smart_store_test` 专用测试库）
性质：`deploy/scripts/backup.sh` / `restore.sh` 的**等价命令演练**；bash 脚本本身已 `bash -n`，但未在 Linux 执行。

## 演练步骤

1. 在 `smart_store_test` 创建 `backup_rehearsal` 表并写入 `note='before'`；
2. 使用与 `backup.sh` 相同的参数执行 `mysqldump --single-transaction --quick --skip-lock-tables
   --default-character-set=utf8mb4`，生成 `db.sql`（37,297 bytes）；
3. 用 `tar -czf` 打包临时产物目录（含 `sample.txt`，153 bytes）；
4. 将表中 `note` 改为 `after`，确认变更可见；
5. 用 `mysql -e "source db.sql"` 恢复，读回 `note='before'`；
6. 用 `tar -xzf` 恢复产物到新目录，读回 `artifact-before`。

## 结果

| 检查 | 结果 |
| --- | --- |
| 备份文件生成 | PASS（db 37,297 bytes / artifacts 153 bytes） |
| 恢复前篡改可见 | PASS（`after`） |
| 数据库恢复 | PASS（读回 `before`） |
| 产物恢复 | PASS（读回 `artifact-before`） |
| 整体 | **PASS（等价演练）** |

证据 JSON：`docs/交付/evidence/c2p-backup-restore-rehearsal.json`。

## 未执行项

- `backup.sh` / `restore.sh` 在真实 Linux + 生产 MySQL 上的执行：`NOT_RUN`；
- 恢复失败回滚、跨机恢复、备份保留策略清理：`NOT_RUN`；
- 码道需在目标机至少执行一次 `backup.sh`、一次 `restore.sh --confirm-restore` 到专用验证库，
  并回填退出码与本文件同结构的结果。
