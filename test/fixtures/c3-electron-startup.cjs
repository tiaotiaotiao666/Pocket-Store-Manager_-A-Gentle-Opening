'use strict';

const assert = require('node:assert/strict');
const { app, BrowserWindow } = require('electron');

function emit(event, data = {}) {
  process.stdout.write(`${JSON.stringify({ event, ...data })}\n`);
}

emit('main-entered', { electron: process.versions.electron, chromium: process.versions.chrome });
app.on('child-process-gone', (_event, { type, reason, exitCode }) => {
  emit('child-process-gone', { type, reason, exitCode });
});

const timeout = setTimeout(() => {
  emit('timeout');
  app.exit(1);
}, 15000);

app.whenReady().then(async () => {
  emit('ready');
  assert.equal(app.commandLine.hasSwitch('no-sandbox'), false);
  const window = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  window.webContents.on('render-process-gone', (_event, { reason, exitCode }) => {
    emit('render-process-gone', { reason, exitCode });
    app.exit(1);
  });
  await window.loadURL('data:text/html,<p id="startup">electron-renderer</p>');
  const proof = await window.webContents.executeJavaScript('[document.querySelector("#startup").textContent, typeof require]');
  assert.deepEqual(proof, ['electron-renderer', 'undefined']);
  emit('renderer-loaded');
  clearTimeout(timeout);
  app.exit(0);
}).catch((error) => {
  emit('failure', { message: error.message });
  clearTimeout(timeout);
  app.exit(1);
});
