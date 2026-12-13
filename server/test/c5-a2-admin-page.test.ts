import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createContext, runInContext } from 'node:vm';

/**
 * C5-A2：/admin 页面的行为证据。
 *
 * 这里不用浏览器：用最小 DOM 桩在 vm 里真实执行 cloud-admin/app.js，
 * 验证 401 / 403 / 503 / 200 的呈现、无自动循环重试、XSS 安全、筛选与分页、
 * Provider 只读、enforced:false 的展示，以及 Session 只放 sessionStorage。
 */

const APP_SOURCE = readFileSync(resolve(__dirname, '..', '..', 'cloud-admin', 'app.js'), 'utf8');
const INDEX_SOURCE = readFileSync(resolve(__dirname, '..', '..', 'cloud-admin', 'index.html'), 'utf8');

/** 共享 id 注册表：静态节点与 el({ id }) 动态节点都要能被 getElementById 找到。 */
const REGISTRY = new Map<string, FakeNode>();

class FakeText {
  _text: string;

  constructor(text: string) {
    this._text = text;
  }
}

class FakeNode {
  tagName: string;
  attributes = new Map<string, string>();
  children: Array<FakeNode | FakeText> = [];
  listeners = new Map<string, Array<(event: unknown) => void>>();
  className = '';
  hidden = false;
  disabled = false;
  value = '';
  private ownText = '';

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  get firstChild(): FakeNode | FakeText | null {
    return this.children.length > 0 ? this.children[0] : null;
  }

  appendChild(child: FakeNode | FakeText): FakeNode | FakeText {
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeNode | FakeText): void {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
  }

  setAttribute(key: string, value: string): void {
    this.attributes.set(key, String(value));
    // 页面用 el({ id }) 动态创建节点：id 必须能被 getElementById 找到。
    if (key === 'id') REGISTRY.set(String(value), this);
  }

  getAttribute(key: string): string | null {
    const value = this.attributes.get(key);
    return value === undefined ? null : value;
  }

  addEventListener(type: string, handler: (event: unknown) => void): void {
    const list = this.listeners.get(type) || [];
    list.push(handler);
    this.listeners.set(type, list);
  }

  querySelectorAll(selector: string): FakeNode[] {
    const wanted = selector.startsWith('.') ? selector.slice(1) : selector;
    return this.children.filter(
      (child): child is FakeNode => child instanceof FakeNode && child.className.split(/\s+/).includes(wanted),
    );
  }

  get textContent(): string {
    return collectText(this);
  }

  set textContent(value: string) {
    this.children = [];
    this.ownText = String(value);
  }

  ownTextValue(): string {
    return this.ownText;
  }
}

function collectText(node: FakeNode | FakeText): string {
  if (node instanceof FakeText) return node._text;
  let out = node.ownTextValue();
  for (const child of node.children) out += collectText(child);
  return out;
}

function findAll(node: FakeNode, predicate: (candidate: FakeNode) => boolean): FakeNode[] {
  const out: FakeNode[] = [];
  if (predicate(node)) out.push(node);
  for (const child of node.children) {
    if (child instanceof FakeNode) out.push(...findAll(child, predicate));
  }
  return out;
}

interface Harness {
  ids: Map<string, FakeNode>;
  calls: Array<{ url: string; headers: Record<string, string> }>;
  consoleCalls: string[];
  session: Map<string, string>;
  location: { search: string; hash: string };
  window: Record<string, unknown>;
  setRoute: (matcher: (url: string) => boolean, response: { status: number; body: unknown }) => void;
  flush: () => Promise<void>;
  node: (id: string) => FakeNode;
  text: (id: string) => string;
}

function createHarness(
  initialToken?: string,
  initialRoutes: Array<{ matcher: (url: string) => boolean; response: { status: number; body: unknown } }> = [],
): Harness {
  REGISTRY.clear();
  const ids = REGISTRY;
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const consoleCalls: string[] = [];
  const session = new Map<string, string>();
  if (initialToken) session.set('pocket-store-admin.session', initialToken);

  const routes: Array<{ matcher: (url: string) => boolean; response: { status: number; body: unknown } }> = [
    ...initialRoutes,
  ];

  function register(node: FakeNode): FakeNode {
    const id = node.getAttribute('id');
    if (id) ids.set(id, node);
    return node;
  }

  function make(tag: string, id?: string, className?: string, dataTab?: string): FakeNode {
    const node = new FakeNode(tag);
    if (id) node.setAttribute('id', id);
    if (className) node.className = className;
    if (dataTab) node.setAttribute('data-tab', dataTab);
    return register(node);
  }

  const tabs = make('nav', 'tabs');
  for (const tab of ['overview', 'model-calls', 'providers', 'quotas', 'jobs', 'artifacts', 'audit-logs']) {
    tabs.appendChild(make('button', undefined, 'tab', tab));
  }

  const document = {
    readyState: 'complete',
    createElement: (tag: string) => new FakeNode(tag),
    createTextNode: (text: string) => new FakeText(text),
    getElementById: (id: string) => ids.get(id) || null,
    addEventListener: () => undefined,
  };

  for (const node of [
    make('span', 'session-badge'),
    make('button', 'refresh-button'),
    make('button', 'logout-button'),
    make('section', 'login-panel'),
    make('form', 'login-form'),
    make('input', 'access-code'),
    make('p', 'login-error'),
    make('section', 'status-panel'),
    make('h2', 'status-title'),
    make('p', 'status-message'),
    make('p', 'status-detail'),
    make('button', 'status-retry'),
    make('button', 'status-login'),
    make('section', 'app-panel'),
    tabs,
    make('div', 'tab-body'),
  ]) {
    void node;
  }

  const sessionStorage = {
    getItem: (key: string) => (session.has(key) ? (session.get(key) as string) : null),
    setItem: (key: string, value: string) => {
      session.set(key, String(value));
    },
    removeItem: (key: string) => {
      session.delete(key);
    },
  };

  const location = { search: '', hash: '' };
  const window: Record<string, unknown> = { sessionStorage, location };

  const fetchImpl = (url: string, init?: { headers?: Record<string, string> }) => {
    calls.push({ url, headers: (init && init.headers) || {} });
    const route = routes.find((item) => item.matcher(url));
    const status = route ? route.response.status : 404;
    const body = route ? route.response.body : { code: 'NOT_FOUND' };
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    return Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      text: () => Promise.resolve(raw),
    });
  };

  const sandbox = {
    document,
    window,
    fetch: fetchImpl,
    console: {
      log: (...args: unknown[]) => consoleCalls.push(args.map(String).join(' ')),
      warn: (...args: unknown[]) => consoleCalls.push(args.map(String).join(' ')),
      error: (...args: unknown[]) => consoleCalls.push(args.map(String).join(' ')),
    },
    setTimeout,
    clearTimeout,
    Promise,
    JSON,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Math,
    encodeURIComponent,
  };
  createContext(sandbox);
  runInContext(APP_SOURCE, sandbox);

  const flush = async (): Promise<void> => {
    for (let i = 0; i < 8; i += 1) {
      await new Promise((resolveTick) => setTimeout(resolveTick, 0));
    }
  };

  return {
    ids,
    calls,
    consoleCalls,
    session,
    location,
    window,
    setRoute: (matcher, response) => routes.push({ matcher, response }),
    flush,
    node: (id: string) => {
      const found = ids.get(id);
      if (!found) throw new Error(`missing node ${id}`);
      return found;
    },
    text: (id: string) => collectText(ids.get(id) as FakeNode),
  };
}

function fire(node: FakeNode, type: string): void {
  const handlers = node.listeners.get(type) || [];
  for (const handler of handlers) handler({ preventDefault: () => undefined });
}

describe('C5-A2 /admin 页面行为（真实执行 cloud-admin/app.js）', () => {
  it('源码层面：不用 innerHTML，不写 localStorage / URL，不打印控制台', () => {
    expect(APP_SOURCE).not.toMatch(/innerHTML\s*=/);
    expect(APP_SOURCE).not.toMatch(/insertAdjacentHTML/);
    expect(APP_SOURCE).not.toMatch(/outerHTML\s*=/);
    expect(APP_SOURCE).not.toMatch(/localStorage\s*[.[]/);
    expect(APP_SOURCE).not.toMatch(/location\.(search|hash)\s*=/);
    expect(APP_SOURCE).not.toMatch(/console\./);
    expect(INDEX_SOURCE).not.toMatch(/role\s*=\s*["']?admin/i);
    expect(INDEX_SOURCE).not.toMatch(/Bearer\s+[A-Za-z0-9._-]{16,}/);
  });

  it('未登录：只显示登录面板，不发任何管理 API 请求', async () => {
    const harness = createHarness();
    await harness.flush();
    expect(harness.node('login-panel').hidden).toBe(false);
    expect(harness.node('app-panel').hidden).toBe(true);
    expect(harness.calls).toHaveLength(0);
  });

  it('401：显示「需要登录」，清掉 Session，且不循环重试', async () => {
    const harness = createHarness('session-token-value', [
      { matcher: (url) => url.includes('/admin/overview'), response: { status: 401, body: { code: 'AUTH_REQUIRED' } } },
    ]);
    await harness.flush();
    expect(harness.text('status-title')).toContain('需要登录');
    expect(harness.text('status-message')).toContain('未登录');
    expect(harness.session.has('pocket-store-admin.session')).toBe(false);
    expect(harness.node('app-panel').hidden).toBe(true);
    expect(harness.calls).toHaveLength(1);
  });

  it('403：显示「不是平台管理员」，只提供手动重试，不自动循环', async () => {
    const harness = createHarness('session-token-value', [
      {
        matcher: (url) => url.includes('/admin/'),
        response: { status: 403, body: { code: 'PLATFORM_ADMIN_REQUIRED' } },
      },
    ]);
    await harness.flush();
    expect(harness.text('status-title')).toContain('不是平台管理员');
    expect(harness.text('status-message')).toContain('不是平台管理员');
    expect(harness.node('status-retry').hidden).toBe(false);
    expect(harness.node('app-panel').hidden).toBe(true);
    // 等待多轮微任务后仍然只有一次请求：没有自动循环重试。
    await harness.flush();
    await harness.flush();
    expect(harness.calls).toHaveLength(1);
    // 手动重试才会再发一次。
    fire(harness.node('status-retry'), 'click');
    await harness.flush();
    expect(harness.calls).toHaveLength(2);
  });

  it('503：显示「暂时无法核实身份」，不自动循环重试', async () => {
    const harness = createHarness('session-token-value', [
      {
        matcher: (url) => url.includes('/admin/'),
        response: { status: 503, body: { code: 'PLATFORM_ADMIN_VERIFY_UNAVAILABLE' } },
      },
    ]);
    await harness.flush();
    expect(harness.text('status-title')).toContain('暂时无法核实身份');
    await harness.flush();
    await harness.flush();
    expect(harness.calls).toHaveLength(1);
  });

  it('其它 API 错误：显示脱敏错误，不伪造空数据', async () => {
    const harness = createHarness('session-token-value');
    harness.setRoute((url) => url.includes('/admin/model-calls'), {
      status: 500,
      body: { code: 'ADMIN_QUERY_FAILED', message: '内部细节不应展示' },
    });
    harness.setRoute((url) => url.includes('/admin/overview'), { status: 200, body: { users: 1 } });
    await harness.flush();
    fire(harness.ids.get('tabs') as FakeNode, 'click');
    const modelCallsTab = (harness.ids.get('tabs') as FakeNode).querySelectorAll('.tab')[1];
    fire(modelCallsTab, 'click');
    await harness.flush();
    const body = harness.text('tab-body');
    expect(body).toContain('HTTP 500');
    expect(body).toContain('ADMIN_QUERY_FAILED');
    expect(body).not.toContain('内部细节不应展示');
    expect(body).not.toContain('没有调用记录');
  });

  it('管理员 200：渲染真实 API 数据；Session 只在 sessionStorage', async () => {
    const harness = createHarness('session-token-value', [
      {
        matcher: (url) => url.includes('/admin/overview'),
        response: {
          status: 200,
          body: {
            users: 3,
            cloudProjects: 2,
            jobs: { total: 5, byState: { succeeded: 4, failed: 1 } },
            artifacts: { total: 6, totalBytes: 2048 },
            stores: 7,
            products: 8,
            modelCalls: {
              total: 9,
              success: 8,
              failed: 1,
              promptTokens: 10,
              completionTokens: 20,
              totalTokens: 30,
              imageCount: 2,
            },
          },
        },
      },
    ]);
    await harness.flush();
    expect(harness.node('app-panel').hidden).toBe(false);
    expect(harness.node('status-panel').hidden).toBe(true);
    const body = harness.text('tab-body');
    expect(body).toContain('用户');
    expect(body).toContain('3');
    expect(body).toContain('模型调用成功');
    expect(body).toContain('8');
    expect(body).toContain('Token 合计');
    expect(body).toContain('30');
    expect(body).toContain('图片用量');
    // Session 只放 sessionStorage；URL 没被写入；控制台没有任何输出。
    expect(harness.session.get('pocket-store-admin.session')).toBe('session-token-value');
    expect(harness.location.search).toBe('');
    expect(harness.location.hash).toBe('');
    expect(harness.consoleCalls).toHaveLength(0);
    expect(harness.calls[0].headers.Authorization).toBe('Bearer session-token-value');
  });

  it('模型调用：筛选与有界分页，空状态与加载状态真实可见', async () => {
    const harness = createHarness('session-token-value');
    harness.setRoute((url) => url.includes('/admin/overview'), { status: 200, body: { users: 0 } });
    harness.setRoute((url) => url.includes('/admin/model-calls'), {
      status: 200,
      body: { items: [], total: 0, page: 1, pageSize: 20 },
    });
    await harness.flush();
    const tabs = harness.ids.get('tabs') as FakeNode;
    fire(tabs.querySelectorAll('.tab')[1], 'click');
    // 加载状态先出现。
    expect(harness.text('tab-body')).toContain('加载中');
    await harness.flush();
    expect(harness.calls.some((call) => call.url.includes('/admin/model-calls?page=1&pageSize=20'))).toBe(true);
    expect(harness.text('tab-body')).toContain('没有调用记录');

    const body = harness.ids.get('tab-body') as FakeNode;
    const inputs = findAll(body, (node) => node.tagName === 'INPUT');
    const statusSelect = findAll(body, (node) => node.tagName === 'SELECT')[0];
    inputs[2].value = 'deepseek';
    statusSelect.value = 'failed';
    const form = findAll(body, (node) => node.tagName === 'FORM')[0];
    fire(form, 'submit');
    await harness.flush();
    const last = harness.calls[harness.calls.length - 1];
    expect(last.url).toContain('provider=deepseek');
    expect(last.url).toContain('status=failed');
    expect(last.url).toContain('page=1');
    expect(last.url).not.toContain('apiKey');
    expect(last.url).not.toContain('baseUrl');
  });

  it('模型调用：只显示台账字段，不显示 Prompt / base64 / Key', async () => {
    const harness = createHarness('session-token-value');
    harness.setRoute((url) => url.includes('/admin/overview'), { status: 200, body: { users: 0 } });
    harness.setRoute((url) => url.includes('/admin/model-calls'), {
      status: 200,
      body: {
        items: [
          {
            id: 1,
            createdAt: '2026-12-13T01:02:03.000Z',
            provider: 'deepseek',
            model: 'deepseek-flash',
            operation: 'model-proxy-chat',
            status: 'failed',
            requestId: 'req-1',
            latencyMs: 120,
            totalTokens: 30,
            imageCount: 1,
            errorCode: 'MODEL_PROXY_UPSTREAM_UNAVAILABLE',
            prompt: '绝不能出现的提示词',
            responseText: 'data:image/png;base64,AAAABBBB',
          },
        ],
        total: 1,
        page: 1,
        pageSize: 20,
      },
    });
    await harness.flush();
    fire((harness.ids.get('tabs') as FakeNode).querySelectorAll('.tab')[1], 'click');
    await harness.flush();
    const body = harness.text('tab-body');
    expect(body).toContain('req-1');
    expect(body).toContain('MODEL_PROXY_UPSTREAM_UNAVAILABLE');
    expect(body).not.toContain('绝不能出现的提示词');
    expect(body).not.toContain('AAAABBBB');
  });

  it('Provider：只读展示，不出现密钥输入框或保存按钮', async () => {
    const harness = createHarness('session-token-value');
    harness.setRoute((url) => url.includes('/admin/overview'), { status: 200, body: { users: 0 } });
    harness.setRoute((url) => url.includes('/admin/providers'), {
      status: 200,
      body: {
        providers: [
          {
            provider: 'deepseek',
            purpose: 'chat',
            configured: true,
            baseUrl: 'https://api.deepseek.com',
            models: ['deepseek-flash'],
            timeoutMs: 60000,
            notes: '服务端配置',
          },
        ],
      },
    });
    await harness.flush();
    fire((harness.ids.get('tabs') as FakeNode).querySelectorAll('.tab')[2], 'click');
    await harness.flush();
    const body = harness.ids.get('tab-body') as FakeNode;
    expect(harness.text('tab-body')).toContain('已配置');
    expect(harness.text('tab-body')).toContain('deepseek-flash');
    expect(findAll(body, (node) => node.tagName === 'INPUT').length).toBe(0);
    expect(findAll(body, (node) => node.tagName === 'TEXTAREA').length).toBe(0);
    const buttons = findAll(body, (node) => node.tagName === 'BUTTON').map((node) => collectText(node));
    expect(buttons.some((label) => /保存|启用|禁用|删除|充值|改密钥/.test(label))).toBe(false);
    expect(harness.text('tab-body')).not.toMatch(/sk-[A-Za-z0-9]{8,}/);
  });

  it('配额：enforced:false 必须显示为「仅记账」，不得显示成限流已生效', async () => {
    const harness = createHarness('session-token-value');
    harness.setRoute((url) => url.includes('/admin/overview'), { status: 200, body: { users: 0 } });
    harness.setRoute((url) => url.includes('/admin/quotas'), {
      status: 200,
      body: {
        limits: { enforced: false, maxRequests: 100, maxImages: 10, maxTokens: 1000 },
        periodKey: '2026-12-13',
        usage: { items: [], total: 0, page: 1, pageSize: 20 },
      },
    });
    await harness.flush();
    fire((harness.ids.get('tabs') as FakeNode).querySelectorAll('.tab')[3], 'click');
    await harness.flush();
    const body = harness.text('tab-body');
    expect(body).toContain('仅记账');
    expect(body).not.toContain('限流已启用');
  });

  it('配额：enforced:true 才显示限流已启用', async () => {
    const harness = createHarness('session-token-value');
    harness.setRoute((url) => url.includes('/admin/overview'), { status: 200, body: { users: 0 } });
    harness.setRoute((url) => url.includes('/admin/quotas'), {
      status: 200,
      body: {
        limits: { enforced: true, maxRequests: 100, maxImages: 10, maxTokens: 1000 },
        periodKey: '2026-12-13',
        usage: { items: [], total: 0, page: 1, pageSize: 20 },
      },
    });
    await harness.flush();
    fire((harness.ids.get('tabs') as FakeNode).querySelectorAll('.tab')[3], 'click');
    await harness.flush();
    expect(harness.text('tab-body')).toContain('限流已启用');
  });

  it('动态文本 XSS 安全：接口字符串只作为文本渲染', async () => {
    const harness = createHarness('session-token-value');
    const payload = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>';
    harness.setRoute((url) => url.includes('/admin/overview'), { status: 200, body: { users: 0 } });
    harness.setRoute((url) => url.includes('/admin/model-calls'), {
      status: 200,
      body: {
        items: [
          {
            createdAt: '2026-12-13T01:02:03.000Z',
            provider: payload,
            model: 'deepseek-flash',
            operation: 'model-proxy-chat',
            status: 'failed',
            requestId: payload,
            latencyMs: 1,
            totalTokens: 1,
            imageCount: 0,
            errorCode: payload,
          },
        ],
        total: 1,
        page: 1,
        pageSize: 20,
      },
    });
    await harness.flush();
    fire((harness.ids.get('tabs') as FakeNode).querySelectorAll('.tab')[1], 'click');
    await harness.flush();
    const body = harness.ids.get('tab-body') as FakeNode;
    expect(findAll(body, (node) => node.tagName === 'IMG').length).toBe(0);
    expect(findAll(body, (node) => node.tagName === 'SCRIPT').length).toBe(0);
    expect(harness.text('tab-body')).toContain(payload);
    expect(harness.window.__xss).toBeUndefined();
  });

  it('任务与产物：列表与分页字段来自真实响应', async () => {
    const harness = createHarness('session-token-value');
    harness.setRoute((url) => url.includes('/admin/overview'), { status: 200, body: { users: 0 } });
    harness.setRoute((url) => url.includes('/admin/jobs'), {
      status: 200,
      body: {
        total: 2,
        byState: { succeeded: 2 },
        recent24h: 1,
        items: [
          {
            id: 'job-1',
            projectId: 'proj-1',
            state: 'succeeded',
            progressStage: 'done',
            progressPercent: 100,
            errorCode: null,
            attempts: 1,
            createdAt: '2026-12-13T01:02:03.000Z',
            updatedAt: '2026-12-13T01:03:03.000Z',
          },
        ],
        listTotal: 2,
        page: 1,
        pageSize: 20,
      },
    });
    harness.setRoute((url) => url.includes('/admin/artifacts'), {
      status: 200,
      body: {
        total: 1,
        totalBytes: 1024,
        byState: { ready: 1 },
        items: [
          {
            id: 'art-1',
            jobId: 'job-1',
            projectId: 'proj-1',
            state: 'ready',
            bytes: 1024,
            fileCount: 3,
            storageKind: 'local',
            createdAt: '2026-12-13T01:03:03.000Z',
          },
        ],
        listTotal: 1,
        page: 1,
        pageSize: 20,
      },
    });
    await harness.flush();
    const tabs = harness.ids.get('tabs') as FakeNode;
    fire(tabs.querySelectorAll('.tab')[4], 'click');
    await harness.flush();
    expect(harness.text('tab-body')).toContain('job-1');
    expect(harness.text('tab-body')).toContain('第 1 / 1 页');
    fire(tabs.querySelectorAll('.tab')[5], 'click');
    await harness.flush();
    expect(harness.text('tab-body')).toContain('art-1');
    expect(harness.text('tab-body')).toContain('1.0 KiB');
  });

  it('登录：复用现有 demo 登录，成功后把 Session 写进 sessionStorage', async () => {
    const harness = createHarness();
    harness.setRoute((url) => url.includes('/cloud-export/demo/login'), {
      status: 200,
      body: { token: 'fresh-session-token', user: { id: 'u1' } },
    });
    harness.setRoute((url) => url.includes('/admin/overview'), { status: 200, body: { users: 1 } });
    harness.node('access-code').value = 'demo-access-code';
    fire(harness.node('login-form'), 'submit');
    await harness.flush();
    expect(harness.calls[0].url).toBe('/api/v1/cloud-export/demo/login');
    expect(harness.session.get('pocket-store-admin.session')).toBe('fresh-session-token');
    expect(harness.node('app-panel').hidden).toBe(false);
    // 访问码不会留在输入框里。
    expect(harness.node('access-code').value).toBe('');
  });
});
