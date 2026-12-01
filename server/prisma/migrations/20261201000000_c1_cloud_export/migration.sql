-- C1 云端导出最小纵切：项目归属、不可变导出快照、任务、产物、状态事件、媒体资产。
--
-- 说明：
-- 1. 全部 DDL 幂等（IF NOT EXISTS），供 prisma migrate deploy 与测试前置共用同一份 SQL；
--    测试环境没有 prisma schema-engine 时由 server/scripts/apply-cloud-export-migration.cjs
--    直接执行本文件，保证「测试建表口径 == 生产迁移口径」。
-- 2. 不建外键：归属一律由服务端按 owner_id/project_id 显式校验（见 repository），
--    这样不会为了云导出去改动已冻结的 users/stores 业务表结构。
-- 3. 幂等真相在数据库：cloud_export_jobs 上 (project_id, command_id) 唯一，
--    cloud_export_artifacts 上 job_id 唯一，cloud_export_snapshots 上 (project_id, spec_digest) 唯一。
--    并发提交靠这三个约束收敛，而不是靠进程内锁。

CREATE TABLE IF NOT EXISTS `cloud_projects` (
  `id` VARCHAR(32) NOT NULL,
  `owner_id` CHAR(26) NOT NULL,
  `name` VARCHAR(64) NOT NULL,
  `store_id` VARCHAR(128) NOT NULL,
  `created_at` DATETIME(3) NOT NULL,
  `updated_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_cloud_projects_owner_name` (`owner_id`, `name`),
  KEY `idx_cloud_projects_owner_updated` (`owner_id`, `updated_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `cloud_export_snapshots` (
  `id` VARCHAR(32) NOT NULL,
  `project_id` VARCHAR(32) NOT NULL,
  `owner_id` CHAR(26) NOT NULL,
  `project_revision` INT NOT NULL,
  `spec_digest` VARCHAR(72) NOT NULL,
  `source_kind` VARCHAR(32) NOT NULL,
  `store_id` VARCHAR(128) NOT NULL,
  `store_environment` VARCHAR(16) NOT NULL,
  `payload` JSON NOT NULL,
  `created_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_cloud_export_snapshots_project_spec` (`project_id`, `spec_digest`),
  KEY `idx_cloud_export_snapshots_project_created` (`project_id`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `cloud_export_jobs` (
  `id` VARCHAR(32) NOT NULL,
  `project_id` VARCHAR(32) NOT NULL,
  `snapshot_id` VARCHAR(32) NOT NULL,
  `owner_id` CHAR(26) NOT NULL,
  `command_id` VARCHAR(128) NOT NULL,
  `spec_digest` VARCHAR(72) NOT NULL,
  `state` VARCHAR(16) NOT NULL,
  `progress_stage` VARCHAR(32) NULL,
  `progress_percent` INT NULL,
  `error_code` VARCHAR(48) NULL,
  `error_message` VARCHAR(255) NULL,
  `attempts` INT NOT NULL DEFAULT 0,
  `lease_owner` VARCHAR(64) NULL,
  `lease_expires_at` DATETIME(3) NULL,
  `created_at` DATETIME(3) NOT NULL,
  `updated_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_cloud_export_jobs_project_command` (`project_id`, `command_id`),
  KEY `idx_cloud_export_jobs_state_created` (`state`, `created_at`),
  KEY `idx_cloud_export_jobs_owner_created` (`owner_id`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `cloud_export_artifacts` (
  `id` VARCHAR(32) NOT NULL,
  `job_id` VARCHAR(32) NOT NULL,
  `project_id` VARCHAR(32) NOT NULL,
  `owner_id` CHAR(26) NOT NULL,
  `spec_digest` VARCHAR(72) NOT NULL,
  `store_id` VARCHAR(128) NOT NULL,
  `store_config_version` INT NOT NULL,
  `catalog_version` INT NOT NULL,
  `tree_sha256` CHAR(64) NOT NULL,
  `zip_sha256` CHAR(64) NOT NULL,
  `bytes` BIGINT NOT NULL,
  `file_count` INT NOT NULL,
  `storage_kind` VARCHAR(24) NOT NULL,
  `storage_key` VARCHAR(255) NOT NULL,
  `state` VARCHAR(16) NOT NULL,
  `created_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_cloud_export_artifacts_job` (`job_id`),
  KEY `idx_cloud_export_artifacts_owner_created` (`owner_id`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `cloud_export_job_events` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `job_id` VARCHAR(32) NOT NULL,
  `attempt` INT NOT NULL,
  `from_state` VARCHAR(16) NULL,
  `to_state` VARCHAR(16) NOT NULL,
  `actor` VARCHAR(32) NOT NULL,
  `actor_id` VARCHAR(64) NULL,
  `error_code` VARCHAR(48) NULL,
  `created_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_cloud_export_job_events_job_created` (`job_id`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `cloud_assets` (
  `id` VARCHAR(32) NOT NULL,
  `project_id` VARCHAR(32) NOT NULL,
  `owner_id` CHAR(26) NOT NULL,
  `kind` VARCHAR(16) NOT NULL,
  `sha256` CHAR(64) NOT NULL,
  `bytes` INT NOT NULL,
  `mime_type` VARCHAR(64) NOT NULL,
  `storage_key` VARCHAR(255) NOT NULL,
  `created_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_cloud_assets_project_sha` (`project_id`, `sha256`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
