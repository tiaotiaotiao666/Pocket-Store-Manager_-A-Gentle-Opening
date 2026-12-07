import { describe, expect, it } from 'vitest';

import {
  AgentConfigurationError,
  TURN_ISSUE_FALLBACK_ACTUAL,
  TURN_ISSUE_FALLBACK_CODE,
  TURN_ISSUE_FALLBACK_EXPECTED,
  TURN_ISSUE_LIMITS,
  composeTurnIssueMessage,
  createTurnIssueTracker,
  formatTurnIssuesForModel,
  normalizeTurnIssue,
  normalizeTurnIssueMessage,
  normalizeTurnIssuePath,
  normalizeTurnIssues,
  repeatPrefix,
  repeatSuffix,
  sanitizeTurnIssueText,
  type TurnIssue,
} from '../src/agent/runtime';
import { FRONTEND_CODE_EDIT_REQUEST_LIMITS } from '../src/agent/frontend-reconstruct/code-edit-contract.generated';
import { FRONTEND_LIMITS } from '../src/agent/frontend-reconstruct/contract.generated';

/*
 * 从 agent-runtime.turn-runner.test.ts 迁出（H7），断言逐字保留。
 *
 * 这里是「429 事故」的修复面：模型连续 5 次撞同一个点，根因是回灌只有 {path, code}。
 * 6 类禁止内容剔除 / 期望-实际对照 / 第 N 次重复升级，全部是这个归一器的契约。
 */

describe('turn-issue：5 类禁止内容必须被剔除', () => {
  it('Windows 绝对路径被剔除，message 仍非空', () => {
    const message = normalizeTurnIssueMessage(
      '第 12 行的组件路径 E:\\智能开店app\\templates\\base\\1.0.0\\src\\pages\\menu\\index.wxml 不存在。',
      'DRAFT_UNKNOWN_COMPONENT',
    );
    expect(message).not.toContain('E:\\');
    expect(message).not.toContain('智能开店app\\templates');
    expect(message).toContain('<路径>');
    expect(message.length).toBeGreaterThan(0);
  });

  it('file:// 与 POSIX 绝对路径被剔除', () => {
    const message = normalizeTurnIssueMessage(
      '参考 file:///C:/Users/dev/app/src/pages/home/index.jsx 与 /Users/dev/project/server/src/app.ts 都读不到。',
      'CODE_EDIT_PATH_FORBIDDEN',
    );
    expect(message).not.toContain('file://');
    expect(message).not.toContain('/Users/dev');
    expect(message.length).toBeGreaterThan(0);
  });

  // 2026-12-07（t39 预检）：POSIX 绝对路径规则曾用通用正则 `\/(?:seg\/)+…`，
  // 会把模型真正需要的相对路由整段吃掉（`GET /api/v1/orders` → `GET <路径>`）。
  // 本组用例把三个方向同时钉住：系统根要剔、相对路由要留、协议相对地址也要剔。
  it('相对路由不被误伤，系统绝对路径仍被剔除', () => {
    const keep = normalizeTurnIssueMessage(
      '应调用 GET /api/v1/orders，取消用 POST /api/v1/orders/:id/cancel。',
      'CODE_EDIT_TOOL_FAILED',
    );
    expect(keep).toContain('/api/v1/orders');
    expect(keep).toContain('/api/v1/orders/:id/cancel');
    expect(keep).not.toContain('<路径>');

    const stripped = normalizeTurnIssueMessage(
      '读 /home/dev/app/pages/home 与 /var/log/smart-store/run.log 都失败。',
      'CODE_EDIT_PATH_FORBIDDEN',
    );
    expect(stripped).not.toContain('/home/dev');
    expect(stripped).not.toContain('/var/log');
  });

  it('内部 http(s) 与协议相对地址都不回灌给模型', () => {
    const internal = normalizeTurnIssueMessage(
      '拉取 https://api.internal:8443/v1/orders 失败。',
      'CODE_EDIT_TOOL_FAILED',
    );
    expect(internal).not.toContain('api.internal');
    expect(internal).toContain('<内部地址已剔除>');

    const protocolRelative = normalizeTurnIssueMessage(
      '引用了 //cdn.example.com/lib/a.js。',
      'CODE_EDIT_FORBIDDEN_CONTENT',
    );
    expect(protocolRelative).not.toContain('cdn.example.com');
    expect(protocolRelative).toContain('<内部地址已剔除>');
  });

  it('UNC 路径被剔除', () => {
    const message = normalizeTurnIssueMessage(
      '工具试图写 \\\\fileserver\\share\\secrets\\env.local，被拒绝。',
      'CODE_EDIT_PATH_TRAVERSAL',
    );
    expect(message).not.toContain('fileserver');
    expect(message).not.toContain('\\\\');
    expect(message.length).toBeGreaterThan(0);
  });

  it('密钥样式被剔除（sk- / Bearer / apiKey=）', () => {
    const message = normalizeTurnIssueMessage(
      '请求头带了 Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 ，环境里 DEEPSEEK sk-live-abcdef123456 与 apiKey=abcd1234efgh 也不该出现。',
      'CODE_EDIT_FORBIDDEN_CONTENT',
    );
    expect(message).not.toContain('sk-live-abcdef123456');
    expect(message).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(message).not.toContain('abcd1234efgh');
    expect(message).toContain('<已脱敏>');
    expect(message.length).toBeGreaterThan(0);
  });

  it('base64 长串与 data URL 被剔除', () => {
    const base64 = 'A'.repeat(120) + 'b3JkZXJpbmctYmFzZQ==';
    const message = normalizeTurnIssueMessage(
      `参考图 data:image/png;base64,${base64} 与裸串 ${base64} 都不该进 issue。`,
      'CODE_EDIT_CONTENT_TOO_LARGE',
    );
    expect(message).not.toContain(base64);
    expect(message).not.toContain('data:image');
    expect(message).toContain('<图片数据已剔除>');
    expect(message.length).toBeGreaterThan(0);
  });

  it('5 类同时出现时全部剔除，且不回退为空 message', () => {
    const raw =
      'E:\\repo\\src\\a.wxml / file:///C:/tmp/b.js \\\\host\\share\\c.txt Bearer abcdefghijklmnop ' +
      'sk-proj-ZZZZZZZZ data:image/webp;base64,' + 'Q'.repeat(80) + ' 报错。';
    const message = normalizeTurnIssueMessage(raw, 'DRIFT_GUARD_CHECK');
    expect(message).not.toMatch(/[A-Za-z]:\\/);
    expect(message).not.toContain('file://');
    expect(message).not.toContain('\\\\');
    expect(message).not.toContain('sk-proj-ZZZZZZZZ');
    expect(message).not.toContain('Q'.repeat(80));
    expect(message.trim().length).toBeGreaterThan(0);
    expect(Array.from(message).length).toBeLessThanOrEqual(TURN_ISSUE_LIMITS.maxMessageChars);
  });

  it('全部内容被剔除后仍有兜底 message（含稳定 code）', () => {
    const message = normalizeTurnIssueMessage('E:\\repo\\src\\a.wxml', 'DRAFT_SCHEMA_INVALID');
    expect(message.length).toBeGreaterThan(0);
    expect(message).toContain('DRAFT_SCHEMA_INVALID');
    expect(message).not.toContain('E:\\');
  });

  it('message 长度上限：超长文本被截断到上限内且保留「期望/实际」', () => {
    const long = '组件 props 与事件声明不一致，'.repeat(60);
    const message = normalizeTurnIssueMessage(long, 'DRAFT_SCHEMA_INVALID');
    expect(Array.from(message).length).toBeLessThanOrEqual(TURN_ISSUE_LIMITS.maxMessageChars);
    expect(message).toContain('期望：');
    expect(message).toContain('实际：');
    // 超长时先砍正文（正文尾部被省略），对照信息必须完整保留
    expect(message.startsWith('组件 props 与事件声明不一致')).toBe(true);
    expect(message).toContain('…');
  });

  it('issue 上限与契约对齐（消息 240 / 条数 8）', () => {
    expect(TURN_ISSUE_LIMITS.maxMessageChars).toBe(FRONTEND_CODE_EDIT_REQUEST_LIMITS.maxIssueMessageChars);
    expect(TURN_ISSUE_LIMITS.maxIssues).toBe(FRONTEND_LIMITS.maxRepairIssues);
    expect(TURN_ISSUE_LIMITS.maxHintChars).toBeLessThanOrEqual(TURN_ISSUE_LIMITS.maxMessageChars);
  });

  it('path / code / severity 归一化：绝对路径退回位置标识、非法码退回稳定码', () => {
    expect(normalizeTurnIssuePath('E:\\repo\\src\\a.wxml')).toBe('$.turn');
    expect(normalizeTurnIssuePath('\\\\host\\share\\a')).toBe('$.turn');
    expect(normalizeTurnIssuePath('/etc/passwd')).toBe('$.turn');
    expect(normalizeTurnIssuePath('src/pages/home/index.wxml')).toBe('src/pages/home/index.wxml');
    expect(normalizeTurnIssuePath('$.draft.pages[0]')).toBe('$.draft.pages[0]');
    expect(normalizeTurnIssuePath('src\\pages\\home\\index.wxml')).toBe('src/pages/home/index.wxml');
    expect(normalizeTurnIssuePath('../../etc/passwd')).toBe('etc/passwd');

    const issue = normalizeTurnIssue({ path: null, code: 'bad-code', message: null, severity: 'critical' });
    expect(issue.path).toBe('$.turn');
    expect(issue.code).toBe('TURN_ISSUE_UNSPECIFIED');
    expect(issue.message.length).toBeGreaterThan(0);
    expect(issue.severity).toBeUndefined();

    const hinted = normalizeTurnIssue({
      path: 'src/pages/home/index.wxml',
      code: 'DRY_RUN_FAILED',
      message: '标签未闭合',
      hint: '<view class="row">…</view>',
      severity: 'high',
    });
    expect(hinted.path).toBe('src/pages/home/index.wxml');
    expect(hinted.code).toBe('DRY_RUN_FAILED');
    expect(hinted.hint).toBe('<view class="row">…</view>');
    expect(hinted.severity).toBe('high');
    expect(hinted.message.startsWith('标签未闭合')).toBe(true);
    expect(hinted.message).toContain('期望');
    expect(hinted.message).toContain('实际');
  });

  it('重复报同一 code+path 时带「第 N 次」并要求换做法', () => {
    const first = normalizeTurnIssue({ path: '$.draft.pages[0]', code: 'DRAFT_UNKNOWN_COMPONENT', message: '组件未注册' });
    expect(first.message.startsWith('组件未注册')).toBe(true);
    expect(first.message).not.toContain('第 1 次');

    const second = normalizeTurnIssue(
      { path: '$.draft.pages[0]', code: 'DRAFT_UNKNOWN_COMPONENT', message: '组件未注册' },
      { previousIssues: [first] },
    );
    expect(second.message).toContain('第 2 次');
    expect(second.message).toContain('换一种做法');
    expect(Array.from(second.message).length).toBeLessThanOrEqual(TURN_ISSUE_LIMITS.maxMessageChars);
  });

  it('tracker 跨轮累积：第三次继续升级计数', () => {
    const tracker = createTurnIssueTracker();
    const input = { path: '$.draft', code: 'DRAFT_SCHEMA_INVALID', message: '结构不对' };
    const first = tracker.normalize([input]);
    expect(first[0]?.message.startsWith('结构不对')).toBe(true);
    expect(first[0]?.message).not.toContain('第 1 次');
    const second = tracker.normalize([input]);
    expect(second[0]?.message).toContain('第 2 次');
    const third = tracker.normalize([input]);
    expect(third[0]?.message).toContain('第 3 次');
    expect(tracker.seen()).toHaveLength(1);
    tracker.reset();
    expect(tracker.seen()).toHaveLength(0);
  });

  it('批量归一化：去重、high 优先、条数封顶', () => {
    const inputs = [
      { path: '$.a', code: 'LOW_ONE', message: '低', severity: 'low' },
      { path: '$.b', code: 'HIGH_ONE', message: '高', severity: 'high' },
      { path: '$.a', code: 'LOW_ONE', message: '低', severity: 'low' },
      { path: '$.c', code: 'MID_ONE', message: '中', severity: 'medium' },
    ];
    const issues = normalizeTurnIssues(inputs);
    expect(issues.map((issue) => issue.code)).toEqual(['HIGH_ONE', 'MID_ONE', 'LOW_ONE']);

    const many = Array.from({ length: 20 }, (_value, index) => ({
      path: `$.items[${index}]`,
      code: `CODE_${'X'.repeat(4)}_${index}`.toUpperCase(),
      message: '候选字段不符合契约',
    }));
    expect(normalizeTurnIssues(many)).toHaveLength(TURN_ISSUE_LIMITS.maxIssues);
    expect(() => normalizeTurnIssues([], { maxIssues: 0 })).toThrow(AgentConfigurationError);
  });

  it('回灌载荷与 tool-executor 错误同形，且不含敏感信息', () => {
    const issues = normalizeTurnIssues([
      { path: 'src/pages/home/index.wxss', code: 'CODE_EDIT_FORBIDDEN_CONTENT', message: '命中 E:\\repo\\src\\a.png', severity: 'medium' },
    ]);
    const payload = JSON.parse(formatTurnIssuesForModel(issues)) as {
      ok: boolean;
      error: { code: string; message: string; details: { issues: TurnIssue[] } };
    };
    expect(payload.ok).toBe(false);
    expect(payload.error.code).toBe('TURN_OUTPUT_INVALID');
    expect(payload.error.details.issues).toHaveLength(1);
    expect(payload.error.message.length).toBeGreaterThan(0);
    expect(JSON.stringify(payload)).not.toContain('E:\\repo');
  });

  it('剔除规则不会误伤正常中文与相对路径', () => {
    const text = '第 12 行的 view 未闭合，请补齐后只重发 src/pages/menu/index.wxml。';
    expect(sanitizeTurnIssueText(text)).toBe(text);
  });

  it('message 必须含「期望 / 实际」两个对照信息', () => {
    const issue = normalizeTurnIssue({
      path: '$.draft.pages[0].regions[2].component',
      code: 'DRAFT_UNKNOWN_COMPONENT',
      message: '组件不在候选清单里',
      expected: 'component 取值来自候选组件清单（例如 product-card）',
      actual: 'component = product-card-x',
    });
    expect(issue.message).toContain('组件不在候选清单里');
    expect(issue.message).toContain('期望：');
    expect(issue.message).toContain('实际：');
    expect(issue.message).toContain('product-card-x');
    expect(Array.from(issue.message).length).toBeLessThanOrEqual(TURN_ISSUE_LIMITS.maxMessageChars);

    // 调用方没给对照信息时，也必须给出「期望/实际」口径，不能只说「不符合契约」
    const bare = normalizeTurnIssue({ path: '$.draft', code: 'DRAFT_SCHEMA_INVALID' });
    expect(bare.message).toContain('期望');
    expect(bare.message).toContain('实际');
    expect(bare.message).toContain('DRAFT_SCHEMA_INVALID');
    expect(bare.message.length).toBeGreaterThan(0);
  });

  it('第 6 类禁止内容：完整源码片段（围栏代码块 / 超长代码行）被剔除', () => {
    const fenced = [
      '模板里出现了整段代码：',
      '```wxml',
      '<view class="menu">',
      '  <block wx:for="{{items}}" wx:key="id">',
      '    <product-card item="{{item}}" bindtap="onTap" />',
      '  </block>',
      '</view>',
      '```',
      '请只返回受控结构。',
    ].join('\n');
    const message = normalizeTurnIssueMessage(fenced, 'CODE_EDIT_FORBIDDEN_CONTENT');
    expect(message).not.toContain('wx:for');
    expect(message).not.toContain('product-card item');
    expect(message).not.toContain('```');
    expect(message).toContain('<代码片段已剔除>');
    expect(message).toContain('请只返回受控结构。');

    const longLine = `看看这行：\n<view class="row"><text class="cell">{{item.name}}</text>${'<text class="cell">{{item.name}}</text>'.repeat(4)}</view>\n请改成受控结构。`;
    const second = normalizeTurnIssueMessage(longLine, 'CODE_EDIT_FORBIDDEN_CONTENT');
    expect(second).not.toContain('{{item.name}}');
    expect(second).toContain('<代码片段已剔除>');
    expect(second).toContain('看看这行：');
  });

  it('所有 message 都是非空中文（含 CJK），不会退化成纯占位符或纯英文码', () => {
    const cases: Array<{ raw: string | null; code: string }> = [
      { raw: null, code: 'DRAFT_SCHEMA_INVALID' },
      { raw: '   ', code: 'DRAFT_SCHEMA_INVALID' },
      { raw: 'E:\\repo\\src\\a.wxml', code: 'CODE_EDIT_PATH_FORBIDDEN' },
      { raw: '\\\\host\\share\\a.txt', code: 'CODE_EDIT_PATH_FORBIDDEN' },
      { raw: 'Bearer abcdefghijklmnop', code: 'CODE_EDIT_FORBIDDEN_CONTENT' },
      { raw: 'PROPS_MISMATCH', code: 'PROPS_MISMATCH' },
    ];
    for (const entry of cases) {
      const message = normalizeTurnIssueMessage(entry.raw, entry.code);
      expect(message.trim().length).toBeGreaterThan(0);
      expect(/[\u4e00-\u9fa5]/.test(message)).toBe(true);
      expect(Array.from(message).length).toBeLessThanOrEqual(TURN_ISSUE_LIMITS.maxMessageChars);
    }
  });

  it('文案拼装只有一处：composeTurnIssueMessage / 兜底常量 / 第 N 次前后缀', () => {
    // ① 「期望/实际」只有这一个拼装点，各链路不许手拼第二份文案。
    expect(composeTurnIssueMessage('组件未注册', '取值来自已注册组件', 'DRAFT 里写了 foo-bar'))
      .toBe('组件未注册（期望：取值来自已注册组件；实际：DRAFT 里写了 foo-bar）');

    // ② 兜底码本身必须合法（大写 + 下划线），否则会被下游的 code 校验再拦一次。
    expect(TURN_ISSUE_FALLBACK_CODE).toMatch(/^[A-Z][A-Z0-9_]{2,63}$/);
    // ③ 兜底文案也必须交代期望/实际，而不是一句「不符合契约」。
    expect(TURN_ISSUE_FALLBACK_EXPECTED.length).toBeGreaterThan(0);
    expect(TURN_ISSUE_FALLBACK_ACTUAL.length).toBeGreaterThan(0);
    const bare = normalizeTurnIssueMessage(null, 'DRAFT_SCHEMA_INVALID');
    expect(bare).toContain('期望：');
    expect(bare).toContain('实际：');

    // ④ 「第 N 次」前后缀：数字要进文案，且后缀必须要求换做法（否则模型只会重放同一请求）。
    expect(repeatPrefix(2)).toContain('2');
    expect(repeatSuffix(2)).toContain('2');
    expect(repeatSuffix(3)).toContain('换一种做法');
  });
});
