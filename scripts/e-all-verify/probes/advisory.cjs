'use strict';

/**
 * A 组（advisory，不阻塞 E1–E4）：基线既有问题的独立确认。
 *
 * 背景：captain 报告 `test/agent-workspace.c4-slice.test.cjs` 在 ed42d53 上即失败于
 * SOURCE_BUNDLE_FILE_HASH_MISMATCH（pages/menu/index.wxml，fixture 声明 1547a4fe… 实际 4545944b…）。
 * 本探针不改任何产品/测试文件，只做三件事证明它是不是"本轮引入"：
 *  1. 静态比对：fixture 里声明的 sha 与实际 Base 真源文件 sha 不一致；
 *  2. 提交范围：ed42d53..HEAD 完全没有触碰 test/fixtures / templates/base / scripts/composer /
 *     desktop/frontend-reconstruct —— 上述不一致只能来自更早的提交；
 *  3. 真跑一次该测试文件，确认失败点与错误码与报告一致。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const fixture = require('../lib/fixture.cjs');
const { assert, assertEqual } = require('../lib/harness.cjs');

const GROUP = 'advisory';
const C4_TEST = path.join('test', 'agent-workspace.c4-slice.test.cjs');
const C4_BUNDLE = path.join('test', 'fixtures', 'workspace-agent', 'c4-manual-slice', 'source-bundle.json');
const BASE_PAGE = path.join('templates', 'base', 'ordering-base', '1.0.0', 'src', 'pages', 'menu', 'index.wxml');
const BASELINE_COMMIT = 'ed42d53';
const UNTOUCHED_PREFIXES = ['test/fixtures', 'templates/base', 'scripts/composer', 'desktop/frontend-reconstruct'];

function sha256Of(file) {
  return 'sha256:' + crypto.createHash('sha256').update(fs.readFileSync(path.join(fixture.REPO, file))).digest('hex');
}

function git(args) {
  return execFileSync('git', args, { cwd: fixture.REPO, encoding: 'utf8' });
}

const CASES = [
  {
    id: 'A01',
    group: GROUP,
    title: '基线既有：c4-slice 的 SOURCE_BUNDLE_FILE_HASH_MISMATCH 不是 E1 引入（fixture 声明 sha 与 Base 真源不一致）',
    expected: 'fixture 声明 sha ≠ Base 真源 sha；ed42d53..HEAD 未触碰相关目录；真跑该测试仍以同一码失败 → 结论 pre-existing',
    run: async ({ log }) => {
      const declaredBundle = JSON.parse(fs.readFileSync(path.join(fixture.REPO, C4_BUNDLE), 'utf8'));
      const declaredEntry = (declaredBundle.files || []).find((item) => item.path === 'pages/menu/index.wxml');
      assert(declaredEntry, 'c4 fixture 的 source-bundle.json 必须登记 pages/menu/index.wxml');
      const declared = declaredEntry.sha256;
      const actual = sha256Of(BASE_PAGE);
      log.step('声明的 sha', declared);
      log.step('实际的 sha', actual);
      assertEqual(declared !== actual, true, 'fixture 声明 sha 与实际 Base 真源一致？那这条"既有问题"就不成立，需重新核对');

      const changedSinceBaseline = git(['diff', '--name-only', BASELINE_COMMIT, 'HEAD', '--', ...UNTOUCHED_PREFIXES])
        .split('\n').map((line) => line.trim()).filter(Boolean);
      log.step(BASELINE_COMMIT + '..HEAD 相关目录的改动', changedSinceBaseline);
      assertEqual(changedSinceBaseline.length, 0,
        '这些目录在 E1 提交里被改过，不能断言是 pre-existing：' + JSON.stringify(changedSinceBaseline));

      const baseFileLastCommit = git(['log', '--oneline', '-1', '--', BASE_PAGE]).trim();
      const isAncestor = (() => {
        try {
          execFileSync('git', ['merge-base', '--is-ancestor', baseFileLastCommit.split(' ')[0], BASELINE_COMMIT],
            { cwd: fixture.REPO });
          return true;
        } catch (error) {
          return false;
        }
      })();
      log.step('Base 真源最后修改', { commit: baseFileLastCommit, ancestorOfBaseline: isAncestor });
      assertEqual(isAncestor, true, 'Base 真源的最后修改必须早于基线提交 ed42d53');

      // 真跑一次该测试文件（只读执行，不改任何文件）。
      let observedCode = null;
      let runtimeExpected = null;
      let runtimeActual = null;
      let tail = '';
      try {
        execFileSync(process.execPath, ['--test', C4_TEST], { cwd: fixture.REPO, encoding: 'utf8', timeout: 180000 });
        log.step('c4-slice 测试', 'PASS（历史问题已不复现）');
      } catch (error) {
        tail = String((error && error.stdout) || '') + String((error && error.stderr) || '');
        const codeMatch = tail.match(/"code":"(SOURCE_[A-Z_]+)"/);
        observedCode = codeMatch ? codeMatch[1] : null;
        const expectedMatch = tail.match(/"expected":"(sha256:[0-9a-f]+)"/);
        const actualMatch = tail.match(/"actual":"(sha256:[0-9a-f]+)"/);
        runtimeExpected = expectedMatch ? expectedMatch[1] : null;
        runtimeActual = actualMatch ? actualMatch[1] : null;
        log.step('c4-slice 测试', {
          exitCode: error && error.status, code: observedCode, expected: runtimeExpected, actual: runtimeActual,
        });
      }
      if (observedCode) {
        assertEqual(observedCode, 'SOURCE_BUNDLE_FILE_HASH_MISMATCH',
          'c4-slice 的失败码与报告不一致（可能是另一个问题）：' + observedCode);
        assertEqual(runtimeExpected, declared, '失败信息里的 expected 必须等于 fixture 声明值');
        assertEqual(Boolean(runtimeActual) && runtimeActual !== runtimeExpected, true,
          '失败信息里必须给出与声明不同的实际摘要');
      }
      return {
        detail: observedCode
          ? '确认 pre-existing：fixture 声明 ' + declared.slice(7, 19) + '… 与 Base 真源 ' + actual.slice(7, 19)
            + '… 已不一致；ed42d53..HEAD 未触碰相关目录；真跑仍失败于 ' + observedCode
            + '（expected ' + String(runtimeExpected).slice(7, 19) + '… ≠ actual ' + String(runtimeActual).slice(7, 19)
            + '…），不阻塞 E1–E4'
          : 'c4-slice 当前通过（历史 staleness 已修复），记录为历史事实',
        observed: {
          declared,
          baseTemplateActual: actual,
          runtimeExpected,
          runtimeActual,
          changedSinceBaseline,
          baseFileLastCommit,
          observedCode,
        },
      };
    },
  },
];

module.exports = { GROUP, CASES };
