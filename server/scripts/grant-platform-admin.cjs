#!/usr/bin/env node
'use strict';

/**
 * 平台管理员受控授权脚本（离线命令，不是 HTTP 接口）。
 *
 * 为什么是脚本而不是 API：平台管理员身份一旦可在线自助授予，就等于没有权限边界。
 * 本仓库**不提供**任何 grant-admin HTTP 路由；授权只能由有服务器/数据库权限的人
 * 在命令行显式执行。
 *
 * 用法（必须在服务端或运维跳板机执行）：
 *   node scripts/grant-platform-admin.cjs --list
 *   node scripts/grant-platform-admin.cjs --user-id <userId> --grant  --confirm
 *   node scripts/grant-platform-admin.cjs --user-id <userId> --revoke --confirm
 *
 * 约束：
 * - 幂等：重复授权/撤销结果一致；
 * - 必须显式 --confirm，避免误触；
 * - 不读取、不打印任何密钥、访问码或会话 token（只打印 userId / displayName / 标记）。
 */

const fs = require('node:fs');
const path = require('node:path');

const SERVER_DIR = path.join(__dirname, '..');

function loadDotEnv() {
  if (process.env.DATABASE_URL) return;
  try {
    const raw = fs.readFileSync(path.join(SERVER_DIR, '.env'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (!match) continue;
      if (process.env[match[1]] !== undefined) continue;
      let value = match[2].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      process.env[match[1]] = value;
    }
  } catch {
    // 没有 .env 时依赖调用方注入 DATABASE_URL。
  }
}

function parseArgs(argv) {
  const args = { list: false, grant: false, revoke: false, confirm: false, userId: '' };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--list') args.list = true;
    else if (token === '--grant') args.grant = true;
    else if (token === '--revoke') args.revoke = true;
    else if (token === '--confirm') args.confirm = true;
    else if (token === '--user-id') args.userId = String(argv[index + 1] ?? '').trim();
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.list && !args.grant && !args.revoke) {
    console.error('PLATFORM_ADMIN_ARGS_INVALID：必须指定 --list / --grant / --revoke 之一。');
    return 1;
  }
  if ((args.grant || args.revoke) && !args.userId) {
    console.error('PLATFORM_ADMIN_ARGS_INVALID：--grant/--revoke 必须带 --user-id。');
    return 1;
  }
  if ((args.grant || args.revoke) && !args.confirm) {
    console.error('PLATFORM_ADMIN_CONFIRM_REQUIRED：请显式加 --confirm。');
    return 1;
  }

  loadDotEnv();
  if (!process.env.DATABASE_URL) {
    console.error('PLATFORM_ADMIN_DB_UNAVAILABLE：缺少 DATABASE_URL。');
    return 3;
  }

  const { PrismaClient } = require(path.join(SERVER_DIR, 'node_modules', '@prisma/client'));
  const prisma = new PrismaClient();
  try {
    if (args.list) {
      const rows = await prisma.$queryRawUnsafe(
        'SELECT `id`, `display_name`, `is_platform_admin` FROM `users` WHERE `is_platform_admin` = 1 ORDER BY `id` ASC',
      );
      if (rows.length === 0) {
        console.log('当前没有平台管理员。');
        return 0;
      }
      for (const row of rows) {
        console.log(`${String(row.id)}\t${String(row.display_name)}`);
      }
      return 0;
    }

    const target = args.userId;
    const rows = await prisma.$queryRawUnsafe(
      'SELECT `id`, `display_name` FROM `users` WHERE `id` = ? LIMIT 1',
      target,
    );
    if (rows.length === 0) {
      console.error('PLATFORM_ADMIN_USER_NOT_FOUND：指定 userId 不存在。');
      return 1;
    }

    const flag = args.grant ? 1 : 0;
    await prisma.$executeRawUnsafe(
      'UPDATE `users` SET `is_platform_admin` = ?, `updated_at` = ? WHERE `id` = ?',
      flag,
      new Date(),
      target,
    );
    const after = await prisma.$queryRawUnsafe(
      'SELECT `is_platform_admin` FROM `users` WHERE `id` = ? LIMIT 1',
      target,
    );
    console.log(
      `PLATFORM_ADMIN_${args.grant ? 'GRANTED' : 'REVOKED'} userId=${target} isPlatformAdmin=${String(
        after[0]?.is_platform_admin,
      )}`,
    );
    return 0;
  } catch (error) {
    const message = String((error && error.message) || error).split('\n')[0];
    console.error('PLATFORM_ADMIN_DB_ERROR：' + message.slice(0, 160));
    return 3;
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}

main().then((code) => process.exit(code)).catch((error) => {
  console.error('PLATFORM_ADMIN_UNEXPECTED：' + String((error && error.message) || error).slice(0, 160));
  process.exit(3);
});
