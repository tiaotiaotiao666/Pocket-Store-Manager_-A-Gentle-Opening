#!/usr/bin/env node
'use strict';

/**
 * 迁移 SQL 的跨平台文本口径。
 *
 * 迁移清单和迁移执行器必须使用同一份规范化规则，否则 Windows 工作区的
 * CRLF 检出会与 Linux 的 LF 检出产生不同 sha256。这里只统一换行符，
 * 不改变 SQL 的 token、空白层级或语句顺序。
 */

const crypto = require('node:crypto');

function normalizeMigrationSql(input) {
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input);
  return text.replace(/\r\n?/g, '\n');
}

function sha256MigrationSql(input) {
  return crypto
    .createHash('sha256')
    .update(Buffer.from(normalizeMigrationSql(input), 'utf8'))
    .digest('hex');
}

module.exports = { normalizeMigrationSql, sha256MigrationSql };
