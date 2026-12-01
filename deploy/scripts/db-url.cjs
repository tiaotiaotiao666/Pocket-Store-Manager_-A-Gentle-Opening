#!/usr/bin/env node
'use strict';

/** 解析 DATABASE_URL，输出数据库名或生成 mysqldump/mysql 用的临时 cnf（0600）。 */

const fs = require('node:fs');

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL 未设置');
  process.exit(1);
}
const parsed = new URL(url);
if (parsed.protocol !== 'mysql:') {
  console.error('DATABASE_URL 必须是 mysql://');
  process.exit(1);
}
const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
if (!database) {
  console.error('DATABASE_URL 缺少数据库名');
  process.exit(1);
}
const mode = process.argv[2] || '--database';
if (mode === '--database') {
  process.stdout.write(database);
  process.exit(0);
}
if (mode === '--cnf') {
  const file = process.argv[3];
  if (!file) {
    console.error('--cnf 需要文件路径');
    process.exit(1);
  }
  const lines = [
    '[client]',
    `host=${parsed.hostname}`,
    `port=${parsed.port || '3306'}`,
    `user=${decodeURIComponent(parsed.username)}`,
  ];
  if (parsed.password) lines.push(`password=${decodeURIComponent(parsed.password)}`);
  fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
  console.log(database);
  process.exit(0);
}
console.error('未知参数：' + mode);
process.exit(1);
