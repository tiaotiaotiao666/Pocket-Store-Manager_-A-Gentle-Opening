const test = require('node:test');
const assert = require('node:assert/strict');

const {
  PROJECT_SWITCH_BLOCKED_CODE,
  describeQuitBlocked,
  evaluateFlushOutcome,
  evaluateProjectSwitch,
  isExplicitDiscard,
} = require('../src/domain/saveSwitchGuard.mjs');

/**
 * C0-B：保存失败不许静默丢最后一轮编辑。
 *
 * 这一层只测判定，不测 UI：判定错了 UI 再漂亮也没用。
 */

test('flush 结果归一：成功/被取代算存下，失败与其他一切算没存下', () => {
  assert.deepEqual(evaluateFlushOutcome({ status: 'ok' }), { saved: true, code: null, message: '' });
  assert.equal(evaluateFlushOutcome({ status: 'superseded' }).saved, true);

  const failed = evaluateFlushOutcome({ status: 'failed', code: 'PROJECT_WRITE_FAILED', message: '磁盘只读' });
  assert.equal(failed.saved, false);
  assert.equal(failed.code, 'PROJECT_WRITE_FAILED');
  assert.equal(failed.message, '磁盘只读');

  // 未知状态必须按失败处理，绝不当成功放行。
  assert.equal(evaluateFlushOutcome({ status: 'weird' }).saved, false);
  assert.equal(evaluateFlushOutcome(undefined).saved, false);
  assert.equal(evaluateFlushOutcome(null).code, PROJECT_SWITCH_BLOCKED_CODE);
});

test('切项目：保存成功才放行；失败则拦下并给出重试/放弃两条出路', () => {
  const ok = evaluateProjectSwitch({
    flushResult: { status: 'ok' },
    activeProjectId: 'p_a',
    targetProjectId: 'p_b',
  });
  assert.equal(ok.allowed, true);
  assert.equal(ok.discarded, false);

  const blocked = evaluateProjectSwitch({
    flushResult: { status: 'failed', code: 'PROJECT_WRITE_FAILED', message: '磁盘只读' },
    activeProjectId: 'p_a',
    targetProjectId: 'p_b',
  });
  assert.equal(blocked.allowed, false, '存不上就不许切走');
  assert.equal(blocked.code, 'PROJECT_WRITE_FAILED');
  assert.match(blocked.notice, /重试保存/);
  assert.match(blocked.notice, /放弃/);

  // 同一目标再点一次 = 明确放弃，这次放行但要留下「已放弃」的话。
  const discard = evaluateProjectSwitch({
    flushResult: { status: 'failed', code: 'PROJECT_WRITE_FAILED', message: '磁盘只读' },
    activeProjectId: 'p_a',
    targetProjectId: 'p_b',
    explicitDiscard: true,
  });
  assert.equal(discard.allowed, true);
  assert.equal(discard.discarded, true);
  assert.match(discard.message, /已放弃/);
});

test('切项目：同项目/无项目不需要 flush 就放行', () => {
  assert.equal(evaluateProjectSwitch({ activeProjectId: 'p_a', targetProjectId: 'p_a' }).allowed, true);
  assert.equal(evaluateProjectSwitch({ activeProjectId: null, targetProjectId: 'p_b' }).allowed, true);
  assert.equal(evaluateProjectSwitch({}).allowed, true);
});

test('明确放弃只认「同一个目标」', () => {
  assert.equal(isExplicitDiscard('p_b', 'p_b'), true);
  assert.equal(isExplicitDiscard('p_b', 'p_c'), false);
  assert.equal(isExplicitDiscard(null, 'p_b'), false);
  assert.equal(isExplicitDiscard('p_b', null), false);
});

test('关窗被拦下的文案要说清「窗口还在」和「再关一次才退出」', () => {
  const failed = describeQuitBlocked({ code: 'PROJECT_WRITE_FAILED' });
  assert.match(failed, /已取消这次关闭/);
  assert.match(failed, /重试保存/);
  assert.match(failed, /再关一次窗口/);

  const timedOut = describeQuitBlocked({ code: 'PROJECT_SAVE_FAILED_ON_QUIT', timedOut: true });
  assert.match(timedOut, /3 秒/);
});
