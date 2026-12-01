/**
 * C0-B：切项目 / 新建项目 / 关窗时的「最后一轮编辑不许静默丢」判定。
 *
 * 这里只做纯判定，不碰 IO、不碰 React：输入是 flush 结果与目标项目 id，
 * 输出是「允许继续 / 必须拦下 + 给用户什么话」。
 *
 * 语义（刻意保守）：
 * - 保存成功 → 放行；
 * - 保存失败 → **拦下**，当前文档留在内存里，用户可以重试保存，或**再次点同一个目标**明确放弃；
 * - 没有「猜一下应该没事」的分支：任何不确定都算失败。
 */

export const PROJECT_SWITCH_BLOCKED_CODE = 'PROJECT_UNSAVED_EDITS';

/** flush() 的返回值归一成 {saved, code, message}。 */
export function evaluateFlushOutcome(flushResult) {
  if (!flushResult || typeof flushResult !== 'object') {
    return { saved: false, code: PROJECT_SWITCH_BLOCKED_CODE, message: '没能确认保存结果' };
  }
  if (flushResult.status === 'ok' || flushResult.status === 'superseded') {
    return { saved: true, code: null, message: '' };
  }
  if (flushResult.status === 'failed') {
    return {
      saved: false,
      code: flushResult.code || PROJECT_SWITCH_BLOCKED_CODE,
      message: flushResult.message || '保存失败',
    };
  }
  // 未知状态（未来新增的返回值、桥接层异常）：不许当成成功。
  return {
    saved: false,
    code: flushResult.code || PROJECT_SWITCH_BLOCKED_CODE,
    message: flushResult.message || '保存结果未知',
  };
}

/**
 * 是否允许从 `activeProjectId` 切到 `targetProjectId`。
 *
 * @param {{flushResult?: object, activeProjectId?: string|null, targetProjectId?: string|null, explicitDiscard?: boolean}} input
 */
export function evaluateProjectSwitch(input) {
  const activeProjectId = input && input.activeProjectId ? String(input.activeProjectId) : '';
  const targetProjectId = input && input.targetProjectId ? String(input.targetProjectId) : '';
  if (!activeProjectId || activeProjectId === targetProjectId) {
    return { allowed: true, discarded: false, code: null, message: '' };
  }
  const outcome = evaluateFlushOutcome(input && input.flushResult);
  if (outcome.saved) {
    return { allowed: true, discarded: false, code: null, message: '' };
  }
  if (input && input.explicitDiscard === true) {
    return {
      allowed: true,
      discarded: true,
      code: outcome.code,
      message: `已放弃这个项目还没保存的改动（${outcome.message}）`,
    };
  }
  return {
    allowed: false,
    discarded: false,
    code: outcome.code,
    message: outcome.message,
    notice: `当前项目的最后一轮改动还没保存成功（${outcome.message}）：已停在这个项目，不会自动丢。`
      + '请点「重试保存」再切换；如果确实不要这些改动，再点一次目标项目即可放弃并切换。',
  };
}

/**
 * 「再次点同一个目标」= 明确放弃。这里只判断这一次点击算不算放弃。
 */
export function isExplicitDiscard(blockedTargetId, targetProjectId) {
  if (!blockedTargetId || !targetProjectId) return false;
  return String(blockedTargetId) === String(targetProjectId);
}

/** 关窗时保存失败、主进程中止退出后的提示文案。 */
export function describeQuitBlocked(outcome) {
  const code = outcome && outcome.code ? String(outcome.code) : PROJECT_SWITCH_BLOCKED_CODE;
  const timedOut = Boolean(outcome && outcome.timedOut);
  const reason = timedOut ? '关窗前保存没有在 3 秒内完成' : `关窗前保存失败（${code}）`;
  return `${reason}，已取消这次关闭：窗口保持打开，你的改动还在。`
    + '请先点「重试保存」；如果确定放弃这些改动，再关一次窗口即可退出。';
}
