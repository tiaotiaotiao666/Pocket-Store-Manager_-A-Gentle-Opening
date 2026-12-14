'use strict';

/**
 * Composer IPC（Electron 主进程）。
 *
 * 安全边界：
 * - 只接受 file:// 或 http://127.0.0.1:5173 来源。
 * - 只允许导出到用户经系统对话框确认过的父目录。
 * - 主进程重新执行 P0–P2 校验，不信任渲染进程。
 * - 单任务串行，第二次返回 EXPORT_BUSY。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { applyAppid, applyAppidToDirectProduct } = require('./appid-postprocess.cjs');
const { sanitizeProjectName, suggestName } = require('../scripts/composer/atomic.cjs');
const adoption = require('./frontend-reconstruct/adoption.cjs');
const versionsMod = require('./agent-workspace/versions.cjs');
const { inspectOutput } = require('./output-consistency.cjs');
const digest = require('../scripts/composer/digest.cjs');

const APP_ROOT = path.join(__dirname, '..');
const COMPOSER_CLI = path.join(APP_ROOT, 'scripts', 'composer', 'cli.cjs');

/**
 * B3：正式导出前的版本身份守卫（纯只读）。
 *
 * - 没有 `projects/<projectId>/agent-workspace/project.json`（旧项目/未接 B2）→ 跳过，旧路径行为不变；
 * - 有 workspace → 调 B2 `verifyExportIdentity`；不一致返回 AGENT_EXPORT_IDENTITY_MISMATCH 并要求中止导出，
 *   绝不回落 Base。真实“源码树导出”仍属 C3，这里只做身份守卫。
 */
function verifyAgentWorkspaceExport(options) {
  const opts = options || {};
  if (typeof opts.userDataDir !== 'string' || !opts.userDataDir) return { ok: true, skipped: true };
  if (typeof opts.projectId !== 'string' || !opts.projectId) return { ok: true, skipped: true };
  const projectFile = path.join(opts.userDataDir, 'projects', opts.projectId, 'agent-workspace', 'project.json');
  let exists = false;
  try {
    exists = fs.existsSync(projectFile);
  } catch (error) {
    exists = false;
  }
  if (!exists) return { ok: true, skipped: true };
  const verified = versionsMod.verifyExportIdentity({ userDataDir: opts.userDataDir, projectId: opts.projectId });
  if (!verified.ok) {
    return {
      ok: false,
      code: verified.code || 'AGENT_EXPORT_IDENTITY_MISMATCH',
      message: verified.message || '版本身份校验失败，已中止导出',
    };
  }
  return { ok: true, skipped: false, versionId: verified.versionId, treeDigest: verified.treeDigest };
}

/**
 * 用 node 子进程跑 Composer CLI（--json 输出）。
 *
 * 只在主进程提交目录失败时兜底：同一个 Composer、同一套门禁，只是换一个
 * 能拿到「目录改名」权限的进程。计划与版本信息落临时文件，跑完即删。
 */
function composeInNode(options, tempRoot) {
  return new Promise((resolve) => {
    let tmpDir;
    try {
      const baseTmp = tempRoot || os.tmpdir();
      fs.mkdirSync(baseTmp, { recursive: true });
      tmpDir = fs.mkdtempSync(path.join(baseTmp, 'smartstore-compose-'));
    } catch (error) {
      console.warn('[composer] 子进程临时目录创建失败 code=' + (error && error.code) + ' message=' + (error && error.message));
      resolve({ ok: false, code: 'COMPOSE_FAILED', message: '临时目录创建失败' });
      return;
    }
    const cleanup = () => {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (error) { /* 清理失败不影响结论 */ }
    };
    let child;
    let outFd = null;
    const outFile = path.join(tmpDir, 'compose-output.txt');
    try {
      const planFile = path.join(tmpDir, 'plan.json');
      fs.writeFileSync(planFile, JSON.stringify(options.plan), 'utf8');
      const args = [COMPOSER_CLI, '--plan', planFile, '--out', options.parentDir, '--mode', options.mode || 'development', '--json'];
      if (options.projectName) args.push('--project-name', options.projectName);
      if (options.storeId) args.push('--store-id', options.storeId);
      if (options.role) args.push('--role', options.role);
      if (options.backendVersions) {
        const versionsFile = path.join(tmpDir, 'backend-versions.json');
        fs.writeFileSync(versionsFile, JSON.stringify(options.backendVersions), 'utf8');
        args.push('--backend-versions', versionsFile);
      }
      // G1：带海报素材的导出走同一条 CLI 的 --media 通道：
      // 主进程已经把字节校验过一遍，这里只把图片落到子进程临时目录，
      // 由 Composer 的 loadMedia 再校验一次（大小 / 摘要 / 来源），不做任何放宽。
      if (options.media && options.media.homeBackground && Buffer.isBuffer(options.media.homeBackground.data)) {
        const home = options.media.homeBackground;
        const posterFile = path.join(tmpDir, 'poster.png');
        fs.writeFileSync(posterFile, home.data);
        const manifestFile = path.join(tmpDir, 'media.json');
        fs.writeFileSync(manifestFile, JSON.stringify({
          homeBackground: {
            file: 'poster.png',
            mime: home.mime,
            sha256: home.sha256,
            width: home.width,
            height: home.height,
            source: home.source,
          },
        }), 'utf8');
        args.push('--media', manifestFile);
      }
      // 用文件而不是管道接子进程输出：受限环境下管道 stdio 会直接 EPERM。
      outFd = fs.openSync(outFile, 'w');
      child = spawn(process.execPath, args, {
        cwd: APP_ROOT,
        // 让 electron.exe 以纯 node 方式运行，避免再次继承主进程的限制。
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['ignore', outFd, outFd],
        windowsHide: true,
      });
    } catch (error) {
      if (outFd !== null) { try { fs.closeSync(outFd); } catch (closeError) { /* ignore */ } }
      console.warn('[composer] 子进程准备失败 code=' + (error && error.code) + ' message=' + (error && error.message));
      cleanup();
      resolve({ ok: false, code: 'COMPOSE_FAILED', message: error.message });
      return;
    }
    child.on('error', (error) => {
      if (outFd !== null) { try { fs.closeSync(outFd); outFd = null; } catch (closeError) { /* ignore */ } }
      console.warn('[composer] 子进程启动失败 code=' + (error && error.code) + ' message=' + (error && error.message));
      cleanup();
      resolve({ ok: false, code: 'COMPOSE_FAILED', message: error.message });
    });
    child.on('close', (code) => {
      if (outFd !== null) { try { fs.closeSync(outFd); outFd = null; } catch (closeError) { /* ignore */ } }
      let text = '';
      try { text = fs.readFileSync(outFile, 'utf8'); } catch (error) { /* 读不到就走兜底 */ }
      cleanup();
      const start = text.lastIndexOf('{');
      if (start >= 0) {
        try {
          const parsed = JSON.parse(text.slice(start));
          if (!parsed || parsed.ok !== true) {
            console.warn('[composer] 子进程返回失败 code=' + (parsed && parsed.code) + ' message=' + (parsed && parsed.message));
          }
          resolve(parsed);
          return;
        } catch (error) { /* 落到下面的兜底 */ }
      }
      const tail = text.trim().split('\n').filter(Boolean).slice(-6).join(' / ');
      console.warn('[composer] 子进程退出 code=' + code + ' output=' + tail);
      resolve({ ok: false, code: 'COMPOSE_FAILED', message: tail.split(' / ').slice(-1)[0] || '生成失败' });
    });
  });
}

const MAX_PAYLOAD_BYTES = 256 * 1024;
const MAX_PLAN_BYTES = 64 * 1024;
const TRUSTED_URL = /^(file:\/\/|http:\/\/127\.0\.0\.1:5173\/)/;

/**
 * UX0b：渲染进程不得把媒体内容本身（dataUrl / Buffer / 路径）塞进导出请求，
 * 只能传项目内的资产引用，真实字节由主进程读取。
 */
const FORBIDDEN_MEDIA_KEYS = Object.freeze([
  'media',
  'mediaBytes',
  'dataUrl',
  'imageDataUrl',
  'assetPath',
  'absolutePath',
  'filePath',
  'posterPath',
]);

function isTrustedSender(event) {
  const frame = event && event.senderFrame;
  const url = frame && frame.url;
  return typeof url === 'string' && TRUSTED_URL.test(url);
}

function payloadSize(payload) {
  try {
    return Buffer.byteLength(JSON.stringify(payload), 'utf8');
  } catch (error) {
    return Number.MAX_SAFE_INTEGER;
  }
}

/** 直接代码候选不再经旧 DSL Composer；完整复制候选工程，保留模型写入的唯一一套实现。 */
function copyDirectCandidate(sourceDir, parentDir, projectName, expectedIntegrity) {
  const name = sanitizeProjectName(projectName || 'frontend-candidate');
  const outputPath = path.join(parentDir, name);
  const staging = path.join(parentDir, '.' + name + '.candidate-staging');
  if (fs.existsSync(outputPath) || fs.existsSync(staging)) {
    return { ok: false, code: 'OUTPUT_EXISTS', message: '导出目录已存在，请换一个项目名' };
  }
  try {
    fs.cpSync(sourceDir, staging, { recursive: true, dereference: false });
    // 交付物必须就是用户采用的那份：复制后再算一次树摘要，不一致就不许交付
    // （生成报告要写进产物，所以摘要先在报告落盘之前算）。
    const copiedIntegrity = digest.treeSha256(staging);
    if (typeof expectedIntegrity === 'string' && expectedIntegrity
      && copiedIntegrity !== expectedIntegrity) {
      fs.rmSync(staging, { recursive: true, force: true });
      return { ok: false, code: 'CANDIDATE_EXPORT_FAILED', message: '复制出的工程与采用的候选不一致，已阻止交付' };
    }
    fs.writeFileSync(path.join(staging, 'generation-report.json'), JSON.stringify({
      schemaVersion: 'generation-report.v1',
      source: 'frontend-code-candidate',
      acceptance: 'user',
      runtime: 'NOT_RUN',
      integrity: copiedIntegrity,
      note: '候选由用户验收；未运行微信实时验收',
    }, null, 2) + '\n', 'utf8');
    fs.renameSync(staging, outputPath);
    return {
      ok: true,
      outputPath,
      outputRelativePath: name,
      files: [],
      integrity: copiedIntegrity,
      candidate: { direct: true, integrity: copiedIntegrity, userAccepted: true, runtimeStatus: 'NOT_RUN' },
    };
  } catch (error) {
    try {
      if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true });
    } catch { /* 保留结构化失败，不抛出原始路径 */ }
    return { ok: false, code: 'CANDIDATE_EXPORT_FAILED', message: '候选工程导出失败' };
  }
}

function createComposerIpc(options) {
  const opts = options || {};
  const dialog = opts.dialog;
  const shell = opts.shell;
  const compose = opts.compose;
  const validateComposition = opts.validateComposition;
  // UX0b：受控媒体解析器由 main 注入；渲染进程只能传项目 ID + 海报资产 ID。
  const resolveMedia = typeof opts.resolveMedia === 'function' ? opts.resolveMedia : null;
  const approvedParents = new Set();
  const exportedOutputs = new Set();
  // 直接代码候选导出产物（整棵复制的候选工程）：没有 composition.lock.json，
  // AppID 写入时不能套用 Composer 的「摘要回填」口径。
  const directOutputs = new Set();
  let active = null;

  // 应用内「预览新模块」专用目录：不需要每次弹系统对话框选位置。
  const PREVIEW_PARENT_TOKEN = '__preview__';
  const previewParentDir = typeof opts.previewParentDir === 'string' && opts.previewParentDir.trim()
    ? path.resolve(opts.previewParentDir)
    : null;
  if (previewParentDir) {
    try {
      fs.mkdirSync(previewParentDir, { recursive: true });
    } catch (error) {
      /* 目录创建失败时仍让后续流程给出明确错误 */
    }
    approvedParents.add(previewParentDir);
  }

  // P5c：界面内可见、可确认的默认导出位置。
  // 由主进程自己决定并预先批准，渲染进程只能引用这个 token，
  // 仍然拿不到「任意路径直接写盘」的能力；原生「选择目录」对话框照旧保留。
  const DEFAULT_PARENT_TOKEN = '__default__';
  const defaultParentDir = typeof opts.defaultParentDir === 'string' && opts.defaultParentDir.trim()
    ? path.resolve(opts.defaultParentDir)
    : null;
  let defaultParentReady = false;
  if (defaultParentDir) {
    try {
      fs.mkdirSync(defaultParentDir, { recursive: true });
      defaultParentReady = true;
    } catch (error) {
      // 目录建不出来时不预先批准；界面会提示用户改用手动选择，而不是给一个坏按钮。
      console.warn('[composer] 默认导出位置创建失败 code=' + (error && error.code));
    }
    if (defaultParentReady) approvedParents.add(defaultParentDir);
  }

  // 目录改名被系统拒绝时的整段重试间隔（ms）；测试可注入更短的值。
  const commitRetryDelays = Array.isArray(opts.commitRetryDelays) && opts.commitRetryDelays.length > 0
    ? opts.commitRetryDelays.map((ms) => (Number.isFinite(ms) && ms >= 0 ? ms : 0))
    : [500, 1500];

  // 主进程目录改名被系统拒绝时，允许改用 node 子进程跑同一个 Composer CLI。
  const enableCommitFallback = opts.enableCommitFallback !== false;
  // 子进程临时目录：系统 %TEMP% 在这台机器上对 Electron 不可写，交给主进程指定。
  const composeTempRoot = typeof opts.composeTempRoot === 'string' && opts.composeTempRoot.trim()
    ? opts.composeTempRoot
    : '';
  const runComposeInNode = typeof opts.composeInNode === 'function'
    ? opts.composeInNode
    : (options) => composeInNode(options, composeTempRoot);

  /**
   * P5：项目私有候选 overlay 的应用数据根目录。
   *
   * main.cjs 目前会把 `preview-projects` / `compose-tmp` 挂在 userData 下，
   * 这里优先用显式注入的 userDataDir，否则从这两个已注入路径回推，
   * 避免为了 P5 再改 main.cjs（它不在本任务范围）。
   */
  const userDataDir = (() => {
    if (typeof opts.userDataDir === 'string' && opts.userDataDir.trim()) return path.resolve(opts.userDataDir);
    if (previewParentDir) return path.dirname(previewParentDir);
    if (composeTempRoot) return path.dirname(path.resolve(composeTempRoot));
    return '';
  })();

  /**
   * Plan 一旦引用 `frontendPack`，就必须解析出「同一个」项目私有 overlay：
   * - 没有 overlay → FRONTEND_OVERLAY_MISSING（禁止静默回落 Base）；
   * - 摘要/身份不一致 → 结构化失败；
   * - 渲染进程只能给受控 id（路径由主进程按 id 推导）。
   */
  function resolvePlanCandidateOverlay(payload) {
    const plan = payload && payload.plan && typeof payload.plan === 'object' ? payload.plan : null;
    const frontendPack = plan && plan.frontendPack && plan.frontendPack.id ? plan.frontendPack : null;
    const hasOverlay = Boolean(payload && payload.candidateOverlay);
    if (!frontendPack) {
      if (hasOverlay) {
        return { error: resultError('FRONTEND_OVERLAY_MISMATCH', '候选 overlay 与 Plan 不一致：Plan 没有引用 frontendPack') };
      }
      return { required: false, resolved: null };
    }
    if (!hasOverlay) {
      return { error: resultError('FRONTEND_OVERLAY_MISSING', 'Plan 引用了候选 FrontendPack，但请求里没有候选 overlay') };
    }
    if (!userDataDir) {
      return { error: resultError('FRONTEND_OVERLAY_MISSING', '当前版本无法定位应用私有目录，已阻断候选 overlay 导出') };
    }
    const resolved = adoption.resolveExportOverlay({
      userDataDir,
      candidateOverlay: payload.candidateOverlay,
      frontendPack,
    });
    if (!resolved.ok) {
      return { error: resultError(resolved.code, resolved.message) };
    }
    return { required: true, resolved };
  }

  /** 报告里如实记录候选状态（只含 id/状态，不含路径与源码）。 */
  function candidateReportLine(resolved) {
    const candidate = resolved.candidate || {};
    const runtime = candidate.runtimeStatus || 'NOT_RUN';
    const repairs = Number.isInteger(candidate.repairs) ? candidate.repairs : 0;
    const shortDigest = typeof candidate.integrity === 'string'
      ? candidate.integrity.replace(/^sha256:/, '').slice(0, 12)
      : 'unknown';
    // B1：非 PASS 的采用必须显式标注为 partial，不能读成「验收通过」。
    const partial = candidate.partialConfirmed === true && runtime !== 'PASS' ? ' partial=confirmed' : '';
    return 'candidate: ' + candidate.candidateId + '@' + candidate.candidateVersion
      + ' static=pass acceptance=user runtime=' + runtime + partial + ' repairs=' + repairs + ' integrity=' + shortDigest;
  }

  function resolveParentToken(value) {    if (value === PREVIEW_PARENT_TOKEN) return previewParentDir;
    if (value === DEFAULT_PARENT_TOKEN) return defaultParentDir;
    return value;
  }

  function resultError(code, message, details) {
    return { ok: false, code, message, details: details || null };
  }

  async function chooseDirectory() {
    const picked = await dialog.showOpenDialog({
      title: '选择小程序工程的保存位置',
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: '选择此目录',
    });
    if (picked.canceled || !picked.filePaths[0]) return { cancelled: true };
    const resolved = path.resolve(picked.filePaths[0]);
    approvedParents.add(resolved);
    return { cancelled: false, path: resolved };
  }

  async function validate(event, payload) {
    if (payloadSize(payload) > MAX_PAYLOAD_BYTES) return resultError('PAYLOAD_TOO_LARGE', '配置内容超过 256 KB');
    if (payloadSize(payload && payload.plan) > MAX_PLAN_BYTES) return resultError('PAYLOAD_TOO_LARGE', 'Plan 超过 64 KB');
    const overlayState = resolvePlanCandidateOverlay(payload);
    if (overlayState.error) return overlayState.error;
    const role = payload && payload.role;
    const options = {
      ...(role === undefined ? {} : { role }),
      ...(overlayState.resolved
        ? { registryRoot: overlayState.resolved.overlayRoot, assetRoots: overlayState.resolved.assetRoots }
        : {}),
    };
    const result = role === undefined
      ? validateComposition(payload && payload.plan, Object.keys(options).length ? options : undefined)
      : validateComposition(payload && payload.plan, options);
    if (overlayState.resolved && overlayState.resolved.directProjectRoot) {
      return { ok: true, candidate: { ...overlayState.resolved.candidate } };
    }
    if (result && result.ok === true && overlayState.resolved) {
      return { ...result, candidate: { ...overlayState.resolved.candidate } };
    }
    return result;
  }

  async function exportProject(event, payload) {
    if (active) return resultError('EXPORT_BUSY', '已有导出任务正在运行');
    if (payloadSize(payload) > MAX_PAYLOAD_BYTES) return resultError('PAYLOAD_TOO_LARGE', '配置内容超过 256 KB');
    if (payloadSize(payload && payload.plan) > MAX_PLAN_BYTES) return resultError('PAYLOAD_TOO_LARGE', 'Plan 超过 64 KB');
    const requestedParent = resolveParentToken(payload && payload.parentDir);
    const forbiddenKeys = FORBIDDEN_MEDIA_KEYS
      .filter((key) => payload && Object.prototype.hasOwnProperty.call(payload, key));
    if (forbiddenKeys.length > 0) {
      return resultError('MEDIA_REQUEST_INVALID', '不接受渲染进程直接传入媒体内容，请传入项目内的海报资产引用');
    }
    if (typeof requestedParent !== 'string' || !requestedParent) {
      return resultError('TARGET_PARENT_MISSING', '未选择导出位置');
    }
    // 默认位置的目录如果没准备好，直接给出可操作提示，而不是含混的「未经确认」。
    if (payload && payload.parentDir === DEFAULT_PARENT_TOKEN && !defaultParentReady) {
      return resultError('TARGET_PARENT_MISSING', '这台电脑没能准备默认导出位置，请选择其他目录');
    }
    const parentDir = path.resolve(requestedParent);
    if (!approvedParents.has(parentDir)) {
      return resultError('TARGET_NOT_WRITABLE', '导出位置未经系统对话框确认');
    }

    // P5：正式导出必须与 dry-run 同源。Plan 引用候选 FrontendPack 时，
    // 这里先解析并校验项目私有 overlay；缺失/漂移直接失败，绝不静默回落 Base。
    const overlayState = resolvePlanCandidateOverlay(payload);
    if (overlayState.error) return overlayState.error;
    const resolvedCandidate = overlayState.resolved;

    // B3：有 agent-workspace 的项目，任何写盘前先校验版本身份（currentVersionId/treeDigest/
    // 指针/overlay+Registry 摘要）。不一致 → AGENT_EXPORT_IDENTITY_MISMATCH 并中止，不回落 Base。
    const identity = verifyAgentWorkspaceExport({ userDataDir, projectId: payload && payload.projectId });
    if (!identity.ok) return resultError(identity.code, identity.message);

    // C0-B：正式导出必须显式绑定门店（storeId + 业务数据版本）。
    // 缺绑定就继续，Composer 会落到共享演示店 store-demo-001，
    // 「A 店导出带上 B 店数据」这类事故就是这么来的。预览工程除外。
    // 放在候选/版本身份校验之后：那些结构化拒绝要优先报出来，别被归属问题盖住。
    if (payload && payload.parentDir !== PREVIEW_PARENT_TOKEN) {
      const boundStoreId = payload.storeId;
      if (typeof boundStoreId !== 'string' || !boundStoreId.trim()) {
        return resultError(
          'STORE_BINDING_MISSING',
          '正式导出缺少门店绑定：请先完成门店预览绑定后重试（不允许回退共享演示店）',
        );
      }
    }

    const taskId = (payload.taskId && String(payload.taskId)) || 'task-' + Date.now();
    const signal = { cancelled: false };
    active = { taskId, signal, startedAt: Date.now() };
    let lastProgressAt = 0;

    try {
      // UX0b：海报素材只按受控引用在主进程解析；缺图、越权、篡改、格式不符一律阻断本次导出。
      const posterAssetId = (payload && (payload.posterAssetId || payload.imageAssetId)) || null;
      let resolvedMedia = null;
      if (posterAssetId && !resolveMedia) {
        return resultError('MEDIA_RESOLVER_MISSING', '主进程未配置媒体解析器，已阻断本次导出');
      }
      if (resolveMedia) {
        let resolved;
        try {
          resolved = await resolveMedia({
            projectId: (payload && payload.projectId) || '',
            posterAssetId,
          });
        } catch (error) {
          return resultError('MEDIA_ASSET_READ_FAILED', '海报素材读取失败');
        }
        if (!resolved || resolved.ok === false) {
          return resultError(
            (resolved && resolved.code) || 'MEDIA_INVALID',
            (resolved && resolved.message) || '海报素材校验失败',
          );
        }
        resolvedMedia = resolved;
      }
      const media = resolvedMedia && resolvedMedia.media ? resolvedMedia.media : undefined;
      const poster = resolvedMedia ? (resolvedMedia.poster || { included: Boolean(media) }) : null;

      const directCandidateExport = Boolean(resolvedCandidate && resolvedCandidate.directProjectRoot);
      const composeOnce = () => directCandidateExport
        ? copyDirectCandidate(
          resolvedCandidate.directProjectRoot,
          parentDir,
          payload.projectName,
          resolvedCandidate.candidate.integrity,
        )
        : compose({
        plan: payload.plan,
        parentDir,
        projectName: payload.projectName,
        mode: payload.mode,
        storeId: payload.storeId,
        backendVersions: payload.backendVersions,
        ...(payload.role === undefined ? {} : { role: payload.role }),
        ...(media ? { media } : {}),
        // 候选 overlay：同一份私有 Registry（只读）+ 报告里的 candidate 状态。
        ...(resolvedCandidate
          ? {
            registryRoot: resolvedCandidate.overlayRoot,
            assetRoots: resolvedCandidate.assetRoots,
            unresolved: [candidateReportLine(resolvedCandidate)],
          }
          : {}),
        signal,
        onProgress: (progress) => {
          const now = Date.now();
          if (now - lastProgressAt < 200 && progress.fileIndex !== progress.fileTotal) return;
          lastProgressAt = now;
          try {
            event.sender.send('composer:progress', { taskId, ...progress });
          } catch (error) {
            /* 窗口已关闭时忽略进度发送失败 */
          }
        },
      });

      // COMMIT_FAILED = staging 目录改名被系统拒绝（杀软/索引器短暂占用）。
      // 实测同一位置在同一台机器上会随机成功/失败，所以按递增间隔整段重试；
      // 这里不放松任何校验，只是把「偶发」和「真的不行」区分开。
      let result = await composeOnce();
      for (const delay of commitRetryDelays) {
        if (!result || result.ok === true || result.code !== 'COMMIT_FAILED' || signal.cancelled) break;
        console.warn('[composer] COMMIT_FAILED，' + delay + 'ms 后整段重试');
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (signal.cancelled) break;
        result = await composeOnce();
      }
      if (result && result.ok !== true && result.code === 'COMMIT_FAILED') {
        // 主进程里 staging 目录改名被系统拒绝（本机 Electron 主进程对目录改名
        // 存在 EPERM 的已知环境问题，同目录下 node 进程正常）。此时交给 node
        // 子进程跑同一个 Composer CLI：校验、门禁、产物都与主进程路径一致，
        // 只是换了一个能拿到目录改名权限的进程。
        // 候选 overlay 不走这条兜底：CLI 没有 overlay 参数，回落会变成 Base 冒充候选。
        // 海报素材可以走：字节由主进程落进子进程临时目录，再由 Composer 的 --media 重新校验。
        if (enableCommitFallback && !resolvedCandidate) {
          console.warn('[composer] 主进程提交失败，改用 node 子进程重跑 Composer' + (media ? '（带海报素材）' : ''));
          const fallback = await runComposeInNode({
            plan: payload.plan,
            parentDir,
            projectName: payload.projectName,
            mode: payload.mode,
            storeId: payload.storeId,
            backendVersions: payload.backendVersions,
            role: payload.role,
            ...(media ? { media } : {}),
          });
          if (fallback && fallback.ok) {
            console.warn('[composer] node 子进程导出成功 path=' + fallback.outputPath);
            result = fallback;
          } else {
            console.warn('[composer] node 子进程导出仍失败 code=' + (fallback && fallback.code));
            result = fallback || result;
          }
        } else {
          console.warn('[composer] 多次重试仍 COMMIT_FAILED，请换一个导出位置');
        }
      }
      if (result && result.ok) {
        // 候选导出：产物必须真的带上同一个 FrontendPack（config/wxss/report 三处同源），
        // 否则宁可如实失败，也不把 Base 页面当成候选交付。
        // 直接代码候选没有 FrontendPack 标记（那套是 DSL 时代的产物）：它的同源校验
        // 由 copyDirectCandidate 用「树摘要必须与采用时一致」完成，这里不再按旧标记检查。
        if (resolvedCandidate && !directCandidateExport) {
          const consistency = inspectOutput(result.outputPath, {
            candidate: {
              candidateId: resolvedCandidate.candidate.candidateId,
              candidateVersion: resolvedCandidate.candidate.candidateVersion,
            },
          });
          if (!consistency.ok) {
            console.warn('[composer] 候选产物一致性未通过 code=' + consistency.code);
            return resultError(
              'FRONTEND_OUTPUT_INCONSISTENT',
              '导出产物与候选 overlay 不一致，已阻止交付：' + (consistency.message || consistency.code),
              { outputPath: result.outputPath, problems: consistency.problems.slice(0, 5) },
            );
          }
        }
        exportedOutputs.add(result.outputPath);
        if (directCandidateExport) directOutputs.add(result.outputPath);
        // 海报结论来自主进程实际解析结果，不由渲染进程声称。
        const withPoster = poster === null ? result : { ...result, poster };
        return resolvedCandidate
          ? { ...withPoster, candidate: { ...resolvedCandidate.candidate } }
          : withPoster;
      }
      return result;
    } finally {
      active = null;
    }
  }

  async function cancel() {
    if (!active) return { ok: false, code: 'NO_ACTIVE_TASK', message: '当前没有可取消的导出任务' };
    active.signal.cancelled = true;
    return { ok: true, taskId: active.taskId };
  }

  /**
   * 只读目标预检：判断 parentDir + projectName 是否已存在同名工程。
   *
   * 约束：
   * - 不创建父目录、目标目录、staging、probe 或报告，不调用 compose。
   * - 名称清洗与 Composer 使用同一实现，避免两处规则不一致。
   * - 冲突用 exists 表达，不混同于 IPC 传输失败。
   */
  async function preflightTarget(event, payload) {
    if (payloadSize(payload) > MAX_PAYLOAD_BYTES) {
      return resultError('PAYLOAD_TOO_LARGE', '配置内容超过 256 KB');
    }
    if (!payload || typeof payload.parentDir !== 'string' || !payload.parentDir.trim()) {
      return resultError('TARGET_PARENT_MISSING', '未选择导出位置');
    }
    let parentDir;
    try {
      parentDir = path.resolve(resolveParentToken(payload.parentDir) || '');
    } catch (error) {
      return resultError('TARGET_PATH_INVALID', '导出位置路径不合法');
    }

    let stat;
    try {
      stat = fs.statSync(parentDir);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return resultError('TARGET_PARENT_MISSING', '导出位置不存在，请重新选择目录');
      }
      return resultError('TARGET_CHECK_FAILED', '无法检查导出位置：' + (error.code || error.message));
    }
    if (!stat.isDirectory()) {
      return resultError('TARGET_PARENT_MISSING', '导出位置不是目录，请重新选择');
    }

    const projectName = sanitizeProjectName(payload.projectName);
    const finalPath = path.join(parentDir, projectName);
    const relative = path.relative(parentDir, finalPath);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      return resultError('TARGET_PATH_INVALID', '项目名非法，不能跳出导出位置');
    }

    let exists;
    try {
      exists = fs.existsSync(finalPath);
    } catch (error) {
      return resultError('TARGET_CHECK_FAILED', '无法检查目标目录：' + (error.code || error.message));
    }

    return {
      ok: true,
      exists: Boolean(exists),
      projectName,
      suggestedName: exists ? suggestName(parentDir, projectName) : null,
    };
  }

  async function readReport(event, payload) {
    const outputPath = payload && payload.outputPath ? path.resolve(payload.outputPath) : '';
    if (!outputPath || !exportedOutputs.has(outputPath)) {
      return resultError('TARGET_NOT_WRITABLE', '只能读取本次已导出的工程');
    }
    const reportFile = path.join(outputPath, 'generation-report.json');
    const lockFile = path.join(outputPath, 'composition.lock.json');
    if (!fs.existsSync(reportFile)) return resultError('REPORT_MISSING', '未找到生成报告');
    try {
      return {
        ok: true,
        report: JSON.parse(fs.readFileSync(reportFile, 'utf8')),
        lock: fs.existsSync(lockFile) ? JSON.parse(fs.readFileSync(lockFile, 'utf8')) : null,
      };
    } catch (error) {
      return resultError('REPORT_INVALID', '生成报告无法解析：' + error.message);
    }
  }

  /**
   * AppID 后置写入：只允许本次会话导出的工程，改写后按清单口径回填 lock/report。
   * 真正的回滚与 A1–A8 自检在 appid-postprocess.cjs 内完成。
   *
   * 直接代码候选产物例外：它没有 lock/生成报告，**没有摘要可回填**，走
   * `applyAppidToDirectProduct`（只改 project.config.json + 重算候选树摘要 + 落侧车），
   * 不再按 Composer 清单口径硬套。两条口径的分叉只在这里发生。
   */
  async function applyAppidHandler(event, payload) {
    const outputPath = payload && payload.outputPath ? path.resolve(payload.outputPath) : '';
    if (!outputPath || !exportedOutputs.has(outputPath)) {
      return resultError('TARGET_NOT_WRITABLE', '只能写入本次已导出的工程');
    }
    const appid = payload && typeof payload.appid === 'string' ? payload.appid.trim().toLowerCase() : '';
    if (!/^wx[0-9a-f]{16}$/.test(appid)) {
      return resultError('APPID_INVALID', 'AppID 格式不正确（wx + 16 位十六进制）');
    }
    try {
      const result = directOutputs.has(outputPath)
        ? applyAppidToDirectProduct({ outputPath, appid })
        : applyAppid({ outputPath, appid });
      return { ok: true, ...result };
    } catch (error) {
      return resultError(error.code || 'APPID_WRITE_FAILED', error.message || 'AppID 写入失败', error.details);
    }
  }

  /**
   * P5c：界面要能在导出前把目标位置显示给用户。
   * 只回路径（不含任何写盘动作），权限边界仍是「主进程已批准的父目录」。
   */
  async function defaultTarget() {
    if (!defaultParentDir || !defaultParentReady) {
      return resultError(
        'TARGET_PARENT_MISSING',
        '这台电脑没能准备默认导出位置，请点「选择其他目录」自己指定一个',
      );
    }
    return { ok: true, path: defaultParentDir, token: DEFAULT_PARENT_TOKEN };
  }

  return {
    approvedParents,
    exportedOutputs,
    getActive: () => active,
    handlers: {
      'composer:choose-directory': chooseDirectory,
      'composer:default-target': defaultTarget,
      'composer:validate': validate,
      'composer:preflight-target': preflightTarget,
      'composer:export': exportProject,
      'composer:cancel': cancel,
      'composer:read-report': readReport,
      'composer:apply-appid': applyAppidHandler,
    },
  };
}

function registerComposerIpc(ipcMain, options) {
  const created = createComposerIpc(options);
  Object.entries(created.handlers).forEach(([channel, handler]) => {
    ipcMain.handle(channel, async (event, payload) => {
      if (!isTrustedSender(event)) {
        return { ok: false, code: 'UNTRUSTED_SENDER', message: '请求来源不受信任' };
      }
      return handler(event, payload);
    });
  });
  return created;
}

module.exports = {
  createComposerIpc,
  registerComposerIpc,
  isTrustedSender,
  verifyAgentWorkspaceExport,
  MAX_PAYLOAD_BYTES,
  MAX_PLAN_BYTES,
  FORBIDDEN_MEDIA_KEYS,
};