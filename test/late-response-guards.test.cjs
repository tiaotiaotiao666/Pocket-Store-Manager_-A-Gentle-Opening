const test = require('node:test');
const assert = require('node:assert/strict');

const { createInitialState, reducer } = require('../src/state/sessionMachine.mjs');
const { PHASES } = require('../src/state/constants.mjs');

/**
 * C0-B：迟到响应的副作用拦截。
 *
 * 四个典型场景：A 未回切 B、A→B→A、两个项目相同 revision、撤销/外部修改后旧响应。
 * 断言口径统一为「副作用被拦下」，而不是「界面卡片没显示」。
 */

function baseState(activeId = 'p_aaaaaaaa1111') {
  const state = createInitialState();
  return { ...state, project: { ...state.project, status: 'ready', activeId } };
}

function currentRevision(state) {
  return Number.isInteger(state.project.contentRevision) ? state.project.contentRevision : 0;
}

function startTurn(state, projectId, requestId = 'req_aaaaaaaa') {
  return reducer(state, {
    type: 'AGENT_CHAT_REQUEST_START',
    projectId,
    requestId,
    utterance: '把店名改成云栖小馆',
    actionKind: 'app-assistant',
    contextRevision: currentRevision(state),
    phase: state.phase,
  });
}

function openProject(state, projectId) {
  const requested = reducer(state, { type: 'PROJECT_OPEN_REQUEST', projectId });
  return reducer(requested, { type: 'PROJECT_OPEN_SUCCESS', projectId, doc: { schemaVersion: 1 } });
}

function changeSet() {
  return [{
    opId: 'op_1',
    op: 'field.set',
    fieldId: 'store.name',
    value: '云栖小馆',
    evidence: { source: 'utterance', excerpt: '把店名改成云栖小馆' },
  }];
}

test('A 未回切 B：晚到的导航动作不会把当前项目拽到别的阶段', () => {
  const started = startTurn(baseState('p_aaaaaaaa1111'), 'p_aaaaaaaa1111');
  const switched = openProject(started, 'p_bbbbbbbb2222');
  const otherPhase = switched.phase === PHASES.PROMPT_STUDIO ? PHASES.STORE_INFO : PHASES.PROMPT_STUDIO;

  const late = reducer(switched, {
    type: 'AGENT_TURN_NAVIGATE',
    phase: otherPhase,
    projectId: 'p_aaaaaaaa1111',
    requestId: 'req_aaaaaaaa',
  });
  assert.deepEqual(late, switched, '不属于当前项目的导航必须整条丢弃');

  const sameProjectState = startTurn(baseState('p_aaaaaaaa1111'), 'p_aaaaaaaa1111');
  const sameProject = reducer(sameProjectState, {
    type: 'AGENT_TURN_NAVIGATE',
    phase: PHASES.PROMPT_STUDIO,
    projectId: 'p_aaaaaaaa1111',
    requestId: 'req_aaaaaaaa',
  });
  assert.equal(sameProject.phase, PHASES.PROMPT_STUDIO, '同一项目同一请求仍然要能自动导航');
});

test('A→B→A：回到原项目后，旧一轮的字段批次不能写回', () => {
  const started = startTurn(baseState('p_aaaaaaaa1111'), 'p_aaaaaaaa1111');
  const away = openProject(started, 'p_bbbbbbbb2222');
  const back = openProject(away, 'p_aaaaaaaa1111');
  const late = reducer(back, {
    type: 'APP_ASSISTANT_CHANGES_APPLY',
    proposalId: 'proposal_late',
    requestId: 'req_aaaaaaaa',
    projectId: 'p_aaaaaaaa1111',
    baseContextRevision: 0,
    changes: changeSet(),
  });
  // 回到原项目后这一轮已经被弃置，旧批次仍然不许写进来。
  assert.deepEqual(late, back, '旧一轮的批次必须被丢弃');
});

test('相同 revision 不同项目：只靠 revision 会串写，projectId 必须参与判定', () => {
  const started = startTurn(baseState('p_aaaaaaaa1111'), 'p_aaaaaaaa1111');
  const away = openProject(started, 'p_bbbbbbbb2222');
  const revision = currentRevision(away);

  const crossProject = reducer(away, {
    type: 'APP_ASSISTANT_CHANGES_APPLY',
    proposalId: 'proposal_cross',
    requestId: 'req_aaaaaaaa',
    projectId: 'p_aaaaaaaa1111',
    baseContextRevision: revision,
    changes: changeSet(),
  });
  assert.deepEqual(crossProject, away, '不同项目的批次不能写进当前项目');
  assert.notEqual(crossProject.store.name, '云栖小馆');

  const sameProjectState = startTurn(baseState('p_bbbbbbbb2222'), 'p_bbbbbbbb2222');
  const sameProject = reducer(sameProjectState, {
    type: 'APP_ASSISTANT_CHANGES_APPLY',
    proposalId: 'proposal_same',
    requestId: 'req_aaaaaaaa',
    projectId: 'p_bbbbbbbb2222',
    baseContextRevision: currentRevision(sameProjectState),
    changes: changeSet(),
  });
  assert.equal(sameProject.store.name, '云栖小馆', '同项目同请求仍然要写入');
});

test('外部修改/撤销后 revision 变了，旧响应不得覆盖', () => {
  const started = startTurn(baseState('p_aaaaaaaa1111'), 'p_aaaaaaaa1111');
  const bumped = {
    ...started,
    project: { ...started.project, contentRevision: currentRevision(started) + 3 },
  };
  const stale = reducer(bumped, {
    type: 'APP_ASSISTANT_CHANGES_APPLY',
    proposalId: 'proposal_stale',
    requestId: 'req_aaaaaaaa',
    projectId: 'p_aaaaaaaa1111',
    baseContextRevision: currentRevision(started),
    changes: changeSet(),
  });
  assert.deepEqual(stale, bumped, 'revision 已前进时旧批次必须拒绝');
});

test('项目打开的迟到结果：只有当前目标才能落地', () => {
  const initial = baseState('p_aaaaaaaa1111');
  const requestedB = reducer(initial, { type: 'PROJECT_OPEN_REQUEST', projectId: 'p_bbbbbbbb2222' });
  assert.equal(requestedB.project.pendingOpenId, 'p_bbbbbbbb2222', '发起打开要记住目标是哪个项目');

  const staleSuccess = reducer(requestedB, {
    type: 'PROJECT_OPEN_SUCCESS',
    projectId: 'p_aaaaaaaa1111',
    doc: { schemaVersion: 1 },
  });
  assert.deepEqual(staleSuccess, requestedB, '旧项目的读取结果不能顶掉新的点击');

  const staleFailure = reducer(requestedB, {
    type: 'PROJECT_OPEN_FAILURE',
    projectId: 'p_aaaaaaaa1111',
    error: { code: 'PROJECT_READ_FAILED', message: '读取失败' },
  });
  assert.deepEqual(staleFailure, requestedB, '旧项目的失败也不能覆盖新的加载状态');

  const fresh = reducer(requestedB, {
    type: 'PROJECT_OPEN_SUCCESS',
    projectId: 'p_bbbbbbbb2222',
    doc: { schemaVersion: 1 },
  });
  assert.equal(fresh.project.activeId, 'p_bbbbbbbb2222');
  assert.equal(fresh.project.pendingOpenId, null, '落地后要清掉目标');
});
