'use strict';
// 临时基线对照：把 snapshot 换成 HEAD 版本，跑失败用例，再还原（不提交任何改动）。
const { execFileSync } = require('child_process');
const fs = require('fs');

const mode = process.argv[2];
const files = [
  'server/src/agent/frontend-reconstruct/capabilities.snapshot.json',
  'server/src/agent/frontend-reconstruct/capabilities.snapshot.ts',
];
const backupDir = '.resultverify/t28/backup';

if (mode === 'save') {
  fs.mkdirSync(backupDir, { recursive: true });
  for (const file of files) {
    fs.copyFileSync(file, require('path').join(backupDir, require('path').basename(file)));
  }
  console.log('saved current snapshots');
} else if (mode === 'thead') {
  for (const file of files) {
    const original = execFileSync('git', ['show', 'HEAD:' + file], { maxBuffer: 64 * 1024 * 1024 });
    fs.writeFileSync(file, original);
  }
  console.log('restored HEAD snapshots');
} else if (mode === 'restore') {
  for (const file of files) {
    fs.copyFileSync(require('path').join(backupDir, require('path').basename(file)), file);
  }
  console.log('restored my snapshots');
}
