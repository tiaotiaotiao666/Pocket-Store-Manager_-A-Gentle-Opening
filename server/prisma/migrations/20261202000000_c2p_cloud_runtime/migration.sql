-- C2-P 云端部署运行支撑：
-- 1) cloud_worker_heartbeats：健康页据此判断「Worker 是否可运行 / 最近是否有有效心跳」。
-- 2) cloud_export_quota_locks：按用户串行化提交事务的行锁锚点，修复「先查配额再写入」的竞态。
--
-- 两条 DDL 都使用 IF NOT EXISTS，和 C1 迁移保持同一口径：同一份 SQL 既供
-- deploy/scripts/migrate.sh（生产）使用，也供测试前置使用。

CREATE TABLE IF NOT EXISTS `cloud_worker_heartbeats` (
  `worker_id` VARCHAR(64) NOT NULL,
  `build_sha` VARCHAR(40) NOT NULL,
  `status` VARCHAR(16) NOT NULL,
  `started_at` DATETIME(3) NOT NULL,
  `last_seen_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`worker_id`),
  KEY `idx_cloud_worker_heartbeats_seen` (`last_seen_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `cloud_export_quota_locks` (
  `owner_id` CHAR(26) NOT NULL,
  `created_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`owner_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
