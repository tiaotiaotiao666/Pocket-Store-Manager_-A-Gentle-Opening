#!/usr/bin/env node
'use strict';

/**
 * 环境预检（不打印任何秘密值）。
 * 退出码 0 = 通过；1 = 有硬错误；2 = 仅警告（脚本按 0 处理）。
 */

const fs = require('node:fs');

const problems = [];
const warnings = [];
const env = process.env;

function text(key) {
  return typeof env[key] === 'string' ? env[key].trim() : '';
}

function requireValue(key) {
  if (!text(key)) problems.push(`${key} 缺失`);
}

function checkUrl(key, { httpsOnly, allowLoopback = false }) {
  const raw = text(key);
  if (!raw) return;
  try {
    const parsed = new URL(raw);
    if (httpsOnly && parsed.protocol !== 'https:') problems.push(`${key} 必须是 https://`);
    if (!allowLoopback && /(^|\.)(localhost|127\.0\.0\.1|0\.0\.0\.0)$/i.test(parsed.hostname)) {
      problems.push(`${key} 不能是回环地址`);
    }
  } catch {
    problems.push(`${key} 不是合法 URL`);
  }
}

requireValue('DATABASE_URL');
requireValue('CLOUD_EXPORT_ARTIFACT_ROOT');
requireValue('CLOUD_EXPORT_WORK_ROOT');
requireValue('CLOUD_PUBLIC_BASE_URL');
requireValue('BUILD_COMMIT_SHA');
checkUrl('CLOUD_PUBLIC_BASE_URL', { httpsOnly: true });
checkUrl('DATABASE_URL', { httpsOnly: false, allowLoopback: true });

for (const key of ['CLOUD_EXPORT_ARTIFACT_ROOT', 'CLOUD_EXPORT_WORK_ROOT']) {
  const value = text(key);
  if (value && !value.startsWith('/')) problems.push(`${key} 必须是绝对路径`);
}

const accessCode = text('CLOUD_DEMO_ACCESS_CODE');
if (text('CLOUD_DEMO_LOGIN_ENABLED') === 'true') {
  if (!accessCode) problems.push('CLOUD_DEMO_ACCESS_CODE 缺失（CLOUD_DEMO_LOGIN_ENABLED=true）');
  else if (accessCode.length < 16) problems.push('CLOUD_DEMO_ACCESS_CODE 至少 16 位');
  else if (/^(change[-_]?me|demo|123456|password)/i.test(accessCode)) problems.push('CLOUD_DEMO_ACCESS_CODE 仍是示例值');
}

if (text('GENERATION_LEGACY_ROUTES_ENABLED') === 'true') problems.push('GENERATION_LEGACY_ROUTES_ENABLED 必须为 false');
if (text('CLOUD_EXPORT_LOCAL_DEV') === 'true') problems.push('CLOUD_EXPORT_LOCAL_DEV 不得在云部署开启');

const demoDist = text('CLOUD_DEMO_DIST_DIR');
if (!demoDist) {
  warnings.push('CLOUD_DEMO_DIST_DIR 未设置：API 不会托管演示页（只提供 API）');
} else if (!fs.existsSync(demoDist)) {
  warnings.push(`CLOUD_DEMO_DIST_DIR 不存在（install/build 后会创建）：${demoDist}`);
}

// C5-A2：/admin 只读管理页。未设置就不挂载 /admin；设置了却缺文件属于硬错误（避免上线后 404）。
const adminDist = text('CLOUD_ADMIN_DIST_DIR');
if (adminDist && !fs.existsSync(adminDist)) {
  problems.push(`CLOUD_ADMIN_DIST_DIR 不存在：${adminDist}`);
} else if (adminDist && !fs.existsSync(`${adminDist}/index.html`)) {
  problems.push(`CLOUD_ADMIN_DIST_DIR 缺少 index.html：${adminDist}`);
} else if (!adminDist) {
  warnings.push('CLOUD_ADMIN_DIST_DIR 未设置：API 不会托管 /admin 管理页（只提供管理 API）');
}

for (const message of warnings) console.warn('[preflight][warn] ' + message);
if (problems.length > 0) {
  console.error('[preflight][FAIL] 环境不满足部署条件：');
  for (const message of problems) console.error('- ' + message);
  process.exit(1);
}
console.log('[preflight] 环境变量检查通过');
