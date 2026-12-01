'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repo = path.resolve(__dirname, '../..');
const executable = process.argv[2] ? path.resolve(process.argv[2]) : require('electron');
assert.ok(fs.existsSync(path.join(repo, 'dist/index.html')), 'Run npm run build before the Electron smoke');
const temporaryParent = fs.realpathSync(os.tmpdir());
const stage = fs.mkdtempSync(path.join(temporaryParent, 'pocket-c3-electron-'));
assert.equal(path.dirname(fs.realpathSync(stage)), temporaryParent);
try {
  // The real main process writes its data-directory locator relative to the app root.
  // Stage the main process so the locator and the profile used by a regular desktop session are untouched.
  fs.cpSync(path.join(repo, 'desktop'), path.join(stage, 'desktop'), { recursive: true });
  for (const directory of ['contracts', 'dist', 'docs', 'scripts', 'templates']) {
    fs.symlinkSync(path.join(repo, directory), path.join(stage, directory), process.platform === 'win32' ? 'junction' : 'dir');
  }
  const entries = path.join(stage, 'test/fixtures');
  fs.mkdirSync(entries, { recursive: true });
  for (const file of ['c3-cloud-export.cjs', 'c3-electron-smoke.cjs']) {
    fs.copyFileSync(path.join(__dirname, file), path.join(entries, file));
  }
  const result = spawnSync(executable, [path.join(entries, 'c3-electron-smoke.cjs'), `--user-data-dir=${path.join(stage, 'bootstrap')}`], {
    cwd: stage,
    stdio: 'inherit',
    timeout: 105_000,
  });
  const status = result.status;
  console.log(JSON.stringify({ event: 'electron-exit', status, hex: status === null ? null : `0x${(status >>> 0).toString(16)}`,
    signal: result.signal, error: result.error?.code }));
  process.exitCode = status === 0 ? 0 : 1;
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
