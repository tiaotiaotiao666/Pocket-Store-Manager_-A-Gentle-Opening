#!/usr/bin/env node
'use strict';

/**
 * 分层健康检查（只访问本机回环 API，不经过公网/隧道）。
 * 退出码：0 = ready；3 = 进程在但未就绪；4 = 连不上。
 */

const port = process.env.PORT || '3000';
const base = `http://127.0.0.1:${port}/api/v1`;
const timeoutMs = Number(process.env.HEALTHCHECK_TIMEOUT_MS || 5000);

async function get(path) {
  const response = await fetch(base + path, { signal: AbortSignal.timeout(timeoutMs) });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text.slice(0, 200) };
  }
  return { status: response.status, body };
}

function summarizeReady(body) {
  if (!body || typeof body !== 'object') return null;
  const checks = body.checks || {};
  return {
    status: body.status,
    profile: body.profile,
    buildSha: body.buildSha,
    database: body.database,
    migrations: checks.migrations ? checks.migrations.status : undefined,
    worker: checks.worker ? checks.worker.status : undefined,
    artifactStorage: checks.artifactStorage ? checks.artifactStorage.status : undefined,
    configCodes: checks.config && Array.isArray(checks.config.codes) ? checks.config.codes : [],
  };
}

(async () => {
  let health;
  try {
    health = await get('/health');
  } catch (error) {
    console.log(JSON.stringify({ ok: false, code: 'UNREACHABLE', message: String(error && error.message ? error.message : error) }));
    process.exitCode = 4;
    return;
  }

  let ready = null;
  try {
    ready = await get('/readyz');
  } catch (error) {
    console.log(JSON.stringify({ ok: false, code: 'UNREACHABLE', health: health.body, message: String(error && error.message ? error.message : error) }));
    process.exitCode = 4;
    return;
  }

  const livenessOk = health.status === 200 && health.body && health.body.status === 'ok';
  const summary = summarizeReady(ready.body);
  const readyOk =
    ready.status === 200 &&
    summary &&
    summary.status === 'ok' &&
    summary.database === 'ok' &&
    (!summary.migrations || summary.migrations === 'ok') &&
    (!summary.worker || summary.worker === 'ok');

  const output = {
    ok: Boolean(livenessOk && readyOk),
    liveness: { http: health.status, status: health.body && health.body.status, mode: health.body && health.body.mode },
    readiness: { http: ready.status, ...summary },
  };
  console.log(JSON.stringify(output, null, 2));
  process.exitCode = livenessOk && readyOk ? 0 : 3;
})().catch((error) => {
  console.log(JSON.stringify({ ok: false, code: 'HEALTHCHECK_ERROR', message: String(error && error.message ? error.message : error) }));
  process.exitCode = 4;
});
