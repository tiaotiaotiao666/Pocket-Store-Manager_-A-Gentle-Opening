/*
 * 口袋店长 · 只读管理台（/admin）。
 *
 * 约束：
 * - 同源静态页面，所有真实数据来自受保护的 /api/v1/admin/**（PlatformAdminGuard）。
 * - Session 只放 sessionStorage，不写 URL、不写 localStorage、不打印到控制台。
 * - 页面里没有任何管理员标记、Token、Key；管理员身份只由服务端数据库决定。
 * - 本阶段没有写操作：不渲染任何启用/禁用/删除/充值/改密钥控件。
 * - 动态文本一律走 textContent，绝不把接口字符串拼进 innerHTML。
 * - 401 / 403 / 503 / 其他错误分别呈现；403 与 503 不做自动循环重试。
 */
(function () {
  'use strict';

  var SESSION_KEY = 'pocket-store-admin.session';
  var API_BASE = '/api/v1';
  var PAGE_SIZE = 20;
  var MAX_PAGE = 1000;

  var state = {
    token: null,
    tab: 'overview',
    pages: {},
    filters: { from: '', to: '', provider: '', model: '', operation: '', status: '' },
    busy: false,
  };

  // ---------------------------------------------------------------- helpers

  function el(tag, props, children) {
    var node = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (key) {
        var value = props[key];
        if (value === undefined || value === null || value === false) return;
        if (key === 'className') node.className = value;
        else if (key === 'text') node.textContent = String(value);
        else if (key === 'hidden') node.hidden = Boolean(value);
        else if (key === 'disabled') node.disabled = Boolean(value);
        else if (key.indexOf('data-') === 0) node.setAttribute(key, String(value));
        else node.setAttribute(key, String(value));
      });
    }
    (Array.isArray(children) ? children : children === undefined ? [] : [children]).forEach(function (child) {
      if (child === null || child === undefined || child === false) return;
      node.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
    });
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function byId(id) {
    return document.getElementById(id);
  }

  /** 只做展示用格式化：数字、字节、时间；不改变语义，不拼接 HTML。 */
  function num(value) {
    if (value === null || value === undefined || value === '') return '—';
    var parsed = Number(value);
    return Number.isFinite(parsed) ? String(parsed) : '—';
  }

  function bytes(value) {
    var parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) return '—';
    if (parsed < 1024) return parsed + ' B';
    if (parsed < 1024 * 1024) return (parsed / 1024).toFixed(1) + ' KiB';
    if (parsed < 1024 * 1024 * 1024) return (parsed / 1024 / 1024).toFixed(1) + ' MiB';
    return (parsed / 1024 / 1024 / 1024).toFixed(2) + ' GiB';
  }

  function time(value) {
    if (!value) return '—';
    var date = new Date(value);
    if (Number.isNaN(date.getTime())) return '—';
    return date.toISOString().replace('T', ' ').replace(/\.\d+Z$/, 'Z');
  }

  function text(value) {
    if (value === null || value === undefined || value === '') return '—';
    return String(value);
  }

  // ---------------------------------------------------------------- session

  function readToken() {
    try {
      var raw = window.sessionStorage.getItem(SESSION_KEY);
      return typeof raw === 'string' && raw ? raw : null;
    } catch (error) {
      return null;
    }
  }

  function writeToken(token) {
    try {
      window.sessionStorage.setItem(SESSION_KEY, token);
      return true;
    } catch (error) {
      return false;
    }
  }

  function clearToken() {
    try {
      window.sessionStorage.removeItem(SESSION_KEY);
    } catch (error) {
      /* sessionStorage 不可用时无需处理 */
    }
    state.token = null;
  }

  // ---------------------------------------------------------------- request

  function request(path, params) {
    var url = API_BASE + path;
    var query = [];
    Object.keys(params || {}).forEach(function (key) {
      var value = params[key];
      if (value === undefined || value === null || value === '') return;
      query.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(value)));
    });
    if (query.length > 0) url += '?' + query.join('&');

    var headers = { Accept: 'application/json' };
    if (state.token) headers.Authorization = 'Bearer ' + state.token;

    return fetch(url, { method: 'GET', headers: headers, cache: 'no-store', credentials: 'omit' })
      .then(function (response) {
        return response
          .text()
          .then(function (raw) {
            var body = null;
            try {
              body = raw ? JSON.parse(raw) : null;
            } catch (error) {
              body = null;
            }
            return { status: response.status, ok: response.ok, body: body };
          });
      })
      .catch(function () {
        return { status: 0, ok: false, body: null, networkError: true };
      });
  }

  /** 把响应归类成页面要呈现的状态；绝不把上游原文回显给用户。 */
  function classify(result) {
    if (result.networkError || result.status === 0) {
      return { kind: 'network', status: 0, code: 'NETWORK_ERROR', message: '连不上服务端，请检查网络后手动重试。' };
    }
    var code = result.body && typeof result.body.code === 'string' ? result.body.code : '';
    if (result.status === 401) {
      return { kind: 'unauthenticated', status: 401, code: code, message: '未登录或会话已失效。' };
    }
    if (result.status === 403) {
      return { kind: 'forbidden', status: 403, code: code, message: '已登录，但当前账号不是平台管理员。' };
    }
    if (result.status === 503) {
      return { kind: 'unavailable', status: 503, code: code, message: '暂时无法核实管理员身份。' };
    }
    return {
      kind: 'error',
      status: result.status,
      code: code,
      message: '接口返回 HTTP ' + result.status + (code ? '（' + code + '）' : '') + '。',
    };
  }

  // ---------------------------------------------------------------- chrome

  function showLogin(errorMessage) {
    byId('login-panel').hidden = false;
    byId('status-panel').hidden = true;
    byId('app-panel').hidden = true;
    byId('logout-button').hidden = true;
    byId('refresh-button').hidden = true;
    var badge = byId('session-badge');
    badge.className = 'badge badge-muted';
    badge.textContent = '未登录';
    var error = byId('login-error');
    if (errorMessage) {
      error.hidden = false;
      error.textContent = errorMessage;
    } else {
      error.hidden = true;
      error.textContent = '';
    }
  }

  function showStatus(kind, message, detail, options) {
    var opts = options || {};
    byId('login-panel').hidden = true;
    byId('app-panel').hidden = true;
    byId('status-panel').hidden = false;
    byId('status-title').textContent =
      kind === 'unauthenticated' ? '需要登录'
        : kind === 'forbidden' ? '不是平台管理员'
          : kind === 'unavailable' ? '暂时无法核实身份'
            : '请求失败';
    byId('status-message').textContent = message;
    byId('status-detail').textContent = detail || '';
    // 403 / 503 只提供**手动**重试，绝不自动循环。
    byId('status-retry').hidden = opts.retry !== true;
    byId('status-login').hidden = opts.login !== true;
    byId('logout-button').hidden = !state.token;
    byId('refresh-button').hidden = true;
    var badge = byId('session-badge');
    badge.className = state.token ? 'badge badge-warn' : 'badge badge-muted';
    badge.textContent = state.token ? '已登录' : '未登录';
  }

  function showApp() {
    byId('login-panel').hidden = true;
    byId('status-panel').hidden = true;
    byId('app-panel').hidden = false;
    byId('logout-button').hidden = false;
    byId('refresh-button').hidden = false;
    var badge = byId('session-badge');
    badge.className = 'badge badge-ok';
    badge.textContent = '已登录';
  }

  function setTabs() {
    var tabs = byId('tabs').querySelectorAll('.tab');
    Array.prototype.forEach.call(tabs, function (tab) {
      var active = tab.getAttribute('data-tab') === state.tab;
      tab.className = active ? 'tab is-active' : 'tab';
    });
  }

  function pageState(tab) {
    if (!state.pages[tab]) state.pages[tab] = { page: 1, pageSize: PAGE_SIZE };
    return state.pages[tab];
  }

  function bodyNode() {
    return byId('tab-body');
  }

  function renderState(message, isError) {
    var body = bodyNode();
    clear(body);
    body.appendChild(el('div', { className: isError ? 'state is-error' : 'state', text: message }));
  }

  function renderError(info) {
    var body = bodyNode();
    clear(body);
    body.appendChild(el('div', { className: 'state is-error', text: info.message }));
    body.appendChild(el('p', { className: 'hint', text: info.code ? '错误码：' + info.code : '未返回错误码。' }));
    body.appendChild(el('button', { type: 'button', className: 'ghost', text: '手动重试', id: 'tab-retry' }));
    byId('tab-retry').addEventListener('click', function () {
      loadTab();
    });
  }

  function pager(tab, total) {
    var page = pageState(tab);
    var totalPages = Math.max(1, Math.min(MAX_PAGE, Math.ceil((Number(total) || 0) / page.pageSize)));
    var node = el('div', { className: 'pager' });
    var prev = el('button', { type: 'button', className: 'ghost', text: '上一页', disabled: page.page <= 1 });
    var next = el('button', { type: 'button', className: 'ghost', text: '下一页', disabled: page.page >= totalPages });
    prev.addEventListener('click', function () {
      if (page.page > 1) {
        page.page -= 1;
        loadTab();
      }
    });
    next.addEventListener('click', function () {
      if (page.page < totalPages) {
        page.page += 1;
        loadTab();
      }
    });
    node.appendChild(prev);
    node.appendChild(el('span', { text: '第 ' + page.page + ' / ' + totalPages + ' 页 · 共 ' + num(total) + ' 条 · 每页 ' + page.pageSize + ' 条' }));
    node.appendChild(next);
    return node;
  }

  function table(headers, rows) {
    var head = el('tr');
    headers.forEach(function (header) {
      head.appendChild(el('th', { text: header }));
    });
    var body = el('tbody');
    rows.forEach(function (cells) {
      var tr = el('tr');
      cells.forEach(function (cell) {
        tr.appendChild(el('td', { text: cell }));
      });
      body.appendChild(tr);
    });
    return el('table', null, [el('thead', null, head), body]);
  }

  function card(label, value) {
    return el('div', { className: 'card' }, [
      el('div', { className: 'card-label', text: label }),
      el('div', { className: 'card-value', text: value }),
    ]);
  }

  // ---------------------------------------------------------------- tabs

  function renderOverview(data) {
    var body = bodyNode();
    clear(body);
    body.appendChild(el('h2', { className: 'section-title', text: '总览' }));
    var calls = data.modelCalls || {};
    var cards = el('div', { className: 'cards' }, [
      card('用户', num(data.users)),
      card('云端项目', num(data.cloudProjects)),
      card('任务', num(data.jobs && data.jobs.total)),
      card('产物', num(data.artifacts && data.artifacts.total)),
      card('门店', num(data.stores)),
      card('商品', num(data.products)),
      card('模型调用成功', num(calls.success)),
      card('模型调用失败', num(calls.failed)),
      card('Token 合计', num(calls.totalTokens)),
      card('图片用量', num(calls.imageCount)),
    ]);
    body.appendChild(cards);

    body.appendChild(el('h3', { className: 'subhead', text: '任务状态分布' }));
    var jobStates = (data.jobs && data.jobs.byState) || {};
    var jobRows = Object.keys(jobStates).sort().map(function (key) {
      return [key, num(jobStates[key])];
    });
    body.appendChild(jobRows.length > 0 ? table(['状态', '数量'], jobRows) : el('div', { className: 'state', text: '暂无任务数据。' }));

    body.appendChild(el('h3', { className: 'subhead', text: '产物' }));
    body.appendChild(
      el('p', {
        className: 'hint',
        text: '产物总数 ' + num(data.artifacts && data.artifacts.total) + ' · 合计 ' + bytes(data.artifacts && data.artifacts.totalBytes),
      }),
    );
  }

  function renderModelCalls(data) {
    var body = bodyNode();
    clear(body);
    body.appendChild(el('h2', { className: 'section-title', text: '模型调用' }));

    var form = el('form', { className: 'filters' });
    function field(label, input) {
      return el('label', null, [label, input]);
    }
    var from = el('input', { type: 'datetime-local', id: 'filter-from', value: state.filters.from });
    var to = el('input', { type: 'datetime-local', id: 'filter-to', value: state.filters.to });
    var provider = el('input', { type: 'text', id: 'filter-provider', value: state.filters.provider, placeholder: 'deepseek' });
    var model = el('input', { type: 'text', id: 'filter-model', value: state.filters.model, placeholder: '模型名' });
    var operation = el('input', { type: 'text', id: 'filter-operation', value: state.filters.operation, placeholder: 'model-proxy-chat' });
    var status = el('select', { id: 'filter-status' });
    status.appendChild(el('option', { value: '', text: '全部' }));
    status.appendChild(el('option', { value: 'success', text: 'success' }));
    status.appendChild(el('option', { value: 'failed', text: 'failed' }));
    status.value = state.filters.status;

    form.appendChild(field('起始时间', from));
    form.appendChild(field('结束时间', to));
    form.appendChild(field('Provider', provider));
    form.appendChild(field('模型', model));
    form.appendChild(field('operation', operation));
    form.appendChild(field('status', status));
    form.appendChild(el('button', { type: 'submit', className: 'primary', text: '筛选' }));
    form.appendChild(el('button', { type: 'button', className: 'ghost', text: '重置', id: 'filter-reset' }));
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      state.filters = {
        from: from.value,
        to: to.value,
        provider: provider.value.trim(),
        model: model.value.trim(),
        operation: operation.value.trim(),
        status: status.value,
      };
      pageState('model-calls').page = 1;
      loadTab();
    });
    body.appendChild(form);
    byId('filter-reset').addEventListener('click', function () {
      state.filters = { from: '', to: '', provider: '', model: '', operation: '', status: '' };
      pageState('model-calls').page = 1;
      loadTab();
    });

    var items = Array.isArray(data.items) ? data.items : [];
    if (items.length === 0) {
      body.appendChild(el('div', { className: 'state', text: '当前筛选条件下没有调用记录。' }));
    } else {
      body.appendChild(
        table(
          ['时间', 'Provider', '模型', 'operation', 'status', 'requestId', '耗时(ms)', 'Token', '图片', 'errorCode'],
          items.map(function (item) {
            return [
              time(item.createdAt),
              text(item.provider),
              text(item.model),
              text(item.operation),
              text(item.status),
              text(item.requestId),
              num(item.latencyMs),
              num(item.totalTokens),
              num(item.imageCount),
              text(item.errorCode),
            ];
          }),
        ),
      );
    }
    body.appendChild(pager('model-calls', data.total));
    body.appendChild(el('p', { className: 'hint', text: '只显示台账字段：不含 Prompt、图片字节、完整响应或任何密钥。' }));
  }

  function renderProviders(data) {
    var body = bodyNode();
    clear(body);
    body.appendChild(el('h2', { className: 'section-title', text: 'Provider（只读）' }));
    var providers = Array.isArray(data.providers) ? data.providers : [];
    if (providers.length === 0) {
      body.appendChild(el('div', { className: 'state', text: '没有可显示的 Provider。' }));
      return;
    }
    body.appendChild(
      table(
        ['Provider', '用途', '已配置', 'baseUrl', '模型', '超时(ms)', '说明'],
        providers.map(function (item) {
          return [
            text(item.provider),
            text(item.purpose),
            item.configured === true ? '已配置' : '未配置',
            text(item.baseUrl),
            Array.isArray(item.models) && item.models.length > 0 ? item.models.join('、') : '—',
            num(item.timeoutMs),
            text(item.notes),
          ];
        }),
      ),
    );
    body.appendChild(el('p', { className: 'hint', text: '本页不提供密钥输入、保存或替换功能；密钥只以「是否已配置」出现。' }));
  }

  function renderQuotas(data) {
    var body = bodyNode();
    clear(body);
    body.appendChild(el('h2', { className: 'section-title', text: '配额' }));
    var limits = data.limits || {};
    var enforced = limits.enforced === true;
    body.appendChild(
      el('p', {
        className: 'badge ' + (enforced ? 'badge-ok' : 'badge-warn'),
        text: enforced ? '限流已启用（limits.enforced = true）' : '仅记账，未启用限流（limits.enforced = false）',
      }),
    );
    body.appendChild(
      el('div', { className: 'cards' }, [
        card('每日请求上限', num(limits.maxRequests)),
        card('每日图片上限', num(limits.maxImages)),
        card('每日 Token 上限', num(limits.maxTokens)),
        card('统计周期', text(data.periodKey)),
      ]),
    );
    var usage = data.usage || {};
    var items = Array.isArray(usage.items) ? usage.items : [];
    if (items.length === 0) {
      body.appendChild(el('div', { className: 'state', text: '当前周期没有用量记录。' }));
    } else {
      body.appendChild(
        table(
          ['subjectKey', '周期', '请求数', '图片数', 'promptTokens', 'completionTokens', 'totalTokens', '更新时间'],
          items.map(function (item) {
            return [
              text(item.subjectKey),
              text(item.periodKey),
              num(item.requestCount),
              num(item.imageCount),
              num(item.promptTokens),
              num(item.completionTokens),
              num(item.totalTokens),
              time(item.updatedAt),
            ];
          }),
        ),
      );
    }
    body.appendChild(pager('quotas', usage.total));
  }

  function renderJobs(data) {
    var body = bodyNode();
    clear(body);
    body.appendChild(el('h2', { className: 'section-title', text: '任务（只读）' }));
    body.appendChild(
      el('div', { className: 'cards' }, [
        card('任务总数', num(data.total)),
        card('最近 24 小时', num(data.recent24h)),
      ]),
    );
    var byState = data.byState || {};
    var stateRows = Object.keys(byState).sort().map(function (key) {
      return [key, num(byState[key])];
    });
    body.appendChild(el('h3', { className: 'subhead', text: '按状态' }));
    body.appendChild(stateRows.length > 0 ? table(['状态', '数量'], stateRows) : el('div', { className: 'state', text: '暂无任务。' }));

    body.appendChild(el('h3', { className: 'subhead', text: '任务列表' }));
    var items = Array.isArray(data.items) ? data.items : [];
    if (items.length === 0) {
      body.appendChild(el('div', { className: 'state', text: '没有任务记录。' }));
    } else {
      body.appendChild(
        table(
          ['任务 ID', '项目 ID', '状态', '阶段', '进度(%)', '错误码', '尝试次数', '创建时间', '更新时间'],
          items.map(function (item) {
            return [
              text(item.id),
              text(item.projectId),
              text(item.state),
              text(item.progressStage),
              num(item.progressPercent),
              text(item.errorCode),
              num(item.attempts),
              time(item.createdAt),
              time(item.updatedAt),
            ];
          }),
        ),
      );
    }
    body.appendChild(pager('jobs', data.listTotal));
  }

  function renderArtifacts(data) {
    var body = bodyNode();
    clear(body);
    body.appendChild(el('h2', { className: 'section-title', text: '产物（只读）' }));
    body.appendChild(
      el('div', { className: 'cards' }, [
        card('产物总数', num(data.total)),
        card('合计大小', bytes(data.totalBytes)),
      ]),
    );
    var byState = data.byState || {};
    var stateRows = Object.keys(byState).sort().map(function (key) {
      return [key, num(byState[key])];
    });
    body.appendChild(el('h3', { className: 'subhead', text: '按状态' }));
    body.appendChild(stateRows.length > 0 ? table(['状态', '数量'], stateRows) : el('div', { className: 'state', text: '暂无产物。' }));

    body.appendChild(el('h3', { className: 'subhead', text: '产物列表' }));
    var items = Array.isArray(data.items) ? data.items : [];
    if (items.length === 0) {
      body.appendChild(el('div', { className: 'state', text: '没有产物记录。' }));
    } else {
      body.appendChild(
        table(
          ['产物 ID', '任务 ID', '项目 ID', '状态', '大小', '文件数', '存储类型', '创建时间'],
          items.map(function (item) {
            return [
              text(item.id),
              text(item.jobId),
              text(item.projectId),
              text(item.state),
              bytes(item.bytes),
              num(item.fileCount),
              text(item.storageKind),
              time(item.createdAt),
            ];
          }),
        ),
      );
    }
    body.appendChild(pager('artifacts', data.listTotal));
  }

  function renderAudit(data) {
    var body = bodyNode();
    clear(body);
    body.appendChild(el('h2', { className: 'section-title', text: '审计（只读）' }));
    var items = Array.isArray(data.items) ? data.items : [];
    if (items.length === 0) {
      body.appendChild(el('div', { className: 'state', text: '没有审计记录。' }));
    } else {
      body.appendChild(
        table(
          ['时间', '动作', '结果', '操作者', 'requestId', '目标类型', '目标', '路由'],
          items.map(function (item) {
            return [
              time(item.createdAt),
              text(item.action),
              text(item.outcome),
              text(item.actorUserId),
              text(item.requestId),
              text(item.targetType),
              text(item.targetId),
              text(item.route),
            ];
          }),
        ),
      );
    }
    body.appendChild(pager('audit-logs', data.total));
  }

  // ---------------------------------------------------------------- loading

  function tabRequest(tab) {
    var page = pageState(tab);
    if (tab === 'overview') return request('/admin/overview');
    if (tab === 'providers') return request('/admin/providers');
    if (tab === 'quotas') return request('/admin/quotas', { page: page.page, pageSize: page.pageSize });
    if (tab === 'jobs') return request('/admin/jobs', { page: page.page, pageSize: page.pageSize });
    if (tab === 'artifacts') return request('/admin/artifacts', { page: page.page, pageSize: page.pageSize });
    if (tab === 'audit-logs') return request('/admin/audit-logs', { page: page.page, pageSize: page.pageSize });
    if (tab === 'model-calls') {
      var filters = state.filters;
      var params = { page: page.page, pageSize: page.pageSize };
      if (filters.from) {
        var fromDate = new Date(filters.from);
        if (!Number.isNaN(fromDate.getTime())) params.from = fromDate.toISOString();
      }
      if (filters.to) {
        var toDate = new Date(filters.to);
        if (!Number.isNaN(toDate.getTime())) params.to = toDate.toISOString();
      }
      if (filters.provider) params.provider = filters.provider;
      if (filters.model) params.model = filters.model;
      if (filters.operation) params.operation = filters.operation;
      if (filters.status) params.status = filters.status;
      return request('/admin/model-calls', params);
    }
    return request('/admin/overview');
  }

  function renderTab(tab, data) {
    if (tab === 'overview') return renderOverview(data);
    if (tab === 'model-calls') return renderModelCalls(data);
    if (tab === 'providers') return renderProviders(data);
    if (tab === 'quotas') return renderQuotas(data);
    if (tab === 'jobs') return renderJobs(data);
    if (tab === 'artifacts') return renderArtifacts(data);
    if (tab === 'audit-logs') return renderAudit(data);
    return renderOverview(data);
  }

  function loadTab() {
    if (state.busy) return;
    if (!state.token) {
      showLogin();
      return;
    }
    state.busy = true;
    showApp();
    setTabs();
    renderState('加载中…', false);
    tabRequest(state.tab).then(function (result) {
      state.busy = false;
      if (result.ok !== true) {
        var info = classify(result);
        if (info.kind === 'unauthenticated') {
          clearToken();
          showStatus('unauthenticated', info.message, '请重新登录后再访问管理数据。', { login: true });
          return;
        }
        if (info.kind === 'forbidden') {
          showStatus('forbidden', info.message, '管理员授权只能由服务端离线脚本显式授予；页面无法自助提权。', { retry: true });
          return;
        }
        if (info.kind === 'unavailable') {
          showStatus('unavailable', info.message, '这通常是暂时的；页面不会自动循环重试，请手动重试。', { retry: true });
          return;
        }
        // 其它 API 错误：显示脱敏错误，不伪造空数据。
        renderError(info);
        return;
      }
      if (!result.body || typeof result.body !== 'object') {
        renderError({ message: '接口返回的不是可识别的 JSON。', code: '' });
        return;
      }
      renderTab(state.tab, result.body);
    });
  }

  // ---------------------------------------------------------------- login

  function login(accessCode) {
    var errorNode = byId('login-error');
    errorNode.hidden = true;
    errorNode.textContent = '';
    return fetch(API_BASE + '/cloud-export/demo/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ accessCode: accessCode }),
      cache: 'no-store',
      credentials: 'omit',
    })
      .then(function (response) {
        return response.text().then(function (raw) {
          var body = null;
          try {
            body = raw ? JSON.parse(raw) : null;
          } catch (error) {
            body = null;
          }
          return { status: response.status, ok: response.ok, body: body };
        });
      })
      .then(function (result) {
        if (result.ok !== true || !result.body || typeof result.body.token !== 'string' || !result.body.token) {
          var code = result.body && typeof result.body.code === 'string' ? result.body.code : '';
          var message = result.status === 401 ? '访问码不正确或登录未开启。' : '登录失败（HTTP ' + result.status + (code ? '，' + code : '') + '）。';
          showLogin(message);
          return;
        }
        if (!writeToken(result.body.token)) {
          showLogin('浏览器不允许写入 sessionStorage，无法保持登录状态。');
          return;
        }
        state.token = result.body.token;
        byId('access-code').value = '';
        loadTab();
      })
      .catch(function () {
        showLogin('连不上服务端，请检查网络后重试。');
      });
  }

  // ---------------------------------------------------------------- wiring

  function init() {
    byId('login-form').addEventListener('submit', function (event) {
      event.preventDefault();
      var value = byId('access-code').value;
      if (!value || !value.trim()) {
        showLogin('请填写演示访问码。');
        return;
      }
      login(value);
    });

    byId('logout-button').addEventListener('click', function () {
      clearToken();
      showLogin();
    });

    byId('refresh-button').addEventListener('click', function () {
      loadTab();
    });

    byId('status-retry').addEventListener('click', function () {
      loadTab();
    });

    byId('status-login').addEventListener('click', function () {
      clearToken();
      showLogin();
    });

    var tabs = byId('tabs').querySelectorAll('.tab');
    Array.prototype.forEach.call(tabs, function (tab) {
      tab.addEventListener('click', function () {
        var next = tab.getAttribute('data-tab');
        if (!next || next === state.tab) return;
        state.tab = next;
        loadTab();
      });
    });

    state.token = readToken();
    if (!state.token) {
      showLogin();
      return;
    }
    loadTab();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
