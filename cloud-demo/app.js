'use strict';

/**
 * 轻量云端 Demo：无框架、无构建、无第三方依赖。
 *
 * 安全边界：
 * - 只在 sessionStorage 保存会话 token（关闭标签页即失效），不保存访问码；
 * - 所有渲染走 textContent，不拼接 HTML；
 * - 页面不接触任何模型/存储密钥，只调用同源 /api/v1/cloud-export/*；
 * - 状态只信服务端响应：没有本地伪造进度，也不把「ZIP 下载成功」说成微信运行时成功。
 */

const API_BASE = '/api/v1/cloud-export';
const SPEC_COVERS = ['projectId', 'projectRevision', 'sourceKind', 'store', 'template', 'media', 'appid', 'runtime'];
const TERMINAL_STATES = new Set(['succeeded', 'failed', 'cancelled']);
const ACTIVE_STATES = new Set(['queued', 'running', 'reconciling']);
const STATE_LABELS = {
  queued: '已提交（排队）',
  running: '生成中',
  reconciling: '校验中',
  succeeded: '成功',
  failed: '失败',
  cancelled: '已取消',
};

const state = {
  meta: null,
  token: null,
  projects: [],
  project: null,
  jobId: null,
  job: null,
  commandId: null,
  generation: 0,
  pollTimer: null,
  submitting: false,
};

const el = (id) => document.getElementById(id);
const setText = (id, text) => {
  const node = el(id);
  if (node) node.textContent = text == null ? '' : String(text);
};
const show = (id, visible) => {
  const node = el(id);
  if (node) node.hidden = !visible;
};

function randomId(prefix) {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return `${prefix}-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/* ------------------------------- 摘要计算 ------------------------------- */

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

function pickSpecSubset(request) {
  const subset = {};
  for (const key of SPEC_COVERS) {
    if (request[key] !== undefined) subset[key] = request[key];
  }
  return subset;
}

async function sha256HexOfBuffer(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function computeSpecDigest(request) {
  const text = canonicalJson(pickSpecSubset(request));
  return `sha256:${await sha256HexOfBuffer(new TextEncoder().encode(text))}`;
}

/** 只读 ZIP 中央目录尾部的条目数（不解压，不信任服务端 fileCount）。 */
function countZipEntries(buffer) {
  const view = new DataView(buffer);
  const minOffset = Math.max(0, view.byteLength - 65557);
  for (let offset = view.byteLength - 22; offset >= minOffset; offset -= 1) {
    if (view.getUint32(offset, true) !== 0x06054b50) continue;
    const total = view.getUint16(offset + 10, true);
    return total === 0xffff ? null : total;
  }
  return null;
}

/* --------------------------------- 网络 --------------------------------- */

async function api(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const response = await fetch(`${API_BASE}${path}`, { ...options, headers });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { code: 'NON_JSON_RESPONSE', message: text.slice(0, 200) };
  }
  if (!response.ok) {
    if (response.status === 401 && state.token) {
      clearSession();
      setLoginError('会话已过期，请重新输入演示访问码。');
    }
    const error = new Error((body && body.message) || `HTTP ${response.status}`);
    error.code = (body && body.code) || `HTTP_${response.status}`;
    error.status = response.status;
    error.details = body && body.details;
    throw error;
  }
  return body;
}

function formatError(error) {
  const details = error && error.details ? `\n${JSON.stringify(error.details)}` : '';
  return `${error.code || 'ERROR'}: ${error.message || error}${details}`;
}

/* --------------------------------- 渲染 --------------------------------- */

function renderMeta() {
  if (!state.meta) return;
  setText('build-sha', `build: ${state.meta.buildSha}`);
  const pill = el('profile-pill');
  pill.textContent = `profile: ${state.meta.profile} · ${state.meta.generationMode}`;
  pill.className = 'pill';
  setText('generation-notice', state.meta.generationNotice || '');
  if (!state.meta.demoLoginEnabled) {
    el('login-button').disabled = true;
    setLoginError('当前部署未开启演示登录（CLOUD_DEMO_LOGIN_ENABLED=false）。');
  }
  renderSpecSummary();
}

function renderSpecSummary() {
  const spec = state.meta && state.meta.demoSpec;
  const list = el('spec-summary');
  if (!list || !spec) return;
  list.textContent = '';
  const rows = [
    ['模板', `${spec.template.templateId}@${spec.template.templateVersion}`],
    ['recipe', `${spec.template.recipeId}（${spec.template.recipeDigest.slice(0, 19)}…）`],
    ['门店', `${spec.store.storeId} / config v${spec.store.storeConfigVersion} / catalog v${spec.store.catalogVersion}`],
    ['运行时', `${spec.runtime.environment} · ${spec.runtime.apiBaseUrl}`],
    ['plan 摘要', `${spec.template.compositionPlanDigest.slice(0, 23)}…`],
  ];
  for (const [key, value] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = key;
    const dd = document.createElement('dd');
    dd.className = 'mono';
    dd.textContent = value;
    list.append(dt, dd);
  }
}

function renderProject() {
  const project = state.project;
  setText('project-meta', project ? `projectId: ${project.projectId} · storeId: ${project.storeId}` : '尚未选择项目');
  el('submit-button').disabled = !project || state.submitting;
  el('resubmit-button').hidden = !(project && state.commandId);
}

function stateClass(value) {
  if (value === 'succeeded') return 'pill ok';
  if (value === 'failed' || value === 'cancelled') return 'pill bad';
  if (ACTIVE_STATES.has(value)) return 'pill warn';
  return 'pill';
}

function renderJob() {
  const job = state.job;
  show('job-card', Boolean(job || state.jobId));
  if (!job) {
    setText('job-state', state.jobId ? '加载中…' : '-');
    el('job-state').className = 'pill';
    return;
  }
  const statePill = el('job-state');
  statePill.textContent = STATE_LABELS[job.state] || job.state;
  statePill.className = stateClass(job.state);
  setText('job-project', job.projectId);
  setText('job-id', job.jobId);
  setText('job-command', job.commandId);
  setText('job-progress', `${job.progress ? job.progress.stage : '-'} · ${job.progress ? job.progress.percent : 0}%`);
  setText('job-updated', job.updatedAt);

  show('job-error', Boolean(job.error));
  if (job.error) {
    setText('job-error', `${job.error.code}: ${job.error.message}${job.error.retryable ? '（可重试）' : ''}`);
  }

  const hasArtifact = Boolean(job.artifactId);
  show('artifact-block', hasArtifact);
  if (hasArtifact) {
    const meta = el('artifact-meta');
    meta.textContent = '';
    const rows = [
      ['artifactId', job.artifactId],
      ['文件数', job.fileCount],
      ['字节数', job.bytes],
      ['zipSha256', job.zipSha256],
      ['treeSha256', job.treeSha256],
      ['storageKind', job.storageKind],
      ['产物状态', job.artifactState],
    ];
    for (const [key, value] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = key;
      const dd = document.createElement('dd');
      dd.className = 'mono';
      dd.textContent = value == null ? '-' : String(value);
      meta.append(dt, dd);
    }
  }

  const active = ACTIVE_STATES.has(job.state);
  el('submit-button').disabled = active || !state.project || state.submitting;
  el('resubmit-button').disabled = active || state.submitting;
  if (active) {
    setText('job-hint', 'Worker 正在处理：页面每 1.5s 读取一次服务端状态，不生成假进度。');
  } else if (job.state === 'succeeded') {
    setText('job-hint', '任务已完成。请下载 ZIP 并做独立复验；这不等于微信运行时验收。');
  } else if (job.state === 'failed') {
    setText('job-hint', '任务失败：错误码与原因来自服务端记录。可修正配置后重新提交。');
  } else if (job.state === 'cancelled') {
    setText('job-hint', '任务已取消，不会继续生成产物。');
  } else {
    setText('job-hint', '提交后由真实 Worker 领取任务。');
  }
}

function renderVerify(result) {
  show('verify-result', true);
  setText('verify-summary', result.ok ? '独立复验通过：摘要与文件数一致。' : `独立复验失败：${result.code}`);
  const list = el('verify-checks');
  list.textContent = '';
  for (const check of result.checks || []) {
    const item = document.createElement('li');
    item.className = check.ok ? 'ok' : 'bad';
    item.textContent = `${check.id}: ${check.ok ? '通过' : '失败'}`;
    list.appendChild(item);
  }
}

/* --------------------------------- 会话 --------------------------------- */

function setLoginError(message) {
  const node = el('login-error');
  if (!node) return;
  node.textContent = message || '';
  node.hidden = !message;
}

function clearSession() {
  state.token = null;
  sessionStorage.removeItem('cloudDemoToken');
  stopPolling();
  state.generation += 1;
  state.projects = [];
  state.project = null;
  state.jobId = null;
  state.job = null;
  state.commandId = null;
  show('app-view', false);
  show('login-view', true);
  const input = el('access-code');
  if (input) input.value = '';
}

async function enterApp() {
  show('login-view', false);
  show('app-view', true);
  setLoginError('');
  await loadProjects();
}

async function login(accessCode) {
  const result = await api('/demo/login', {
    method: 'POST',
    body: JSON.stringify({ accessCode }),
  });
  state.token = result.token;
  sessionStorage.setItem('cloudDemoToken', result.token);
  const input = el('access-code');
  if (input) input.value = '';
  await enterApp();
}

async function logout() {
  clearSession();
  setLoginError('已退出演示账号。');
}

/* --------------------------------- 项目 --------------------------------- */

async function loadProjects(preferredId) {
  const result = await api('/projects');
  state.projects = Array.isArray(result.projects) ? result.projects : [];
  const select = el('project-select');
  select.textContent = '';
  for (const project of state.projects) {
    const option = document.createElement('option');
    option.value = project.projectId;
    option.textContent = `${project.name} · ${project.projectId}`;
    select.appendChild(option);
  }
  const remembered = preferredId || localStorage.getItem('cloudDemoProjectId');
  const chosen = state.projects.find((project) => project.projectId === remembered) || state.projects[0] || null;
  if (chosen) {
    select.value = chosen.projectId;
    selectProject(chosen.projectId);
  } else {
    state.project = null;
    renderProject();
    renderJob();
  }
}

function selectProject(projectId) {
  state.generation += 1; // 切项目/切账号后，旧请求的响应一律丢弃
  stopPolling();
  state.project = state.projects.find((project) => project.projectId === projectId) || null;
  state.job = null;
  state.jobId = null;
  state.commandId = null;
  if (state.project) localStorage.setItem('cloudDemoProjectId', state.project.projectId);
  renderProject();
  const rememberedJob = state.project ? localStorage.getItem(`cloudDemoJob:${state.project.projectId}`) : null;
  if (rememberedJob) {
    state.jobId = rememberedJob;
    startPolling();
  } else {
    renderJob();
  }
}

async function createProject(name) {
  const result = await api('/projects', {
    method: 'POST',
    body: JSON.stringify({ name, storeId: state.meta.demoSpec.store.storeId }),
  });
  await loadProjects(result.projectId);
}

/* --------------------------------- 任务 --------------------------------- */

async function submitJob(reuseCommand) {
  if (!state.project || state.submitting) return;
  state.submitting = true;
  show('submit-error', false);
  el('submit-button').disabled = true;
  el('resubmit-button').disabled = true;
  try {
    const spec = state.meta.demoSpec;
    const commandId = reuseCommand && state.commandId ? state.commandId : randomId('cmd');
    const request = {
      ...spec,
      requestId: randomId('req'),
      commandId,
      projectId: state.project.projectId,
    };
    request.specDigest = await computeSpecDigest(request);
    const result = await api('/jobs', { method: 'POST', body: JSON.stringify(request) });
    state.commandId = commandId;
    state.jobId = result.jobId;
    state.job = result;
    localStorage.setItem(`cloudDemoJob:${state.project.projectId}`, result.jobId);
    renderProject();
    renderJob();
    if (result.reusedJob) {
      setText('job-hint', '服务端识别为同一 commandId 的重放：复用已有任务，没有新建。');
    }
    startPolling();
  } catch (error) {
    const node = el('submit-error');
    node.textContent = formatError(error);
    node.hidden = false;
  } finally {
    state.submitting = false;
    renderProject();
  }
}

function stopPolling() {
  if (state.pollTimer) clearTimeout(state.pollTimer);
  state.pollTimer = null;
}

function startPolling() {
  stopPolling();
  const generation = state.generation;
  const tick = async () => {
    if (generation !== state.generation || !state.jobId) return;
    try {
      const job = await api(`/jobs/${state.jobId}`);
      if (generation !== state.generation) return; // 过期响应：项目/账号已切换
      state.job = job;
      renderJob();
      if (!TERMINAL_STATES.has(job.state)) {
        state.pollTimer = setTimeout(tick, 1500);
      } else {
        state.pollTimer = null;
      }
    } catch (error) {
      if (generation !== state.generation) return;
      setText('job-hint', `读取任务失败：${formatError(error)}`);
      state.pollTimer = setTimeout(tick, 3000);
    }
  };
  void tick();
}

/* --------------------------------- 产物 --------------------------------- */

async function downloadArtifact() {
  if (!state.job || !state.job.jobId) return;
  const node = el('download-result');
  node.hidden = false;
  node.textContent = '正在下载并计算 SHA-256…';
  try {
    const response = await fetch(`${API_BASE}/jobs/${state.job.jobId}/artifact`, {
      headers: { Authorization: `Bearer ${state.token}` },
    });
    if (!response.ok) {
      const text = await response.text();
      let body = {};
      try {
        body = JSON.parse(text);
      } catch {
        body = { code: `HTTP_${response.status}`, message: text.slice(0, 160) };
      }
      throw Object.assign(new Error(body.message || '下载失败'), { code: body.code });
    }
    const blob = await response.blob();
    const buffer = await blob.arrayBuffer();
    const actualSha = await sha256HexOfBuffer(buffer);
    const expectedSha = state.job.zipSha256;
    const actualCount = countZipEntries(buffer);
    const expectedCount = state.job.fileCount;
    const shaOk = actualSha === expectedSha;
    // fileCount 是规范化树文件数（不含 cloud-export.binding.json），ZIP 条目数通常多 1。
    const countOk = actualCount === null || actualCount === expectedCount || actualCount === expectedCount + 1;
    node.textContent = [
      `下载完成：${blob.size} bytes`,
      `zipSha256 ${shaOk ? '一致' : '不一致'}`,
      `本地重算 ${actualSha}`,
      `服务端记录 ${expectedSha}`,
      `ZIP 条目数 ${actualCount === null ? '未解析（ZIP64）' : actualCount} / 树文件数 ${expectedCount}（ZIP 额外含绑定清单）`,
      shaOk && countOk ? '客户端校验通过。' : '客户端校验失败：请勿把该产物当作有效交付。',
    ].join('\n');
    node.className = shaOk && countOk ? 'muted' : 'error';
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${state.job.jobId}.zip`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } catch (error) {
    node.className = 'error';
    node.textContent = formatError(error);
  }
}

async function verifyArtifact() {
  if (!state.job || !state.job.jobId) return;
  try {
    const result = await api(`/jobs/${state.job.jobId}/verify`);
    renderVerify(result);
  } catch (error) {
    show('verify-result', true);
    setText('verify-summary', formatError(error));
    el('verify-checks').textContent = '';
  }
}

/* --------------------------------- 绑定 --------------------------------- */

function bind() {
  el('login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = el('login-button');
    button.disabled = true;
    setLoginError('');
    try {
      await login(el('access-code').value.trim());
    } catch (error) {
      setLoginError(formatError(error));
    } finally {
      button.disabled = state.meta ? !state.meta.demoLoginEnabled : false;
    }
  });

  el('logout-button').addEventListener('click', () => void logout());
  el('project-select').addEventListener('change', (event) => selectProject(event.target.value));
  el('refresh-projects').addEventListener('click', () => void loadProjects(state.project ? state.project.projectId : null));
  el('create-project-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = el('project-name');
    const name = input.value.trim();
    if (!name) return;
    try {
      await createProject(name);
      input.value = '';
    } catch (error) {
      const node = el('submit-error');
      node.textContent = formatError(error);
      node.hidden = false;
    }
  });
  el('submit-button').addEventListener('click', () => void submitJob(false));
  el('resubmit-button').addEventListener('click', () => void submitJob(true));
  el('download-button').addEventListener('click', () => void downloadArtifact());
  el('verify-button').addEventListener('click', () => void verifyArtifact());
}

async function boot() {
  bind();
  try {
    state.meta = await api('/meta');
    renderMeta();
  } catch (error) {
    setLoginError(`无法读取服务元信息：${formatError(error)}`);
    return;
  }
  const saved = sessionStorage.getItem('cloudDemoToken');
  if (saved) {
    state.token = saved;
    try {
      await enterApp();
    } catch {
      clearSession();
      setLoginError('保存的会话已失效，请重新登录。');
    }
  }
}

void boot();
