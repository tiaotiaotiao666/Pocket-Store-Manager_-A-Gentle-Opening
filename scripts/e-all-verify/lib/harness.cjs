'use strict';

/**
 * E-ALL 独立验证器（t2 / core-negative）：用例执行骨架。
 *
 * 契约沿用 rev15 §14.9 的状态词：PASS / FAIL / BLOCKED / NOT_RUN。
 *  - PASS   ：用例真实执行（真实 require 冻结模块、真实临时工作区）且全部断言成立；
 *  - FAIL   ：用例真实执行但断言不成立 → 实现缺陷，必须出结构化 finding；
 *  - BLOCKED ：环境不可用（如沙箱拒绝落盘），用例没有真正执行；
 *  - NOT_RUN：本模式声明不执行（例如 offline 模式下的真实模型链）。
 *
 * 骨架本身**只**负责"跑起来 + 记原始日志"：任何断言失败都会把栈顶帧与逐步骤日志
 * 一起写进报告与 raw.log，保证 PASS/FAIL 都是可复现的判据，而不是一句结论。
 */

const STATUS = Object.freeze({ PASS: 'PASS', FAIL: 'FAIL', BLOCKED: 'BLOCKED', NOT_RUN: 'NOT_RUN' });

function assert(condition, message) {
  if (!condition) throw new Error(message || 'assert 失败');
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error((message || 'assertEqual 失败') + '：期望 ' + JSON.stringify(expected)
      + '，实际 ' + JSON.stringify(actual));
  }
}

function assertDeepEqual(actual, expected, message) {
  const left = JSON.stringify(actual);
  const right = JSON.stringify(expected);
  if (left !== right) {
    throw new Error((message || 'assertDeepEqual 失败') + '：期望 ' + right + '，实际 ' + left);
  }
}

function assertCode(result, expectedCode, message) {
  const code = result && result.code;
  if (code !== expectedCode) {
    throw new Error((message || '错误码不符') + '：期望 ' + expectedCode + '，实际 ' + JSON.stringify(code)
      + '（完整结果 ' + JSON.stringify(result) + '）');
  }
}

/** 期望被拒绝：ok===false 且 code 落在允许集合（空集合 = 任意 AGENT_* 码）。 */
function assertRejected(result, allowedCodes, message) {
  if (!result || result.ok !== false) {
    throw new Error((message || '期望被拒绝') + '：实际 ' + JSON.stringify(result));
  }
  if (typeof result.code !== 'string' || !/^AGENT_[A-Z_]+$/.test(result.code)) {
    throw new Error((message || '拒绝必须是 AGENT_* 码') + '：实际 ' + JSON.stringify(result.code));
  }
  if (Array.isArray(allowedCodes) && allowedCodes.length > 0 && !allowedCodes.includes(result.code)) {
    throw new Error((message || '拒绝码不在允许集合') + '：实际 ' + JSON.stringify(result.code)
      + '，允许 ' + allowedCodes.join('|'));
  }
  return result;
}

function blocked(message) {
  const error = new Error(message || '环境不可用');
  error.code = 'E_ALL_VERIFY_BLOCKED';
  return error;
}

/** 单条用例的原始日志：所有 step 都进 raw.log，报告里只留摘要。 */
function createCaseLog(id) {
  const lines = [];
  function push(text) {
    lines.push('[' + id + '] ' + text);
  }
  return {
    lines,
    step(label, value) {
      const suffix = value === undefined ? '' : ' ' + safeJson(value);
      push('step ' + label + suffix);
    },
    note(text) {
      push('note ' + text);
    },
    fail(error) {
      push('FAIL ' + (error && error.message ? error.message : String(error)));
    },
    pass(detail) {
      push('PASS ' + (detail || ''));
    },
  };
}

/** 有界 JSON：日志里绝不出现临时目录绝对路径。 */
function safeJson(value, maxChars) {
  const limit = Number.isInteger(maxChars) ? maxChars : 600;
  let text;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch (error) {
    text = '<unserializable>';
  }
  if (typeof text !== 'string') text = String(text);
  return text.length > limit ? text.slice(0, limit) + '…' : text;
}

function createRunner(options) {
  const opts = options || {};
  // 证据文件不得出现本机绝对路径：所有写进报告的字符串都过一遍调用方给的脱敏器。
  const sanitize = typeof opts.sanitize === 'function' ? opts.sanitize : ((text) => text);
  const sanitizeDeepValue = (value) => {
    if (typeof value === 'string') return sanitize(value);
    if (Array.isArray(value)) return value.map(sanitizeDeepValue);
    if (value && typeof value === 'object') {
      const out = {};
      for (const [key, item] of Object.entries(value)) out[key] = sanitizeDeepValue(item);
      return out;
    }
    return value;
  };
  const cases = [];
  const logs = [];
  const cleanups = [];

  function define(def) {
    if (!def || typeof def.id !== 'string' || !def.id) throw new Error('用例缺少 id');
    if (cases.some((entry) => entry.id === def.id)) throw new Error('用例 id 重复：' + def.id);
    cases.push(def);
    return def;
  }

  function defineAll(list) {
    for (const def of list || []) define(def);
  }

  function onCleanup(fn) {
    if (typeof fn === 'function') cleanups.push(fn);
  }

  async function runSelected(selected, ctx) {
    const results = [];
    for (const def of selected) {
      const startedAt = Date.now();
      const log = createCaseLog(def.id);
      const base = {
        id: def.id,
        group: def.group || 'core-negative',
        category: def.category || null,
        title: def.title || def.id,
        expected: def.expected || '',
        requires: Array.isArray(def.requires) ? def.requires : [],
      };
      logs.push(...log.lines);
      if (typeof def.run !== 'function') {
        const entry = {
          ...base,
          status: STATUS.NOT_RUN,
          detail: def.reason || '本模式声明不执行',
          observed: null,
          durationMs: Date.now() - startedAt,
        };
        results.push(entry);
        logs.push('[' + def.id + '] NOT_RUN ' + entry.detail);
        continue;
      }
      try {
        const outcome = (await def.run({ ...ctx, log, onCleanup })) || {};
        const entry = {
          ...base,
          status: outcome.status || STATUS.PASS,
          detail: outcome.detail === undefined || outcome.detail === null ? null : sanitize(String(outcome.detail)),
          observed: outcome.observed === undefined ? null : sanitizeDeepValue(outcome.observed),
          durationMs: Date.now() - startedAt,
        };
        results.push(entry);
        log.pass(entry.detail ? String(entry.detail) : '');
      } catch (error) {
        const isBlocked = error && error.code === 'E_ALL_VERIFY_BLOCKED';
        log.fail(error);
        const stackTop = error && error.stack
          ? String(error.stack).split('\n').slice(1, 6).map((line) => line.trim())
          : [];
        results.push({
          ...base,
          status: isBlocked ? STATUS.BLOCKED : STATUS.FAIL,
          detail: sanitize(error && error.message ? String(error.message) : String(error)),
          observed: { stackTop: stackTop.map(sanitize) },
          durationMs: Date.now() - startedAt,
        });
      } finally {
        logs.push(...log.lines.splice(0, log.lines.length));
        // 每个用例结束都清掉自己建的临时工作区，仓库永不落数据。
        while (cleanups.length > 0) {
          const fn = cleanups.pop();
          try {
            fn();
          } catch (error) {
            logs.push('[' + def.id + '] cleanup 失败：' + (error && error.message));
          }
        }
      }
    }
    return results;
  }

  function countsOf(results) {
    const counts = { PASS: 0, FAIL: 0, BLOCKED: 0, NOT_RUN: 0, total: results.length };
    for (const item of results) counts[item.status] = (counts[item.status] || 0) + 1;
    return counts;
  }

  return { define, defineAll, onCleanup, runSelected, countsOf, cases, logs };
}

module.exports = {
  STATUS,
  assert,
  assertEqual,
  assertDeepEqual,
  assertCode,
  assertRejected,
  blocked,
  safeJson,
  createCaseLog,
  createRunner,
};
