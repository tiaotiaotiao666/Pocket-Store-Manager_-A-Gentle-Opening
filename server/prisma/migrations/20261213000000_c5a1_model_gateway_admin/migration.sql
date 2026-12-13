-- C5-A1：统一模型出口（ModelGateway）+ 持久化台账 + 平台管理员 + 管理员审计。
--
-- 向后兼容口径：
-- 1) 只新增表与一个带默认值的列，不删除、不改写任何既有列；
--    users / sessions / stores / orders / cloud_* 的历史数据完全保留。
-- 2) 新增列 `users.is_platform_admin` 默认 0：迁移后没有任何用户自动成为平台管理员，
--    必须通过受控离线脚本（server/scripts/grant-platform-admin.cjs）显式授权。
-- 3) 表结构里**没有** prompt / 图片字节 / Authorization / 上游响应正文 / openId 列，
--    台账与审计在结构上就不可能落敏感内容。
-- 4) MySQL 5.7 / 8.0 兼容：只用 IF NOT EXISTS 建表 + 普通 ALTER（由 migrate.cjs 记录，
--    重复执行时已 applied 的迁移会被跳过）。

ALTER TABLE `users`
  ADD COLUMN `is_platform_admin` TINYINT(1) NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS `model_call_logs` (
  `id` CHAR(26) NOT NULL,
  `request_id` VARCHAR(64) NULL,
  `user_id` CHAR(26) NULL,
  `session_id` CHAR(26) NULL,
  `operation` VARCHAR(64) NOT NULL,
  `route` VARCHAR(128) NOT NULL,
  `provider` VARCHAR(48) NOT NULL,
  `model` VARCHAR(64) NOT NULL,
  `status` VARCHAR(16) NOT NULL,
  `latency_ms` INT NOT NULL,
  `prompt_tokens` INT NULL,
  `completion_tokens` INT NULL,
  `total_tokens` INT NULL,
  `image_count` INT NOT NULL DEFAULT 0,
  `upstream_status` INT NULL,
  `error_code` VARCHAR(48) NULL,
  `created_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_model_call_logs_created` (`created_at`),
  KEY `idx_model_call_logs_user` (`user_id`, `created_at`),
  KEY `idx_model_call_logs_provider_model` (`provider`, `model`, `created_at`),
  KEY `idx_model_call_logs_status` (`status`, `created_at`),
  KEY `idx_model_call_logs_operation` (`operation`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `model_usage_counters` (
  `subject_key` VARCHAR(96) NOT NULL,
  `period_key` VARCHAR(16) NOT NULL,
  `request_count` INT NOT NULL DEFAULT 0,
  `image_count` INT NOT NULL DEFAULT 0,
  `prompt_tokens` INT NULL,
  `completion_tokens` INT NULL,
  `total_tokens` INT NULL,
  `created_at` DATETIME(3) NOT NULL,
  `updated_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`subject_key`, `period_key`),
  KEY `idx_model_usage_counters_period` (`period_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `admin_audit_logs` (
  `id` CHAR(26) NOT NULL,
  `actor_user_id` CHAR(26) NULL,
  `request_id` VARCHAR(64) NULL,
  `action` VARCHAR(64) NOT NULL,
  `target_type` VARCHAR(48) NULL,
  `target_id` VARCHAR(64) NULL,
  `outcome` VARCHAR(24) NOT NULL,
  `route` VARCHAR(128) NOT NULL,
  `created_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_admin_audit_logs_created` (`created_at`),
  KEY `idx_admin_audit_logs_action` (`action`, `created_at`),
  KEY `idx_admin_audit_logs_actor` (`actor_user_id`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
