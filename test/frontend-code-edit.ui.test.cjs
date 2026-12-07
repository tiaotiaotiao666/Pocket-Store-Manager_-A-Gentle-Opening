'use strict';

/**
 * T4：「AI 直接改代码（实验）」界面接线测试。
 *
 * 与既有 P4/P5/P6 测试同一手法：只读源码 + 纯函数调用，不渲染 React、不联网、不启动 Electron。
 * 覆盖：
 * 1) 入口可见 + 可读名称 + 默认关闭；
 * 2) 默认关闭时既有 DSL 判断与文案不变（既有采用门槛原样保留）；
 * 3) 只经既有 preload 语义 API 调 code-loop，payload 严格 8 键白名单；
 * 4) 过程卡只按真实事件渲染（无数据 = NOT_RUN，绝无伪造 PASS）；
 * 5) 未 PASS 时采用被禁用并给人话原因；PASS 后沿用既有采用按钮；
 * 6) 过程卡与持久化摘要不含源码/base64/prompt/密钥/绝对路径。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const APP_PATH = path.join(REPO, 'src', 'App.jsx');
const STAGE_PATH = path.join(REPO, 'src', 'components', 'screenRef', 'FrontendReconstructStage.jsx');
const PANEL_PATH = path.join(REPO, 'src', 'components', 'screenRef', 'FrontendCandidatePanel.jsx');
const CONTRACT_PATH = path.join(REPO, 'contracts', 'frontend-code-edit.v1.json');

/**
 * 主进程 `frontend:run-code-loop` 的入参白名单（t26 起 9 键，含 mode；多一个键主进程会整单拒收）。
 */
const PAYLOAD_KEYS = ['projectId', 'runId', 'attempt', 'mode', 'targetPages', 'image', 'instructions', 'maxRounds', 'wallClockMs'];

const PERSISTED_KEYS = [
  'attempt', 'code', 'elapsedMs', 'maxRounds', 'mode', 'rounds', 'runId', 'status', 'steps', 'turns', 'updatedAt',
];

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

async function loadSession() {
  return import('../src/domain/frontendReconstructSession.mjs');
}

test('T4-1 轮次默认值/上限与 frontend-code-edit.v1 契约同源，不是第二份权威', async () => {
  const session = await loadSession();
  const contract = JSON.parse(read(CONTRACT_PATH));
  assert.equal(session.FRONTEND_CODE_EDIT_ROUNDS.default, contract.limits.roundsDefault, '默认轮次必须与契约一致');
  assert.equal(session.FRONTEND_CODE_EDIT_ROUNDS.limit, contract.limits.roundsLimit, '轮次上限必须与契约一致');
});

test('T4-2 入口在参考图重构阶段可见：有可读名称与稳定 id（T8 起是主流程按钮）', () => {
  const stage = read(STAGE_PATH);
  assert.match(stage, /export function CodeEditExperimentCard/, '入口/过程卡必须定义在参考图重构阶段文件里');
  assert.match(stage, /export function useCodeEditExperiment/, '状态机必须与阶段文件同源');
  assert.match(stage, /id="frontend-code-edit-card"/);
  assert.match(stage, /aria-label="用 AI 重构前端（实验）过程卡"/);
  assert.match(stage, /role="region"/);
  assert.match(stage, /id="frontend-code-edit-start"/);
  assert.match(stage, /aria-label="用 AI 重构前端（实验）"/);
  // T8：单按钮流程 —— 不再有「先勾选启用实验模式」的开关。
  assert.doesNotMatch(stage, /id="frontend-code-edit-mode"/, '单按钮流程里不应该再有启用开关');
  // 2026-12-07 用户要求加了「只预览结果」勾选框（id=frontend-code-edit-preview-only），
  // 它不是「启用实验模式」开关：主流程仍然常开，这个只决定跑不跑后续校验。
  // 因此这里改为：除预览框之外不得有其它勾选框。
  const checkboxes = [...stage.matchAll(/<input[^>]*type="checkbox"[^>]*>/g)].map((match) => match[0]);
  const nonPreview = checkboxes.filter((tag) => !/id="frontend-code-edit-preview-only"/.test(tag));
  assert.deepEqual(nonPreview, [], '除「只预览结果」外不得有其它勾选框：' + JSON.stringify(nonPreview));

  const panel = read(PANEL_PATH);
  assert.match(panel, /import \{ CodeEditExperimentCard, useCodeEditExperiment \} from '\.\/FrontendReconstructStage\.jsx';/);
  assert.match(panel, /<CodeEditExperimentCard/, '候选面板必须承载这个入口');
  // 主流程常开：能不能真跑由桥梁可用性与项目身份决定，不再有第二个开关。
  assert.match(panel, /enabled: true,/);

  // 同屏控件名与 id 都不能重复（否则 agent:click 会 AMBIGUOUS_TARGET）。
  const combined = panel + stage;
  const ids = [...combined.matchAll(/id="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length, 'id 不能重复：' + ids.join(','));
  const labels = [...combined.matchAll(/aria-label="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(labels).size, labels.length, 'aria-label 不能重复：' + labels.join(','));
});

test('T4-3 默认关闭时既有 DSL 门槛与文案一字不改', () => {
  const panel = read(PANEL_PATH);
  // 既有采用门槛必须原样保留（实验只是「再或一个条件」）。
  assert.match(panel, /const adoptDisabled = !safe\.canAdopt \|\| \(needsPartialConfirm && !partialConfirmed\);/);
  // 2026-12-07：预览模式（isPreviewResult）例外放行采用（走 partialConfirmed），
  // 非预览时仍然是「没 PASS 就禁用」。
  assert.match(panel, /const codeEditBlocksAdopt = !isPreviewResult && codeEditAttempted && codeEdit\.view\.canAdopt !== true;/);
  // 既有按钮、文案、id、回调都不动。
  assert.match(panel, /id="frontend-adopt-button"/);
  assert.match(panel, /采用候选 · 按这个骨架继续制作/);
  // 2026-12-07：预览模式（isPreviewResult）采用时直接传 partialConfirmed=true
  // （用户已在预览勾选框里显式确认过「知道没跑微信验证」）；非预览仍走原逻辑。
  assert.match(panel, /if \(typeof onAdopt === 'function'\) onAdopt\(isPreviewResult \? true : \(needsPartialConfirm \? partialConfirmed : false\)\);/);
  assert.match(panel, /id="frontend-discard-button"/);
  assert.match(panel, /id="frontend-verify-button"/);
  assert.match(panel, /id="frontend-build-button"/);
  assert.match(panel, /id="frontend-analyze-button"/);
  // 面板不得自己造成功状态：没有本地 PASS 赋值、没有本地 canAdopt 放行。
  assert.doesNotMatch(panel, /status:\s*'PASS'/);
  assert.doesNotMatch(panel, /canAdopt:\s*true/);
});

test('T4-4 只经既有 preload 语义 API 调 code-loop：payload 严格白名单，通道缺失先探测', async () => {
  const stage = read(STAGE_PATH);
  assert.match(stage, /export function resolveCodeEditBridge/);
  assert.match(stage, /typeof source\.runCodeLoop === 'function'/);
  assert.match(stage, /typeof source\.cancelFrontendRun === 'function'/);
  assert.match(stage, /typeof source\.onFrontendProgress === 'function'/);
  assert.match(stage, /window\.smartStore\.isDesktop === true/, '只认桌面桥，不在浏览器里假装能跑');
  // 渲染进程拿不到 channel 字符串、ipcRenderer 或 Node 内置模块。
  assert.doesNotMatch(stage, /ipcRenderer/);
  assert.doesNotMatch(stage, /frontend:run-code-loop/);
  assert.doesNotMatch(stage, /require\(/);
  assert.doesNotMatch(stage, /node:fs|child_process/);
  // 必须先探测通道可用性（缺通道 → 结构化失败），再谈发 IPC。
  const guard = stage.indexOf('if (!bridge.available)');
  const startCall = stage.indexOf('await bridge.start(built.payload)');
  assert.ok(guard > 0, '必须有 bridge.available 探测分支');
  assert.ok(startCall > guard, '探测必须先于 IPC 调用');

  const session = await loadSession();
  const built = session.normalizeCodeEditStartPayload({
    projectId: 'p_abc12345',
    runId: 'frun-code-1',
    attempt: 2,
    targetPages: ['home', 'menu'],
    instructions: '把首屏改成竖向渐变',
    maxRounds: 9,
    // 下面这些都不属于 payload 白名单：必须被丢掉，绝不能发给主进程。
    dataBase64: 'AAAA',
    content: '<view>{{x}}</view>',
    absolutePath: 'C:/Users/me/x.wxml',
    evidenceDir: '/tmp/evidence',
    prompt: '完整提示词',
  });
  assert.equal(built.ok, true);
  assert.deepEqual(Object.keys(built.payload).filter((key) => !PAYLOAD_KEYS.includes(key)), [], 'payload 出现白名单外的键');
  assert.equal(built.payload.maxRounds, session.FRONTEND_CODE_EDIT_ROUNDS.limit, '越界轮次收敛到契约上限');
  assert.equal(built.payload.attempt, 2);
  assert.deepEqual(built.payload.targetPages, ['home', 'menu']);
  ['dataBase64', 'content', 'absolutePath', 'evidenceDir', 'prompt'].forEach((key) => {
    assert.equal(built.payload[key], undefined, 'payload 不得包含 ' + key);
  });

  // 参考图只按 {mediaType,dataBase64,bytes} 形状透传；其余字段一律不进 payload。
  const withImage = session.normalizeCodeEditStartPayload({
    projectId: 'p_abc12345',
    runId: 'frun-code-1',
    attempt: 1,
    targetPages: ['home'],
    image: { mediaType: 'image/png', dataBase64: 'aGVsbG8=', bytes: 5, previewUrl: 'data:image/png;base64,aGVsbG8=' },
  });
  assert.equal(withImage.ok, true);
  assert.deepEqual(Object.keys(withImage.payload.image).sort(), ['bytes', 'dataBase64', 'mediaType']);

  // 参考图由宿主显式注入：面板只透传 `codeEditSource.image`，不会从 previewUrl 反推正文。
  const panel = read(PANEL_PATH);
  assert.match(panel, /image: codeEditSource\.image \|\| null,/);
  assert.doesNotMatch(panel, /previewUrl/, '面板不得从预览 data URL 反推图片正文');
  assert.match(stage, /image = null,/);

  // 缺身份 / 缺目标页：直接失败并给人话原因，绝不发一个猜的 payload。
  const noIdentity = session.normalizeCodeEditStartPayload({ targetPages: ['home'] });
  assert.equal(noIdentity.ok, false);
  assert.equal(noIdentity.code, 'IDENTITY_MISSING');
  // T8 起 attempt/runId 都不再是必需身份（没有候选可以按 Base 起跑），所以这条只针对项目没就绪。
  assert.match(noIdentity.message, /项目/);
  // 目标页沿用既有 normalizeTargetPages 口径：空列表回落首页（与识别/构建一致），
  // 所以「目标页为空」在 UI 侧不可达；TARGET_PAGES_MISSING 只是防御分支。
  const noPages = session.normalizeCodeEditStartPayload({ projectId: 'p_1', runId: 'frun-1', attempt: 1, targetPages: [] });
  assert.equal(noPages.ok, true);
  assert.deepEqual(noPages.payload.targetPages, ['home'], '目标页回落口径必须与既有链路一致');
});

test('T4-5 过程卡只按真实事件渲染：无数据是 NOT_RUN，绝不伪造 PASS', async () => {
  const session = await loadSession();

  const empty = session.buildCodeEditProcessView({ mode: true, phase: 'idle', result: null, steps: [] });
  assert.equal(empty.status, 'NOT_RUN');
  assert.equal(empty.rounds.label, '尚未进入轮次');
  assert.deepEqual(empty.steps, [], '没跑过就不显示任何工具步骤');
  assert.equal(empty.elapsedLabel, null);
  assert.equal(empty.canAdopt, false, '实验开了但没跑过时不允许采用');

  // 只有「ok:true + status:PASS」（主进程真实 verifyRuntime 结论）才可能放行。
  const fakePass = session.buildCodeEditProcessView({
    mode: true,
    phase: 'done',
    result: { status: 'PASS', code: 'CODE_LOOP_PASS' },
  });
  assert.notEqual(fakePass.status, 'PASS', '缺 ok:true 的 status=PASS 不得放行');
  assert.equal(fakePass.canAdopt, false);

  const running = session.buildCodeEditProcessView({
    mode: true,
    phase: 'running',
    progress: { stage: 'wechat', round: 2 },
    steps: [
      { stage: 'plan', state: 'done', round: 1 },
      { stage: 'wechat', state: 'running', round: 2 },
    ],
    maxRounds: 3,
    startedAt: 1000,
    now: 31500,
  });
  assert.equal(running.status, 'RUNNING');
  assert.equal(running.rounds.label, '第 2/3 轮');
  assert.equal(running.elapsedLabel, '30.5s');
  assert.deepEqual(running.steps.map((step) => step.label), ['生成补丁', '微信真实验证']);

  const pass = session.buildCodeEditProcessView({
    mode: true,
    phase: 'done',
    runId: 'frun-code-1',
    attempt: 1,
    result: {
      ok: true,
      status: 'PASS',
      code: 'CODE_LOOP_PASS',
      rounds: 2,
      turns: 2,
      summary: '微信真实运行验证 PASS',
      issues: [],
      rollback: null,
      evidenceRelative: 'projects/p_abc12345/frontend-runs/frun/attempts/attempt-1/code-loop/code-loop.json',
    },
    steps: [{ stage: 'plan', state: 'done', round: 1 }, { stage: 'wechat', state: 'done', round: 2 }],
    maxRounds: 3,
    startedAt: 1000,
    endedAt: 13500,
  });
  assert.equal(pass.status, 'PASS');
  assert.equal(pass.canAdopt, true, 'PASS 后沿用既有采用按钮');
  assert.equal(pass.adoptBlockedReason, null);
  assert.equal(pass.rounds.label, '第 2/3 轮');
  assert.equal(pass.elapsedLabel, '12.5s');

  const blocked = session.buildCodeEditProcessView({
    mode: true,
    phase: 'done',
    result: { ok: false, status: 'BLOCKED', code: 'CODE_LOOP_RUNTIME_BLOCKED' },
  });
  assert.equal(blocked.status, 'BLOCKED');
  assert.equal(blocked.canAdopt, false);
  assert.match(blocked.adoptBlockedReason, /BLOCKED/);
  assert.match(blocked.statusLabel, /BLOCKED/);

  const unavailable = session.buildCodeEditProcessView({
    mode: true,
    phase: 'unavailable',
    result: { ok: false, code: 'CHANNEL_UNAVAILABLE', status: 'NOT_RUN' },
  });
  assert.equal(unavailable.status, 'UNAVAILABLE');
  assert.match(unavailable.statusLabel, /暂不可用/);
  assert.equal(unavailable.canAdopt, false);
});

test('T4-6 失败口径：422 无可用补丁 / 502 截断·超时·不可用 / 499 取消，都不是成功', async () => {
  const session = await loadSession();

  const rejected = session.buildCodeEditProcessView({
    mode: true,
    phase: 'done',
    result: {
      ok: false,
      status: 'FAIL',
      code: 'CODE_EDIT_SCHEMA_INVALID',
      issues: [{ code: 'CODE_EDIT_TOO_MANY_OPERATIONS' }, { code: 'CODE_EDIT_PATH_TRAVERSAL' }],
    },
  });
  assert.equal(rejected.status, 'FAIL');
  assert.match(rejected.headline, /无可用补丁/);
  assert.equal(rejected.issues.length, 2);
  assert.match(rejected.issues[0].label, /无可用补丁/);
  assert.match(rejected.adoptBlockedReason, /无可用补丁/);

  assert.match(session.describeCodeEditFailure('CODE_TURN_MODEL_TRUNCATED'), /截断/);
  assert.match(session.describeCodeEditFailure('CODE_TURN_TIME_LIMIT'), /超时/);
  assert.match(session.describeCodeEditFailure('CODE_TURN_MODEL_UNAVAILABLE'), /不可用/);
  assert.match(session.describeCodeEditFailure('CODE_LOOP_RUNTIME_BLOCKED'), /BLOCKED/);

  const truncated = session.buildCodeEditProcessView({
    mode: true,
    phase: 'done',
    result: { ok: false, status: 'FAIL', code: 'CODE_TURN_MODEL_TRUNCATED' },
  });
  assert.equal(truncated.status, 'FAIL');
  assert.equal(truncated.canAdopt, false);

  const aborted = session.buildCodeEditProcessView({
    mode: true,
    phase: 'done',
    result: { ok: false, status: 'NOT_RUN', code: 'CODE_TURN_ABORTED' },
  });
  assert.equal(aborted.status, 'CANCELLED');
  assert.match(aborted.statusLabel, /取消/);
  assert.equal(aborted.canAdopt, false);

  // 未知码也不能被说成成功。
  const unknown = session.buildCodeEditProcessView({
    mode: true,
    phase: 'done',
    result: { ok: false, status: 'FAIL', code: 'CODE_LOOP_WHATEVER' },
  });
  assert.equal(unknown.status, 'FAIL');
  assert.equal(unknown.canAdopt, false);
});

test('T4-7 过程卡与持久化摘要不含源码/base64/prompt/密钥/绝对路径', async () => {
  const session = await loadSession();
  const view = session.buildCodeEditProcessView({
    mode: true,
    phase: 'done',
    runId: 'frun-code-1',
    attempt: 1,
    result: {
      ok: false,
      status: 'FAIL',
      code: 'CODE_LOOP_DRY_RUN_FAILED',
      summary: '改到 C:\\Users\\me\\secret.png 失败 apiKey=sk-abcdefghijklmnop data:image/png;base64,AAAA 完整 prompt：请把首页改成…',
      issues: [
        { code: '<view>{{secret}}</view>', path: 'C:/Users/me/x.wxml', message: '源码片段 secret' },
        { code: 'CODE_EDIT_PATH_TRAVERSAL', path: 'C:/Users/me/x', message: 'secret' },
      ],
      evidenceRelative: 'C:/Users/me/evidence/code-loop.json',
      rollback: { ok: true },
    },
    steps: [
      { stage: 'secret-stage', state: 'running', content: '<view>泄露</view>' },
      { stage: 'plan', state: 'done', round: 1 },
    ],
  });

  assert.equal(view.evidenceRelative, null, '绝对路径证据不得进界面');
  assert.deepEqual(view.steps.map((step) => step.stage), ['plan'], '未知阶段被丢弃，且不带正文');
  assert.deepEqual(Object.keys(view.steps[0]).sort(), ['label', 'stage', 'state']);
  const serialized = JSON.stringify(view);
  ['data:image', 'sk-abcdefghijklmnop', 'C:\\\\Users', '<view>', 'secret.png', '源码片段', 'secret-stage'].forEach((needle) => {
    assert.equal(serialized.includes(needle), false, '过程卡不得包含 ' + needle);
  });

  // 持久化字段白名单固定，多写一个键都会被丢掉。
  const persisted = session.pickCodeEditSession({
    ...view.persisted,
    summary: '完整 prompt：请把首页改成…',
    content: '<view>{{x}}</view>',
    dataBase64: 'AAAA',
    prompt: '完整提示词',
  });
  assert.deepEqual(Object.keys(persisted).sort(), PERSISTED_KEYS);
  const persistedText = JSON.stringify(persisted);
  ['dataBase64', 'prompt', 'content', '<view>'].forEach((needle) => {
    assert.equal(persistedText.includes(needle), false, '持久化摘要不得包含 ' + needle);
  });
  persisted.steps.forEach((step) => {
    assert.deepEqual(Object.keys(step).sort(), ['round', 'stage', 'state']);
  });
});

test('T4-8 会话快照：codeEdit 默认关闭/NOT_RUN，重开项目不沿用上次 PASS', async () => {
  const session = await loadSession();

  const empty = session.pickFrontendReconstructSession({});
  assert.equal(empty.codeEdit.mode, 'dsl', '默认走既有 DSL 链路');
  assert.equal(empty.codeEdit.status, 'NOT_RUN');
  assert.equal(empty.codeEdit.rounds, 0);
  assert.deepEqual(empty.codeEdit.steps, []);
  assert.deepEqual(Object.keys(empty.codeEdit).sort(), PERSISTED_KEYS);

  const doc = session.pickFrontendReconstructSession({
    status: 'ready',
    runId: 'frun-code-1',
    codeEdit: {
      mode: 'code',
      status: 'PASS',
      rounds: 2,
      maxRounds: 3,
      turns: 2,
      elapsedMs: 12500,
      code: 'CODE_LOOP_PASS',
      runId: 'frun-code-1',
      attempt: 1,
      steps: [{ stage: 'plan', state: 'done', round: 1 }, { stage: 'wechat', state: 'done', round: 2 }],
      updatedAt: '2026-12-07T00:00:00.000Z',
      // 正文类字段必须被白名单挡掉。
      secret: 'x',
      dataBase64: 'AAAA',
      summary: '完整 prompt：请把首页改成…',
    },
  });
  assert.equal(doc.codeEdit.mode, 'code');
  assert.equal(doc.codeEdit.status, 'PASS');
  assert.equal(doc.codeEdit.rounds, 2);
  assert.equal(doc.codeEdit.elapsedMs, 12500);
  const docText = JSON.stringify(doc);
  ['base64', 'prompt', 'secret', 'data:image'].forEach((needle) => {
    assert.equal(docText.includes(needle), false, '项目文件不得包含 ' + needle);
  });

  const restored = session.restoreFrontendReconstructSession(doc, { image: null });
  assert.equal(restored.codeEdit.status, 'NOT_RUN', '重开项目一律回到 NOT_RUN，需要重新跑');
  assert.equal(restored.codeEdit.restoredFrom, 'PASS');
  assert.equal(restored.codeEdit.rounds, 0);
  assert.deepEqual(restored.codeEdit.steps, []);
  assert.equal(restored.codeEdit.mode, 'code', '模式本身可以记住，但结论不能沿用');
});

test('T4-9 未 PASS 时采用按钮禁用并给人话原因，PASS 后沿用既有采用按钮', () => {
  const panel = read(PANEL_PATH);
  // 采用按钮的 disabled 只看两件事：既有门槛 + 实验未 PASS。
  assert.match(panel, /disabled=\{adoptGateDisabled\}/);
  assert.match(panel, /const codeEditBlocksAdopt = !isPreviewResult && codeEditAttempted && codeEdit\.view\.canAdopt !== true;/);
  assert.match(panel, /codeEdit\.view\.adoptBlockedReason/, '未 PASS 必须给出人话原因');
  // 原因文案来自纯函数（人话映射），面板里不写第二套判断。
  assert.doesNotMatch(panel, /实验模式还没有跑过/, '面板不得自己拼状态文案');
});

test('T4-10 通道未开启：界面显示「暂不可用（未开启）」并禁用启动，不伪造轮次/PASS', () => {
  const stage = read(STAGE_PATH);
  assert.match(stage, /实验通道暂不可用（未开启）/);
  assert.match(stage, /disabled=\{!safe\.canStart\}/);
  assert.match(stage, /const canStart = enabled && !running && bridge\.available && !identityMissing && hasTargetPage;/);
  assert.match(stage, /startBlockedReason = describeCodeEditFailure\('CHANNEL_UNAVAILABLE'\)/);
  // 进度只认既有广播的受控阶段；未知阶段不渲染。
  assert.match(stage, /const CODE_EDIT_PROGRESS_STAGES = new Set\(Object\.keys\(FRONTEND_CODE_EDIT_STAGE_LABELS\)\);/);
  assert.match(stage, /if \(!CODE_EDIT_PROGRESS_STAGES\.has\(stage\)\) return;/);
  // 过程卡只显示白名单标签，不回显原始 stage 名。
  assert.doesNotMatch(stage, /\{step\.stage\}/, '过程卡不直接显示内部阶段名');
});

/* ------------------------------------------------------------------------- *
 * T4b（t23）：App.jsx 端到端身份接线
 *
 * 这一段只查两件事：App 真的把身份/摘要接上了（源码级），以及用 domain 纯函数
 * 按 App 注入的形状跑一遍——payload 只有白名单键、缺身份不发起、摘要进 session 后
 * 重开是 NOT_RUN。全部用 includes/正则里不含转义符的写法，避免断言自己写错。
 * ------------------------------------------------------------------------- */

/** 取出 App.jsx 里 codeEditIdentity 的构造块，避免把别处的图片代码混进断言。 */
function readCodeEditIdentityBlock() {
  const app = read(APP_PATH);
  const start = app.indexOf('const frontendCodeEditIdentity = useMemo(');
  const end = app.indexOf('}, [cloudLocalId, frontendState.runId, frontendState.candidate, state.screenRef.image]);');
  assert.ok(start > 0 && end > start, 'App.jsx 必须用 useMemo 构造 codeEditIdentity');
  return app.slice(start, end);
}

test('T23-1 App.jsx 把真实身份注入候选面板：projectId/runId/attempt/image/maxRounds', () => {
  const app = read(APP_PATH);
  // 接线本身
  assert.ok(app.includes('codeEditIdentity={frontendCodeEditIdentity}'), '面板必须收到 codeEditIdentity');
  assert.ok(app.includes('onCodeEditSummary={handleFrontendCodeEditSummary}'), '面板必须收到 onCodeEditSummary');
  // 轮次默认值只认 domain 常量，不在 App 里手写 3
  assert.ok(
    app.includes('\n  FRONTEND_CODE_EDIT_ROUNDS,\n'),
    '必须从 domain 引入 FRONTEND_CODE_EDIT_ROUNDS',
  );
  const block = readCodeEditIdentityBlock();
  assert.ok(block.includes('projectId: cloudLocalId ?? null,'), 'projectId 必须用既有项目标识 cloudLocalId');
  assert.ok(block.includes('runId: frontendState.runId ?? null,'), 'runId 必须来自 frontendState.runId');
  assert.ok(
    block.includes('attempt: frontendState.candidate && Number.isInteger(frontendState.candidate.attempt)'),
    'attempt 必须来自 frontendState.candidate.attempt',
  );
  assert.ok(block.includes('maxRounds: FRONTEND_CODE_EDIT_ROUNDS.default,'), 'maxRounds 必须用 domain 常量');
  assert.equal(block.includes('maxRounds: 3'), false, '不能手写 3');
  // 图片：只有 mediaType 与 dataBase64 都在时才透传，且不重编码、不读 assetId
  assert.ok(block.includes("typeof image.mediaType === 'string' && image.mediaType"));
  assert.ok(block.includes("typeof image.dataBase64 === 'string' && image.dataBase64"));
  assert.ok(
    block.includes('image: hasBase64 ? { mediaType: image.mediaType, dataBase64: image.dataBase64 } : null,'),
    '参考图必须原样透传 {mediaType, dataBase64}',
  );
  ['previewUrl', 'dataUrl', 'assetId', 'toDataURL', 'readAsset', 'bytes:'].forEach((needle) => {
    assert.equal(block.includes(needle), false, 'codeEditIdentity 不得出现 ' + needle);
  });
});

test('T23-2 App 层持有摘要并合并进 pickFrontendReconstructSession，重开是 NOT_RUN', async () => {
  const session = await loadSession();
  const app = read(APP_PATH);
  // App 只做合并，不改 reducer：一个纯函数 + 一个 state + 两处使用。
  assert.ok(app.includes('function withCodeEditSummary(frontendState, codeEditSummary) {'));
  assert.ok(app.includes('const [frontendCodeEditSummary, setFrontendCodeEditSummary] = useState(null);'));
  assert.ok(
    app.includes('pickFrontendReconstructSession(withCodeEditSummary(frontendState, frontendCodeEditSummary))'),
    '会话文档必须带上实验摘要',
  );
  assert.ok(app.includes('frontendReconstruct: frontendState,'), 'toDocument 仍原样收 frontendState（既有文档口径不变）');
  assert.ok(
    app.includes('doc.frontendReconstruct = frontendSessionDoc;'),
    '摘要必须在文档生成后合并进 project.json（否则既有接线断言会回归）',
  );
  // 摘要来源：面板回传 + 重开只回读 mode，结论回 NOT_RUN。
  assert.ok(app.includes("const usable = summary && (summary.mode === 'code' || summary.status !== 'NOT_RUN');"));
  assert.ok(
    app.includes("setFrontendCodeEditSummary(restoredFrontend?.codeEdit?.mode === 'code' ? restoredFrontend.codeEdit : null);"),
    '重开项目只能回读「跑过实验」，不能沿用旧结论',
  );

  // 用真实 domain 函数跑一遍 App 的合并路径：PASS 摘要进文档 → 重开必须 NOT_RUN。
  const passSummary = session.buildCodeEditProcessView({
    mode: true,
    phase: 'done',
    runId: 'frun-code-1',
    attempt: 1,
    result: {
      ok: true,
      status: 'PASS',
      code: 'CODE_LOOP_PASS',
      rounds: 2,
      turns: 2,
      summary: '微信真实运行验证 PASS',
      evidenceRelative: 'projects/p_1/frontend-runs/frun/attempts/attempt-1/code-loop/code-loop.json',
    },
    maxRounds: 3,
    startedAt: 1000,
    endedAt: 13500,
  }).persisted;
  assert.equal(passSummary.status, 'PASS');

  const doc = session.pickFrontendReconstructSession({ status: 'ready', runId: 'frun-code-1', codeEdit: passSummary });
  assert.equal(doc.codeEdit.mode, 'code');
  assert.equal(doc.codeEdit.status, 'PASS');
  assert.deepEqual(Object.keys(doc.codeEdit).sort(), PERSISTED_KEYS);
  const docText = JSON.stringify(doc);
  ['base64', 'data:image', 'previewUrl', 'dataBase64', 'prompt', '<view>'].forEach((needle) => {
    assert.equal(docText.includes(needle), false, '会话文档不得包含 ' + needle);
  });

  const restored = session.restoreFrontendReconstructSession(doc, { image: null });
  assert.equal(restored.codeEdit.status, 'NOT_RUN', '重开项目后 codeEdit.status 必须是 NOT_RUN');
  assert.equal(restored.codeEdit.mode, 'code', '只保留「跑过实验」这一事实');
  assert.equal(restored.codeEdit.rounds, 0);
  assert.deepEqual(restored.codeEdit.steps, []);
  assert.equal(restored.codeEdit.restoredFrom, 'PASS', '旧 PASS 只作为「曾经跑过」的痕迹，不再是结论');
});

test('T23-3 身份齐全时 payload 只有 8 键白名单；缺身份不发请求', async () => {
  const session = await loadSession();
  // 与 App.jsx 注入的形状一致：projectId/runId/attempt/image/maxRounds（+ 面板补 targetPages/instructions）。
  const built = session.normalizeCodeEditStartPayload({
    projectId: 'p_abc12345',
    runId: 'frun-code-1',
    attempt: 2,
    targetPages: ['home', 'menu'],
    instructions: '把首屏改成竖向渐变',
    image: { mediaType: 'image/png', dataBase64: 'aGVsbG8=' },
    maxRounds: session.FRONTEND_CODE_EDIT_ROUNDS.default,
  });
  assert.equal(built.ok, true);
  assert.deepEqual(Object.keys(built.payload).filter((key) => !PAYLOAD_KEYS.includes(key)), [], 'payload 只能出现白名单键');
  ['projectId', 'runId', 'attempt', 'mode', 'targetPages', 'image', 'instructions', 'maxRounds'].forEach((key) => {
    assert.ok(key in built.payload, '身份齐全时 payload 必须含 ' + key);
  });
  assert.equal(built.payload.mode, 'attempt');
  assert.deepEqual(built.payload.image, { mediaType: 'image/png', dataBase64: 'aGVsbG8=', bytes: null });
  assert.equal(built.payload.maxRounds, session.FRONTEND_CODE_EDIT_ROUNDS.default);
  assert.ok(Object.keys(built.payload).length <= PAYLOAD_KEYS.length);

  // 项目没就绪 → 直接失败（面板据此禁用启动，不发出 IPC）。
  const missingProject = session.normalizeCodeEditStartPayload({
    projectId: null, runId: 'frun-code-1', attempt: 2, targetPages: ['home'],
  });
  assert.equal(missingProject.ok, false);
  assert.equal(missingProject.code, 'IDENTITY_MISSING');
  assert.match(missingProject.message, /项目/, '人话原因必须指向「项目还没就绪」');
  assert.equal(missingProject.payload, undefined, '失败时不得带出任何 payload');

  // T8：attempt / runId 不再是必需身份 —— 没有候选就走 Base 起跑（号与 runId 由主进程分配）。
  const baseStart = session.normalizeCodeEditStartPayload({
    projectId: 'p_abc12345', runId: null, attempt: null, mode: 'base', targetPages: ['home'],
  });
  assert.equal(baseStart.ok, true, '没有候选也必须能起跑');
  assert.equal(baseStart.payload.mode, 'base');
  assert.equal(baseStart.payload.attempt, null);
  assert.equal(baseStart.payload.runId, undefined, 'Base 起跑可以不带 runId（主进程分配）');
  // 与主进程同一条硬规则：mode=base 不接受 attempt。
  const baseWithAttempt = session.normalizeCodeEditStartPayload({
    projectId: 'p_abc12345', attempt: 2, mode: 'base', targetPages: ['home'],
  });
  assert.equal(baseWithAttempt.ok, false);
  assert.equal(baseWithAttempt.code, 'PAYLOAD_INVALID');

  // 面板/阶段都不会自己补身份或自动重试：缺身份只能禁用 + 说明。
  const stage = read(STAGE_PATH);
  assert.ok(stage.includes('if (!built.ok) {'), '身份不齐时必须走结构化失败分支而不是发请求');
  assert.equal(stage.includes('setTimeout'), false, '实验链路不得自动重试');
  assert.equal(read(PANEL_PATH).includes('setTimeout'), false, '面板不得自动重试/自动重建候选');
});

test('T23-4 参考图只透传 {mediaType,dataBase64}：只有 assetId 时不传 image 且不崩', async () => {
  const session = await loadSession();
  // 只有 assetId（项目回读后常见的形态）：App 会传 image=null。
  const withoutBody = session.normalizeCodeEditStartPayload({
    projectId: 'p_abc12345', runId: 'frun-code-1', attempt: 1, targetPages: ['home'], image: null,
  });
  assert.equal(withoutBody.ok, true, '省略参考图是允许的，不能因此失败');
  assert.equal(withoutBody.payload.image, undefined, '没有图片正文时不得出现 image 键');

  // 半张图（缺 mediaType 或 dataBase64）同样按「没有图」处理。
  const halfImage = session.normalizeCodeEditStartPayload({
    projectId: 'p_abc12345',
    runId: 'frun-code-1',
    attempt: 1,
    targetPages: ['home'],
    image: { dataBase64: 'aGVsbG8=' },
  });
  assert.equal(halfImage.ok, true);
  assert.equal(halfImage.payload.image, undefined);
});

/* ------------------------------------------------------------------------- *
 * T4c（t24）：两条 code-loop 失败码的人话映射（投影已存在 / 回滚失败）
 *
 * 这两码在「同一 attempt 重跑」与「回滚没完全成功」时必然出现，属 fail-closed 设计。
 * UI 只提示、不自动重试、不自动重建候选：重建与否由用户决定。
 * ------------------------------------------------------------------------- */

test('T24-1 describeCodeEditFailure：投影已存在要求重建候选，回滚失败明确可能已有部分写入', async () => {
  const session = await loadSession();

  const projection = session.describeCodeEditFailure('CODE_LOOP_PROJECTION_FAILED');
  assert.match(projection, /投影目录已存在/, '必须说明投影目录已存在');
  assert.match(projection, /跑过一轮/, '必须说明同一 attempt 已跑过一轮');
  assert.match(projection, /重新构建候选/, '必须要求重建候选');
  assert.match(projection, /没有写盘/, '必须说明本轮没有写盘');

  const rollback = session.describeCodeEditFailure('CODE_LOOP_ROLLBACK_FAILED');
  assert.match(rollback, /部分写入/, '必须明确可能已有部分写入');
  assert.match(rollback, /重新构建候选/, '必须要求重建候选');
  assert.match(rollback, /不可信/, '必须说明当前候选文件不可信');

  // 两码都不能落回通用兜底文案（否则等于静默当普通失败）。
  const generic = session.describeCodeEditFailure('CODE_LOOP_SOMETHING_ELSE');
  assert.match(generic, /不构成验收/, '未列举的 CODE_LOOP_* 仍走通用兜底');
  assert.notEqual(projection, generic);
  assert.notEqual(rollback, generic);
});

test('T24-2 两码经 adoptBlockedReason 带到过程卡与采用按钮旁；UI 不自动重试/不自动重建候选', async () => {
  const session = await loadSession();

  const projectionView = session.buildCodeEditProcessView({
    mode: true,
    phase: 'done',
    result: { ok: false, status: 'FAIL', code: 'CODE_LOOP_PROJECTION_FAILED' },
  });
  assert.equal(projectionView.status, 'FAIL', '投影失败不得被算成通过');
  assert.equal(projectionView.canAdopt, false, '投影失败绝不放行采用');
  assert.match(projectionView.adoptBlockedReason, /重新构建候选/, 'adoptBlockedReason 必须带出重建提示');
  assert.match(projectionView.headline, /重新构建候选/, '过程卡标题必须是这条人话');

  const rollbackView = session.buildCodeEditProcessView({
    mode: true,
    phase: 'done',
    result: { ok: false, status: 'FAIL', code: 'CODE_LOOP_ROLLBACK_FAILED', rollback: { ok: false } },
  });
  assert.equal(rollbackView.canAdopt, false, '回滚失败绝不放行采用');
  assert.match(rollbackView.adoptBlockedReason, /部分写入/, 'adoptBlockedReason 必须指出可能已有部分写入');
  assert.match(rollbackView.rollbackLabel, /未完全成功/, '回滚结论必须单独说明');

  // 面板把同一条原因直接渲染在采用按钮旁（同一个纯函数结论，不另写一套判断）。
  const panel = read(PANEL_PATH);
  assert.ok(panel.includes('{codeEdit.view.adoptBlockedReason}'), '采用按钮旁必须展示这条原因');
  // 过程卡同样渲染这条原因。
  const stage = read(STAGE_PATH);
  assert.ok(stage.includes('{view.adoptBlockedReason}'), '过程卡必须展示这条原因');
  // 只提示，不自动重试、不自动重建候选。
  [panel, stage].forEach((source, index) => {
    const name = index === 0 ? '面板' : '阶段/过程卡';
    assert.equal(source.includes('setTimeout'), false, name + ' 不得自动重试');
    assert.equal(source.includes('setInterval'), false, name + ' 不得自动重试');
    assert.equal(/autoRebuild|autoRebuildCandidate|自动重建/.test(source), false, name + ' 不得自动重建候选');
  });
});

/* ------------------------------------------------------------------------- *
 * T8（t27）：参考图重构改单按钮流程，DSL 按钮默认下线（保留一行回退开关）
 *
 * 目标形态：上传参考图 →「用 AI 重构前端（实验）」→ 过程卡 → 采用/撤销。
 * 「识别并生成候选方案」「构建候选工程」「验证候选工程（微信）」不再出现，
 * 但代码一行没删 —— 由 domain 的单一常量 FRONTEND_DSL_ENABLED 控制。
 * ------------------------------------------------------------------------- */

const DOMAIN_PATH = path.join(REPO, 'src', 'domain', 'frontendReconstructSession.mjs');

test('T27-1 DSL 三按钮由单一开关下线：默认不可见，代码原样保留（一行可回退）', async () => {
  const session = await loadSession();
  assert.equal(session.FRONTEND_DSL_ENABLED, false, 'DSL 默认下线');

  const domain = read(DOMAIN_PATH);
  assert.match(domain, /export const FRONTEND_DSL_ENABLED = false;/, '开关必须是 domain 里的单一常量');

  const panel = read(PANEL_PATH);
  assert.ok(panel.includes("import { FRONTEND_DSL_ENABLED } from '../../domain/frontendReconstructSession.mjs';"));
  assert.ok(panel.includes('const dslEnabled = FRONTEND_DSL_ENABLED === true;'), '面板只按这一个常量判断');

  // 三个 DSL 按钮仍在源码里（不是删掉），整行被 dslEnabled 包住 → 默认不渲染。
  const gateStart = panel.indexOf('{dslEnabled ? (');
  assert.ok(gateStart > 0, 'DSL 动作行必须由 dslEnabled 控制');
  const gateEnd = panel.indexOf('      </div>\n      ) : null}', gateStart);
  assert.ok(gateEnd > gateStart, 'dslEnabled 分支必须闭合在动作行的 </div> 之后');
  const gated = panel.slice(gateStart, gateEnd);
  ['frontend-analyze-button', 'frontend-build-button', 'frontend-verify-button'].forEach((id) => {
    assert.ok(gated.includes(`id="${id}"`), id + ' 必须在 dslEnabled 分支内（保留代码、默认不渲染）');
  });
  // 回退开关是 true 时这条分支原样输出：回调、disabled 门槛、id 全部没动。
  ['disabled={!safe.canAnalyze}', 'onClick={onAnalyze}', 'disabled={!safe.canBuild}', 'onClick={onBuild}',
    'disabled={!safe.canVerify}', 'onClick={onVerify}', 'disabled={!safe.canValidate}', 'onClick={onValidate}',
    'onCancel}', 'onRetry}', 'onDiscard}', 'onReset}'].forEach((markup) => {
    assert.ok(gated.includes(markup), 'DSL 分支内保留原有接线：' + markup);
  });
  // 相关提示文案按开关切换，不同时出现两套说法。
  assert.ok(panel.includes("? '请先上传一张参考截图，再识别并生成候选方案。'"));
  assert.ok(panel.includes(": '请先上传一张参考截图，再点「用 AI 重构前端（实验）」。'"));
  // 识别/验证报告同属 DSL 产物，同样默认下线（代码保留）。
  assert.ok(panel.includes('{dslEnabled && verification ? ('), '验证报告必须由同一开关控制');
  assert.ok(panel.includes('{dslEnabled && analysis ? ('), '识别报告必须由同一开关控制');
});

test('T27-2 没有候选也能启动：payload 是 {attempt:null, mode:"base"}，且只用白名单键', async () => {
  const session = await loadSession();
  // 与主进程 t26 的 9 键白名单逐字对齐（不自造字段）。
  assert.deepEqual(
    [...PAYLOAD_KEYS].sort(),
    ['attempt', 'image', 'instructions', 'maxRounds', 'mode', 'projectId', 'runId', 'targetPages', 'wallClockMs'],
    'payload 白名单必须与 t26 的 ALLOWED_KEYS 同形',
  );

  const built = session.normalizeCodeEditStartPayload({
    projectId: 'p_abc12345',
    runId: null,
    attempt: null,
    mode: 'base',
    targetPages: ['home'],
    instructions: '整体更清爽',
    maxRounds: session.FRONTEND_CODE_EDIT_ROUNDS.default,
  });
  assert.equal(built.ok, true, '没有候选也必须能起跑');
  assert.deepEqual(Object.keys(built.payload).filter((key) => !PAYLOAD_KEYS.includes(key)), [], 'payload 只能出现白名单键');
  // 不冻结键数（t34 又给返回体加过字段）：只要求「必须含 mode」且不越白名单。
  assert.ok('mode' in built.payload, 'payload 必须显式带 mode');
  ['projectId', 'mode', 'attempt', 'targetPages', 'instructions', 'maxRounds'].forEach((key) => {
    assert.ok(key in built.payload, 'Base 起跑 payload 必须含 ' + key);
  });
  assert.equal(built.payload.mode, 'base');
  assert.equal(built.payload.attempt, null, 'Base 起跑的 attempt 由主进程分配');
  assert.equal(built.payload.runId, undefined, 'Base 起跑不带 runId 也允许');

  // 阶段组件必须真的把 mode 发出去，并按 attempt 有无切换起点。
  const stage = read(STAGE_PATH);
  assert.ok(stage.includes('mode: startAttempt !== null'), 'payload 必须显式带上 mode');
  assert.ok(stage.includes('? FRONTEND_CODE_EDIT_START_MODES.ATTEMPT'), '有 attempt 时走 attempt 起点');
  assert.ok(stage.includes(': FRONTEND_CODE_EDIT_START_MODES.BASE;'), '没有候选时走 base 起点');
  assert.ok(stage.includes('const identityMissing = !projectId;'), 'attempt/runId 不再是启动前置条件');
});

test('T27-3 返回体的 attempt 回填过程卡；有候选时沿用既有 attempt', async () => {
  const session = await loadSession();

  const baseView = session.buildCodeEditProcessView({
    mode: true,
    phase: 'done',
    startMode: 'base',
    attempt: null,
    runId: null,
    result: {
      ok: true,
      status: 'PASS',
      code: 'CODE_LOOP_PASS',
      attempt: 3,
      rounds: 2,
      turns: 2,
      summary: '微信真实运行验证 PASS',
    },
    maxRounds: 3,
    startedAt: 1000,
    endedAt: 9000,
  });
  assert.equal(baseView.attempt, 3, '主进程分配的 attempt 必须回填进过程卡');
  assert.equal(baseView.startMode, 'base');
  assert.match(baseView.startLabel, /Base 骨架/);
  assert.match(baseView.startLabel, /attempt-3/, '起点文案必须带上真实 attempt 号');
  assert.equal(baseView.persisted.attempt, 3, '落盘摘要也要记住这个号');

  const candidateView = session.buildCodeEditProcessView({ mode: true, phase: 'idle', attempt: 2 });
  assert.equal(candidateView.attempt, 2, '有候选时沿用既有 attempt');
  assert.equal(candidateView.startMode, 'attempt');
  assert.match(candidateView.startLabel, /已有候选 attempt-2/);
  assert.equal(candidateView.attempt, 2);

  // 过程卡必须把这四样都显示出来。
  const stage = read(STAGE_PATH);
  assert.ok(stage.includes('{view.startLabel}'), '过程卡必须显示起点（含 attempt）');
  assert.ok(stage.includes('轮次 {view.rounds.label}'), '过程卡必须显示轮次 n/N');
  assert.ok(stage.includes('{view.elapsedLabel'), '过程卡必须显示耗时');
  assert.ok(stage.includes('{step.label}：{codeEditStepStateLabel(step.state)}'), '过程卡必须显示受控阶段标签');
  assert.ok(stage.includes('{view.headline}'), '过程卡必须显示人话结论');
});

test('T27-4 未 PASS 时采用按钮禁用；撤销沿用既有入口、不自动重跑', async () => {
  const session = await loadSession();
  const cases = [
    ['FAIL', { ok: false, status: 'FAIL', code: 'CODE_LOOP_DRY_RUN_FAILED' }],
    ['BLOCKED', { ok: false, status: 'BLOCKED', code: 'CODE_LOOP_RUNTIME_BLOCKED' }],
    ['NOT_RUN', { ok: false, status: 'NOT_RUN', code: 'CODE_LOOP_FAILED' }],
  ];
  cases.forEach(([label, result]) => {
    const view = session.buildCodeEditProcessView({ mode: true, phase: 'done', result });
    assert.equal(view.status, label);
    assert.equal(view.canAdopt, false, label + ' 不得放行采用');
    assert.ok(view.adoptBlockedReason, label + ' 必须给人话原因');
  });
  const idle = session.buildCodeEditProcessView({ mode: true, phase: 'idle' });
  assert.equal(idle.canAdopt, false, '没跑过也不放行采用');

  const panel = read(PANEL_PATH);
  assert.match(panel, /disabled=\{adoptGateDisabled\}/);
  assert.match(panel, /const codeEditAttempted = codeEdit\.running \|\| codeEdit\.view\.status !== 'NOT_RUN';/);
  assert.match(panel, /const codeEditBlocksAdopt = !isPreviewResult && codeEditAttempted && codeEdit\.view\.canAdopt !== true;/);
  // 撤销沿用项目既有入口：面板不新增第二个撤销按钮，也不自动重跑。
  assert.doesNotMatch(panel, /id="frontend-undo/, '撤销不新增第二个入口（沿用项目既有）');
  assert.doesNotMatch(panel, /setTimeout|setInterval/, '面板不得自动重试');
  // 采用入口只有一处定义（避免同屏两个同 id 按钮）。
  assert.equal((panel.match(/id="frontend-adopt-button"/g) || []).length, 1);
});

test('T27-5 上传槽唯一可读、图片只透传 {mediaType,dataBase64}；flag=true 时 DSL 流程原样可用', async () => {
  const session = await loadSession();
  const panel = read(PANEL_PATH);

  // 上传入口仍只有一个（复用既有 uploadSlot，不新增文件输入框 / 不新增重复文件名）。
  assert.equal((panel.match(/\{uploadSlot\}/g) || []).length, 1, '上传槽只能出现一次');
  assert.equal(panel.includes('type="file"'), false, '面板不得新增第二个上传入口');
  assert.ok(panel.includes('id="frontend-reconstruct-utterance"'), '补充要求输入框 id 保持稳定');
  assert.ok(panel.includes('aria-label="补充要求输入框"'));

  // 图片只透传正文与类型：不重编码、不从 assetId 重读。
  const withImage = session.normalizeCodeEditStartPayload({
    projectId: 'p_abc12345',
    runId: null,
    attempt: null,
    mode: 'base',
    targetPages: ['home'],
    image: { mediaType: 'image/png', dataBase64: 'aGVsbG8=' },
  });
  assert.deepEqual(withImage.payload.image, { mediaType: 'image/png', dataBase64: 'aGVsbG8=', bytes: null });
  assert.deepEqual(Object.keys(withImage.payload.image).sort(), ['bytes', 'dataBase64', 'mediaType']);

  // 回退开关只有一处：面板里只有 import + 一次判断，没有第二份 DSL 开关。
  assert.equal((panel.match(/const dslEnabled = FRONTEND_DSL_ENABLED === true;/g) || []).length, 1, '面板只有一处开关判断');
  assert.equal((panel.match(/dslEnabled =/g) || []).length, 1, '不能再定义第二个 DSL 开关');
  assert.ok((panel.match(/dslEnabled/g) || []).length >= 6, 'dslEnabled 覆盖按钮行/提示/报告/采用位置');
  // 应用层没有第二份 DSL 常量（回退只改 domain 一行）。
  const app = read(APP_PATH);
  assert.equal(app.includes('FRONTEND_DSL_ENABLED'), false, 'App 不再另写一份 DSL 开关');
});

/* ------------------------------------------------------------------------- *
 * t34 对齐：返回体新增 runId（14 键），过程卡照抄 runId + attempt；重跑同一 attempt。
 * ------------------------------------------------------------------------- */

test('T27-6 返回体 runId 只照抄不猜：回填过程卡、非法值显示「未分配」', async () => {
  const session = await loadSession();
  const contract = JSON.parse(read(path.join(REPO, 'contracts', 'frontend-reconstruct.v1.json')));
  // runId 形态的唯一事实源是契约；domain 里的兜底正则必须与它逐字一致（漂移即红）。
  assert.equal(session.FRONTEND_RUN_ID_PATTERN.source, contract.patterns.runId, 'runId 正则必须与契约同源');

  const withRun = session.buildCodeEditProcessView({
    mode: true,
    phase: 'done',
    startMode: 'base',
    attempt: null,
    runId: null,
    result: {
      ok: true,
      status: 'PASS',
      code: 'CODE_LOOP_PASS',
      attempt: 4,
      runId: 'frun-base-x1y2z3',
      rounds: 1,
      turns: 1,
      summary: '微信真实运行验证 PASS',
      evidenceRelative: 'projects/p_1/frontend-runs/frun-base-x1y2z3/attempts/attempt-4/code-loop',
    },
    maxRounds: 3,
    startedAt: 1000,
    endedAt: 2000,
  });
  assert.equal(withRun.runId, 'frun-base-x1y2z3', 'runId 必须来自返回体');
  assert.equal(withRun.runIdLabel, 'frun-base-x1y2z3');
  assert.equal(withRun.attempt, 4);
  assert.equal(withRun.attemptLabel, 'attempt-4');
  assert.equal(withRun.persisted.runId, 'frun-base-x1y2z3', '落盘摘要要记住真实 runId');
  assert.equal(withRun.persisted.attempt, 4);

  // 主进程只在能过 RUN_ID_PATTERN 时回传；不该出现的值一律不显示、不回填。
  ['../escape', 'C:\\tmp\\x', '/tmp/x', '', null].forEach((value) => {
    const view = session.buildCodeEditProcessView({
      mode: true, phase: 'done', result: { ok: false, status: 'FAIL', code: 'CODE_LOOP_FAILED', runId: value, attempt: 2 },
    });
    assert.equal(view.runId, null, '非法 runId 必须丢弃：' + String(value));
    assert.equal(view.runIdLabel, '未分配');
  });

  // 没跑过时两个都是「未分配」，不猜。
  const idle = session.buildCodeEditProcessView({ mode: true, phase: 'idle' });
  assert.equal(idle.runIdLabel, '未分配');
  assert.equal(idle.attemptLabel, '未分配');

  // 过程卡必须真的把这两个字段渲染出来。
  const stage = read(STAGE_PATH);
  assert.ok(stage.includes('{view.runIdLabel}；{view.attemptLabel}'), '过程卡必须显示 runId 与 attempt');
  // 不从 evidence / attempt 目录名里用正则抠 runId。
  const 抠 = /match\(\/frun|match\(\/\^frun|split\('frun-|slice\(.*frun-/.test(stage + read(DOMAIN_PATH));
  assert.equal(抠, false, 'runId 只能来自返回体，不能从前缀/路径里抠');
});

test('T27-7 重跑同一 attempt 用上次返回的 runId+attempt；首次上传不带 runId', async () => {
  const session = await loadSession();

  // 首次上传：显式 base、不带 runId（runId 由主进程分配后回传）。
  const first = session.normalizeCodeEditStartPayload({
    projectId: 'p_abc12345',
    runId: null,
    attempt: null,
    mode: 'base',
    targetPages: ['home'],
    image: { mediaType: 'image/png', dataBase64: 'aGVsbG8=' },
    instructions: '更清爽',
  });
  assert.equal(first.ok, true);
  assert.equal('runId' in first.payload, false, '首次上传不得带 runId');

  // 按钮再点一次：用上次返回的 runId + attempt，mode='attempt'（不新增 run/attempt）。
  const rerun = session.normalizeCodeEditStartPayload({
    projectId: 'p_abc12345',
    runId: 'frun-base-x1y2z3',
    attempt: 4,
    mode: 'attempt',
    targetPages: ['home'],
    image: { mediaType: 'image/png', dataBase64: 'aGVsbG8=' },
  });
  assert.equal(rerun.ok, true);
  assert.equal(rerun.payload.mode, 'attempt');
  assert.equal(rerun.payload.runId, 'frun-base-x1y2z3');
  assert.equal(rerun.payload.attempt, 4);
  assert.deepEqual(Object.keys(rerun.payload).filter((key) => !PAYLOAD_KEYS.includes(key)), []);

  // 阶段组件里确实是「候选 > 上次返回 > Base」这个优先级，且重跑时把 runId 传回去。
  const stage = read(STAGE_PATH);
  assert.ok(stage.includes('const lastRunRef = useRef({ runId: null, attempt: null });'), '必须记住上次返回的 runId/attempt');
  assert.ok(stage.includes('const startAttempt = hostAttempt !== null ? hostAttempt : rerunAttempt;'));
  assert.ok(stage.includes('const startRunId = hostAttempt !== null ? runId : rerunRunId;'));
  assert.ok(stage.includes('lastRunRef.current = {'), '跑完必须把返回体的 runId/attempt 记下来');
});
