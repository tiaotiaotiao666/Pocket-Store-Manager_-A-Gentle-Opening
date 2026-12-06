/**
 * 本轮 UI 修复的回归测试（布局 + 等待引导 + 图片入口）。
 *
 * 只断言「能被浏览器真实验收的因果」：
 * - 等待提示的条件由 `domain/agentWaiting.mjs` 一处推导，状态一变就消失；
 * - 提示只做定位，绝不代替用户确认/应用/生成/导出；
 * - 模板页两条能力（改当前页面、重新匹配候选）都还在，且只有一个输入入口；
 * - 布局规则不允许把中文挤成竖排（换行 + 最小宽度 + 不压缩按钮）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const REPO = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

async function loadWaiting() {
  const mod = await import(pathToFileURL(path.join(REPO, 'src', 'domain', 'agentWaiting.mjs')).href);
  return mod.selectAgentWaitingHint;
}

test('等待提示：门店资料齐全且待确认时，给出「等什么 / 在哪 / 点哪个」和跳转锚点', async () => {
  const selectAgentWaitingHint = await loadWaiting();
  const hint = selectAgentWaitingHint({
    phase: 'store-info',
    agent: { status: 'reviewing', missingFields: [], errors: [] },
    build: { candidates: [], selectedId: '' },
  });
  assert.ok(hint, '资料齐全时必须给出等待提示');
  assert.match(hint.title, /等你确认门店资料/);
  assert.match(hint.detail, /资料无误，继续/, '必须点名要点的按钮');
  assert.equal(hint.jumpId, 'store-info-confirm', '必须给可定位的锚点');
  assert.equal(hint.actionLabel, '前往处理');
});

test('等待提示：资料没齐 / 已确认 / 请求中 / 失败都不提示（不在等用户）', async () => {
  const selectAgentWaitingHint = await loadWaiting();
  const base = { build: { candidates: [], selectedId: '' } };
  assert.equal(selectAgentWaitingHint({ phase: 'store-info', ...base, agent: { status: 'reviewing', missingFields: ['address'], errors: [] } }), null);
  assert.equal(selectAgentWaitingHint({ phase: 'store-info', ...base, agent: { status: 'reviewing', missingFields: [], errors: [{ code: 'X' }] } }), null);
  assert.equal(selectAgentWaitingHint({ phase: 'store-info', ...base, agent: { status: 'confirmed', missingFields: [], errors: [] } }), null);
  assert.equal(selectAgentWaitingHint({ phase: 'store-info', ...base, agent: { status: 'requesting', missingFields: [], errors: [] } }), null);
  assert.equal(selectAgentWaitingHint({ phase: 'store-info', ...base, agent: { status: 'failed', missingFields: [], errors: [] } }), null);
  assert.equal(selectAgentWaitingHint({ phase: 'store-info', ...base, agent: null }), null);
});

test('等待提示：模板阶段按「是否已确认采用」触发，默认预选也要提示，跑请求时不提示', async () => {
  const selectAgentWaitingHint = await loadWaiting();
  const candidates = [{ id: 't1' }, { id: 't2' }];

  // 默认预选第一套（selectedId 有值）——用户还没点「下一步」确认采用，仍然是等在用户。
  const preselected = selectAgentWaitingHint({
    phase: 'template-pick',
    agent: { status: 'confirmed' },
    build: { candidates, selectedId: 't1' },
    presentation: { status: 'idle' },
  });
  assert.ok(preselected, '默认预选不等于已确认采用，必须仍提示');
  assert.equal(preselected.jumpId, 'template-confirm');
  assert.match(preselected.detail, /已为你预选一套页面骨架/);
  assert.match(preselected.detail, /你可以换选，确认采用后才会继续/);
  assert.equal(preselected.actionLabel, '前往处理');

  // 用户换选到别的候选：提示保留（换选不等于确认采用）。
  const reselected = selectAgentWaitingHint({
    phase: 'template-pick',
    build: { candidates, selectedId: 't2' },
    presentation: { status: 'idle' },
  });
  assert.ok(reselected);

  // 没有预选（旧口径）同样提示。
  assert.ok(selectAgentWaitingHint({ phase: 'template-pick', build: { candidates, selectedId: '' }, presentation: { status: 'idle' } }));

  // 重新匹配/修订在跑、还没有候选：不提示，避免和进度条抢注意力。
  assert.equal(selectAgentWaitingHint({ phase: 'template-pick', build: { status: 'building', candidates, selectedId: 't1' }, presentation: { status: 'idle' } }), null);
  assert.equal(selectAgentWaitingHint({ phase: 'template-pick', build: { candidates, selectedId: 't1' }, presentation: { status: 'revising' } }), null);
  assert.equal(selectAgentWaitingHint({ phase: 'template-pick', build: { candidates: [], selectedId: '' }, presentation: { status: 'idle' } }), null);

  // 确认采用后阶段已推进（不再是 template-pick）：提示自然消失。
  assert.equal(selectAgentWaitingHint({ phase: 'prompt-studio', build: { candidates, selectedId: 't1' }, presentation: { status: 'idle' } }), null);
});

test('等待提示：其它阶段一律不提示，不做无依据的入口暗示', async () => {
  const selectAgentWaitingHint = await loadWaiting();
  for (const phase of ['onboarding', 'features', 'image-review', 'deploy', 'workbench']) {
    assert.equal(selectAgentWaitingHint({ phase, agent: { status: 'reviewing', missingFields: [], errors: [] }, build: { candidates: [{ id: 'a' }], selectedId: '' } }), null);
  }
});

test('等待提示条：有可读名称、只做定位，不带确认类动作', () => {
  const source = read('src/components/agent/AgentWaitingHint.jsx');
  assert.match(source, /aria-label="等待你操作"/);
  assert.match(source, /前往处理/);
  assert.match(source, /data-waiting-jump=\{jumpId\}/);
  assert.match(source, /只是帮你定位/, '必须写明不会代替用户点确认');
  assert.doesNotMatch(source, /dispatch\(|confirm\(|apply\(|export\(/i, '提示条不允许自己触发写操作');
});

test('等待提示已接入右侧 Agent 栏，并且 App 的跳转只滚到控件 + 高亮', () => {
  const panel = read('src/components/agent/AgentSidebarPanel.jsx');
  assert.match(panel, /import AgentWaitingHint from '\.\/AgentWaitingHint\.jsx'/);
  assert.match(panel, /<AgentWaitingHint hint=\{waitingHint\} busy=\{busy\} onGo=\{onWaitingGo\} \/>/);

  const app = read('src/App.jsx');
  assert.match(app, /import \{ selectAgentWaitingHint \} from '\.\/domain\/agentWaiting\.mjs'/, '口径只能来自 domain');
  assert.match(app, /selectAgentWaitingHint\(\{/);
  assert.match(app, /onWaitingGo: handleWaitingGo/);
  // 跳转实现收敛在 jumpToControl 里（等待提示与待确认卡片共用同一套滚动+高亮）
  const jump = app.slice(app.indexOf('const jumpToControl'), app.indexOf('const jumpToControl') + 900);
  assert.match(jump, /scrollIntoView/, '跳转要滚到控件');
  assert.match(jump, /classList\.add\('is-jump-flash'\)/, '到达后要有高亮反馈');
  assert.doesNotMatch(jump, /dispatch\(|\.click\(\)/, '跳转不得代替用户点击');
  const handler = app.slice(app.indexOf('const handleWaitingGo'), app.indexOf('const handleWaitingGo') + 200);
  assert.match(handler, /jumpToControl\(jumpId\)/, '等待提示只能走同一条跳转');
});

test('跳转锚点在真实控件上：门店资料确认按钮 + 模板确认采用「下一步」+ 模板换选「就用这套」', () => {
  assert.match(read('src/components/agent/StoreInfoActionBar.jsx'), /data-jump-id="store-info-confirm"/);
  // 等待提示的锚点必须是真正推进阶段的按钮（CONFIRM_TEMPLATE），不是只改 selectedId 的「就用这套」。
  assert.match(read('src/components/flow/SatisfactionPrompt.jsx'), /data-jump-id="template-confirm"/);
  assert.match(read('src/components/flow/TemplateGallery.jsx'), /data-jump-id="template-apply"/);
});

test('模板页仍然只有一个模板修改入口（能力没被删掉，也没多出第二个浮层）', () => {
  const gallery = read('src/components/flow/TemplateGallery.jsx');
  const mounts = gallery.match(/<TemplateRevisePanel/g) || [];
  assert.equal(mounts.length, 1, '模板修改入口只能有一个');
  assert.match(gallery, /onRevise=\{onRevise\}/);
  assert.match(gallery, /onRefine=\{onRefine\}/, '重新匹配候选入口必须保留');
  assert.match(gallery, /aria-label=\{`就用这套：\$\{selected\.name\}`\}/);
});

test('布局：模板详情单列排列，标题与预览按钮分列两侧，不重叠', () => {
  const preview = read('src/styles/preview.css');
  const gallery = read('src/components/flow/TemplateGallery.jsx');
  assert.match(preview, /\.template-gallery \.template-detail \{[^}]*display: flex;/);
  assert.match(preview, /\.template-gallery \.template-detail \{[^}]*flex-direction: column;/);
  assert.match(preview, /\.template-detail-head \{[^}]*justify-content: space-between;/);
  assert.match(preview, /\.template-detail-head \{[^}]*flex-wrap: wrap;/);
  assert.match(preview, /\.template-gallery \.template-detail-launch \.preview-launch-btn \{[^}]*font-size: 13\.5px;/);
  assert.match(gallery, /className="template-detail-head"/);
  assert.match(gallery, /className="template-detail-launch"/);

  const flow = read('src/styles/flow.css');
  assert.match(flow, /\.template-gallery \.satisfy-prompt \{[^}]*flex-wrap: wrap;/);
  assert.match(flow, /\.template-gallery \.satisfy-prompt-action \{[^}]*white-space: nowrap;/);
  assert.match(flow, /\.template-gallery \.template-revise \{[^}]*box-shadow: none;/, '修改入口不再用浮层式投影');
  assert.match(flow, /\[data-jump-id\]\.is-jump-flash/);
});

test('本轮图片：0 张时不渲染任何面板，入口是输入区工具行的「＋ 上传图片」', () => {
  const source = read('src/components/agent/AgentChatAttachments.jsx');
  // 0 张时只留隐藏 input：不出现标题、用途说明、大卡片
  assert.match(source, /list\.length === 0 \? \(activeError \? ' is-error' : ' is-bare'\)/, '0 张走 is-bare，不占高度');
  assert.match(source, /\{list\.length === 0 \? null : \(/, '0 张时不渲染卡片内容');
  assert.doesNotMatch(source, /\bexpanded\b/, '旧的「用途说明展开」状态已移除');

  // 上传入口在输入区工具行里，通过 triggerRef 复用同一套校验
  assert.match(source, /open: \(\) => inputRef\.current\?\.click\(\)/, '上传入口复用隐藏 input');
  assert.match(source, /ingest: \(files\) => \{/, '拖拽入口复用同一条校验链路');
  assert.match(source, /title=\{KIND_CONFIG\[item\]\.hint\}/, '用途说明可发现');
  assert.match(source, /aria-label=\{`移除\$\{item\.name \|\| '已选图片'\}`\}/, '逐张删除必须保留');
  assert.match(source, /AGENT_IMAGE_LIMITS\.maxTotalImages/, '数量上限仍复用同一份限制');

  const panel = read('src/components/agent/AgentSidebarPanel.jsx');
  assert.match(panel, /aria-label="上传图片"/, '工具行按钮要有可读名称');
  assert.match(panel, /title="上传图片（最多 3 张）/, '用途说明走悬浮提示');
  assert.match(panel, /attachTriggerRef\.current\?\.open\(\)/);
  assert.match(panel, /attachTriggerRef\.current\?\.ingest\(event\.dataTransfer\?\.files\)/, '拖拽仍然可用');
  assert.match(panel, /triggerRef=\{attachTriggerRef\}/);

  const composer = read('src/components/chat/Composer.jsx');
  assert.match(composer, /\{actions \? <span className="composer-tools">/, '按钮渲染在输入框工具行内');

  const css = read('src/styles/agent-sidebar.css');
  assert.match(css, /\.agent-chat-attachments\.is-bare \{[^}]*height: 0;/, '0 张时不占高度');
  assert.match(css, /\.agent-chat-attachments\.is-error \{[^}]*border-style: solid;/, '上传失败提示必须还能看见');
});

test('本轮图片：有图态标题单行、标签换行，中文不被挤成竖排，说明最多两行', () => {
  const css = read('src/styles/agent-sidebar.css');
  assert.match(css, /\.agent-chat-attachments-title \{[^}]*white-space: nowrap;/, '标题必须单行，不得一字一行');
  assert.match(css, /\.agent-chat-attachments-title \{[^}]*flex: 0 0 auto;/, '标题不得被标签挤压缩窄');
  assert.match(css, /\.agent-chat-attachments-kinds \{[^}]*flex-wrap: wrap;/, '用途标签整体换行而不是压缩标题');
  assert.match(css, /\.agent-chat-attachments-kind \{[^}]*white-space: nowrap;/, '单个用途标签不得断行');
  assert.match(css, /\.agent-chat-attachments-hint \{[^}]*-webkit-line-clamp: 2;/, '有图态说明最多两行');
  assert.match(css, /\.agent-chat-attachment-name \{[^}]*text-overflow: ellipsis;/, '文件名超长省略而不是撑破面板');
});

test('等待提示：参考图候选待采用、导出前体检待处理也必须走到同一张提示卡', async () => {
  const selectAgentWaitingHint = await loadWaiting();

  const adopt = selectAgentWaitingHint({
    phase: 'template-pick',
    build: { candidates: [], selectedId: '' },
    presentation: { status: 'idle' },
    frontend: { canAdopt: true, busy: false },
  });
  assert.equal(adopt?.jumpId, 'frontend-candidates', '候选待采用要指向真实采用入口');
  assert.match(adopt.title, /等你确认/);
  assert.match(adopt.detail, /需要你确认后才会继续/, '提示必须直说「要你确认才会继续」');
  assert.match(adopt.detail, /采用/, '要说清点哪个按钮才会写进项目');

  // 正在跑 / 已经采用 / 没有候选：都不是「等你」
  assert.equal(selectAgentWaitingHint({
    phase: 'template-pick',
    build: { candidates: [] },
    frontend: { canAdopt: false, busy: true },
  }), null);

  const idle = selectAgentWaitingHint({ phase: 'deploy', deploy: { preflight: { status: 'idle' } } });
  assert.equal(idle?.jumpId, 'export-preflight');
  assert.match(idle.detail, /需要你确认后才会继续/);
  const failed = selectAgentWaitingHint({ phase: 'deploy', deploy: { preflight: { status: 'failed' } } });
  assert.equal(failed?.jumpId, 'export-preflight', '体检失败也要能一键回到体检区');
  const pendingAck = selectAgentWaitingHint({
    phase: 'deploy',
    deploy: { preflight: { status: 'done', errors: [{ code: 'E' }], warns: [], acknowledged: [] } },
  });
  assert.equal(pendingAck?.jumpId, 'export-preflight', '风险项没勾选等于还在等用户');
  assert.match(pendingAck.title, /等你确认/);

  // 体检中 / 体检通过且没有待确认项：不提示
  assert.equal(selectAgentWaitingHint({ phase: 'deploy', deploy: { preflight: { status: 'checking' } } }), null);
  assert.equal(selectAgentWaitingHint({
    phase: 'deploy',
    deploy: { preflight: { status: 'done', errors: [], warns: [], acknowledged: [] } },
  }), null);

  // 与其它阶段不串味
  assert.equal(selectAgentWaitingHint({ phase: 'home', agent: { status: 'reviewing', missingFields: [], errors: [] } }), null);
});

test('等待提示：每个阶段最多一张卡，jumpId 不重复，接线只来自 App', () => {
  const panel = read('src/components/agent/AgentSidebarPanel.jsx');
  const hints = panel.match(/<AgentWaitingHint/g) || [];
  assert.equal(hints.length, 1, '侧栏只能有一处等待提示');
  const app = read('src/App.jsx');
  assert.match(app, /frontend: frontendView/, '候选前端等待态用真实视图模型判断');
  assert.match(app, /deploy: state\.deploy/, '导出等待态用真实导出状态判断');
});

test('高亮反馈：闪两下，减少动态效果时退化成稳定高亮', () => {
  const flow = read('src/styles/flow.css');
  assert.match(flow, /@keyframes jump-flash-twice/, '要有闪烁关键帧');
  assert.match(flow, /\[data-jump-id\]\.is-jump-flash \{[^}]*animation: jump-flash-twice [\d.]+s [a-z-]+ 2;/, '必须闪两下');
  assert.match(flow, /@media \(prefers-reduced-motion: reduce\) \{\s*\[data-jump-id\]\.is-jump-flash \{[^}]*animation: none;/, '减少动效时不要闪');
  const app = read('src/App.jsx');
  // 类名要留够两次动画的时间再撤掉，否则只看到一下
  assert.match(app, /classList\.add\('is-jump-flash'\)/);
  assert.match(app, /setTimeout\(\(\) => node\.classList\.remove\('is-jump-flash'\), 1600\)/);
});
test('修改结果面板：标签、路径与撤销按钮文字必须加深，不能发白', () => {
  const flow = read('src/styles/flow.css');
  assert.match(flow, /\.template-gallery \.template-revise-change-label \{[^}]*color: var\(--ink\)/);
  assert.match(flow, /\.template-gallery \.template-revise-change-path \{[^}]*color: var\(--accent-strong\)/);
  assert.match(flow, /\.template-gallery \.template-revise-status \{[^}]*color: var\(--ink\)/);
  assert.match(flow, /\.template-gallery \.template-revise-undo \{[^}]*color: var\(--ink-soft\)/);
  assert.match(flow, /\.template-gallery \.template-revise-changes \{[^}]*background: var\(--bg-sunken\)/);
});
test('模板页提示：修改或切换模板后提醒再次点击预览新模块', () => {
  const gallery = read('src/components/flow/TemplateGallery.jsx');
  const preview = read('src/styles/preview.css');
  assert.match(gallery, /template-relaunch-hint/);
  assert.match(gallery, /修改或切换模板后/);
  assert.match(gallery, /再次点击「预览新模块」/);
  assert.match(preview, /\.template-detail-hint \{[^}]*background: var\(--bg-sunken\)/);
});
