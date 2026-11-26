'use strict';

/**
 * Runtime 失败体脱敏（E 阶段 T2 §7）。
 *
 * 失败必须**保留真实 code/message**（不能因为怕泄露就退化成“出错了”），
 * 但 message/issue.message 里不得出现：
 * - API Key（`sk-...`、`Bearer ...`、`api_key=...`）；
 * - 图片 data URL 与裸 base64 正文；
 * - 本机绝对路径（`C:\...`、`\\server\...`、`/Users/...`）；
 * - 完整 prompt（调用方负责只传摘要；这里再按字符上限兜底）。
 *
 * 纯函数，不读文件、不写日志、不碰 Electron。
 */

const MAX_MESSAGE_CHARS = 240;
const MIN_MESSAGE_CHARS = 16;

const REDACTED = Object.freeze({
  key: '<redacted-key>',
  dataUrl: '<redacted-image-data-url>',
  base64: '<redacted-base64>',
  path: '<redacted-path>',
  prompt: '<redacted-prompt>',
});

/** 提示词片段至少要这么长才值得逐字剔除（更短的片段会误伤正常错误文本）。 */
const MIN_PROMPT_FRAGMENT_CHARS = 12;

/**
 * 顺序有意义：先干掉 data URL（它包含最长 base64），再 key，再裸 base64，最后路径
 * （路径规则会吃掉 `<redacted-...>` 里的尖括号吗？不会：占位符里没有盘符/根目录前缀）。
 */
const RULES = Object.freeze([
  {
    id: 'data_url',
    pattern: /data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{16,}/gi,
    replacement: REDACTED.dataUrl,
  },
  {
    id: 'api_key',
    pattern: /\bsk-[A-Za-z0-9_-]{8,}\b/g,
    replacement: REDACTED.key,
  },
  {
    id: 'bearer',
    pattern: /\bbearer\s+[A-Za-z0-9._-]{12,}/gi,
    replacement: 'bearer ' + REDACTED.key,
  },
  {
    id: 'key_assignment',
    pattern: /\b(api[_-]?key|authorization|deepseek_api_key)\b\s*[:=]\s*[^\s,;)]+/gi,
    replacement: '$1=' + REDACTED.key,
  },
  {
    id: 'absolute_path_windows',
    pattern: /\b[A-Za-z]:[\\/][^\s"',;)]*/g,
    replacement: REDACTED.path,
  },
  {
    id: 'absolute_path_unc',
    pattern: /\\\\[A-Za-z0-9._$-]+[\\/][^\s"',;)]*/g,
    replacement: REDACTED.path,
  },
  {
    id: 'absolute_path_posix',
    pattern: /\b\/(?:home|Users|root|var|tmp|opt|private|mnt|Volumes)\/[^\s"',;)]*/g,
    replacement: REDACTED.path,
  },
  {
    id: 'file_url',
    pattern: /\bfile:\/\/[^\s"',;)]*/gi,
    replacement: REDACTED.path,
  },
  {
    id: 'raw_base64',
    pattern: /[A-Za-z0-9+/]{120,}={0,2}/g,
    replacement: REDACTED.base64,
  },
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function resolveMaxChars(value) {
  return Number.isInteger(value) && value >= MIN_MESSAGE_CHARS ? value : MAX_MESSAGE_CHARS;
}

/**
 * 脱敏 + 折叠空白 + 字符上限。
 * @param {string} value
 * @param {{maxChars?: number, promptFragments?: string[]}} [options]
 *   `promptFragments`：本轮 prompt/utterance 原文；命中即整段替换成 `<redacted-prompt>`
 *   （上游把请求体回显进错误信息时，失败体绝不能变成“完整 prompt 备份”）。
 * @returns {{text: string, redacted: boolean, truncated: boolean, reasons: string[]}}
 */
function scrubText(value, options) {
  const opts = isPlainObject(options) ? options : {};
  const maxChars = resolveMaxChars(opts.maxChars);
  let text = typeof value === 'string' ? value : (value === undefined || value === null ? '' : String(value));
  const reasons = [];
  for (const rule of RULES) {
    rule.pattern.lastIndex = 0;
    if (!rule.pattern.test(text)) {
      rule.pattern.lastIndex = 0;
      continue;
    }
    rule.pattern.lastIndex = 0;
    text = text.replace(rule.pattern, rule.replacement);
    if (!reasons.includes(rule.id)) reasons.push(rule.id);
  }
  text = text.replace(/\s+/g, ' ').trim();
  const fragments = Array.isArray(opts.promptFragments) ? opts.promptFragments : [];
  for (const fragment of fragments) {
    if (typeof fragment !== 'string') continue;
    const normalized = fragment.replace(/\s+/g, ' ').trim();
    if (normalized.length < MIN_PROMPT_FRAGMENT_CHARS) continue;
    if (!text.includes(normalized)) continue;
    text = text.split(normalized).join(REDACTED.prompt);
    if (!reasons.includes('prompt_fragment')) reasons.push('prompt_fragment');
  }
  text = text.replace(/\s+/g, ' ').trim();
  let truncated = false;
  const chars = Array.from(text);
  if (chars.length > maxChars) {
    text = chars.slice(0, Math.max(0, maxChars - 1)).join('') + '…';
    truncated = true;
  }
  return { text, redacted: reasons.length > 0, truncated, reasons };
}

/** 失败 message：永远返回非空、有界、脱敏的字符串（保留真实原因）。 */
function scrubMessage(value, options) {
  const scrubbed = scrubText(value, options);
  return scrubbed.text === '' ? '运行时错误（详情已被脱敏）' : scrubbed.text;
}

/**
 * issues 只脱敏 message 字段，其余键（code/nextAction/step/file/line/severity）原样保留：
 * 模型必须能看到 `EVIDENCE_STALE_RERUN_CHECKS` + `nextAction` 才能自我修复。
 */
function scrubIssues(issues, options) {
  if (!Array.isArray(issues)) return [];
  return issues.filter((issue) => isPlainObject(issue)).map((issue) => {
    const copy = { ...issue };
    if (typeof copy.message === 'string') copy.message = scrubMessage(copy.message, options);
    return copy;
  });
}

module.exports = {
  MAX_MESSAGE_CHARS,
  REDACTED,
  scrubText,
  scrubMessage,
  scrubIssues,
};
