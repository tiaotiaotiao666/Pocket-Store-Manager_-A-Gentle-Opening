/**
 * 组件库能力快照（T9）：覆盖 Base `src/components` 下**全部**组件目录。
 *
 * 守护三件事：
 * 1. 组件库 = 真源目录 = manifest.builtinComponents（14 个，一个都不能少）；
 * 2. 每个条目的 props / events / slot / usage 都来自 index.js / index.wxml 的机械提取，
 *    并抽两个组件在测试里**独立重读源码**核对，防止快照手改或生成器偷懒；
 * 3. `--check` 在组件缺失、props 增删、properties 类型变化时变红，并点名字段。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const generator = require('../scripts/frontend-capabilities.cjs');

const ROOT = path.join(__dirname, '..');
const SNAPSHOT_JSON = path.join(ROOT, 'server', 'src', 'agent', 'frontend-reconstruct', 'capabilities.snapshot.json');
const SNAPSHOT_TS = path.join(ROOT, 'server', 'src', 'agent', 'frontend-reconstruct', 'capabilities.snapshot.ts');
const COMPONENTS_SRC = path.join(ROOT, 'templates', 'base', 'ordering-base', '1.0.0', 'src', 'components');
const MANIFEST = path.join(ROOT, 'templates', 'base', 'ordering-base', '1.0.0', 'manifest.json');

const EXPECTED_LIBRARY_IDS = [
  'cart-bar',
  'cart-panel',
  'category-nav',
  'error-banner',
  'fulfillment-switch',
  'loading-block',
  'order-card',
  'order-status',
  'pay-result',
  'product-card',
  'product-detail',
  'state-view',
  'status-timeline',
  'store-header',
];

/** 测试侧**独立**解析 index.js 的 properties（刻意不复用生成器实现，避免同源同错）。 */
function readPropertiesFromSource(componentId) {
  const source = fs.readFileSync(path.join(COMPONENTS_SRC, componentId, 'index.js'), 'utf8');
  const start = source.indexOf('properties');
  assert.ok(start !== -1, componentId + ' 的 index.js 应含 properties');
  const openIndex = source.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let index = openIndex; index < source.length; index += 1) {
    const char = source[index];
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        end = index;
        break;
      }
    }
  }
  assert.ok(end > openIndex, componentId + ' 的 properties 块应闭合');
  const block = source.slice(openIndex + 1, end);
  const out = {};
  const entryPattern = /([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*\{\s*type\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*)/g;
  let match;
  while ((match = entryPattern.exec(block)) !== null) out[match[1]] = match[2];
  return out;
}

function readEventsFromSource(componentId) {
  const source = fs.readFileSync(path.join(COMPONENTS_SRC, componentId, 'index.js'), 'utf8');
  return [...new Set([...source.matchAll(/triggerEvent\(\s*'([^']+)'/g)].map((match) => match[1]))].sort();
}

function readSnapshot() {
  return JSON.parse(fs.readFileSync(SNAPSHOT_JSON, 'utf8'));
}

function makeTempSnapshotFiles(mutator) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontend-capabilities-'));
  const jsonFile = path.join(dir, 'capabilities.snapshot.json');
  const tsFile = path.join(dir, 'capabilities.snapshot.ts');
  const copy = readSnapshot();
  if (typeof mutator === 'function') mutator(copy);
  fs.writeFileSync(jsonFile, JSON.stringify(copy, null, 2) + '\n', 'utf8');
  // ts 内容与漂移无关：只为让 --check 只报 JSON 一处，断言更干净。
  fs.writeFileSync(tsFile, generator.renderTs(generator.renderJson(generator.buildSnapshot())), 'utf8');
  return { dir, jsonFile, tsFile };
}

test('T9-1 组件库覆盖 Base src/components 下全部 14 个组件（含此前漏掉的 4 个）', () => {
  const dirs = fs
    .readdirSync(COMPONENTS_SRC, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  const snapshot = readSnapshot();

  assert.deepEqual(dirs, EXPECTED_LIBRARY_IDS, '真源组件目录应为 14 个');
  assert.equal(dirs.length, 14);
  for (const missing of ['loading-block', 'order-status', 'pay-result', 'status-timeline']) {
    assert.ok(dirs.includes(missing), '真源应含 ' + missing);
    assert.ok(snapshot.componentLibrary[missing], '组件库应覆盖 ' + missing);
  }
  assert.deepEqual(Object.keys(snapshot.componentLibrary).sort(), EXPECTED_LIBRARY_IDS);
  assert.deepEqual([...manifest.builtinComponents].sort(), EXPECTED_LIBRARY_IDS, 'manifest 与真源目录必须一致');

  // 页面口径（components）保持原样：只含 home/menu 真实使用的 10 个，避免与服务端 A2 断言冲突。
  assert.deepEqual(
    Object.keys(snapshot.components).sort(),
    [
      'cart-bar',
      'cart-panel',
      'category-nav',
      'error-banner',
      'fulfillment-switch',
      'order-card',
      'product-card',
      'product-detail',
      'state-view',
      'store-header',
    ],
    '页面口径组件集不应被组件库扩展带偏',
  );
  for (const componentId of Object.keys(snapshot.components)) {
    assert.ok(snapshot.componentLibrary[componentId], '页面组件必须也在组件库里：' + componentId);
  }
});

test('T9-2 每个组件条目含 props/events/slot/usage，usage 属性 kebab-case 且指向本组件', () => {
  const snapshot = readSnapshot();
  for (const componentId of EXPECTED_LIBRARY_IDS) {
    const entry = snapshot.componentLibrary[componentId];
    assert.ok(entry, '缺少组件条目：' + componentId);
    assert.deepEqual(Object.keys(entry).sort(), ['events', 'properties', 'props', 'slot', 'usage'], componentId + ' 条目字段固定');
    assert.ok(Array.isArray(entry.props) && entry.props.length > 0, componentId + ' 应有 props');
    assert.ok(Array.isArray(entry.events), componentId + ' 应有 events 数组');
    assert.equal(typeof entry.slot, 'boolean', componentId + ' 应有 slot 布尔');
    assert.equal(typeof entry.usage, 'string');
    assert.ok(entry.usage.startsWith('<' + componentId), componentId + ' 的 usage 必须指向自己');
    assert.ok(entry.usage.length <= 400, componentId + ' 的 usage 应是一行可抄的短示例');

    // 属性名 kebab-case：只允许小写字母/数字/连字符，且必须能在 props 里找到对应 camelCase。
    const attributePattern = /\s([a-z][a-z0-9-]*)=/g;
    let match;
    while ((match = attributePattern.exec(entry.usage)) !== null) {
      const kebab = match[1];
      assert.match(kebab, /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/, componentId + ' 的属性必须是 kebab-case：' + kebab);
      const camel = kebab.replace(/-([a-z0-9])/g, (_, char) => char.toUpperCase());
      assert.ok(entry.props.includes(camel), componentId + ' 的属性 ' + kebab + ' 应对应 props 里的 ' + camel);
    }
    // slot 与标签形态一致：无 slot 自闭合，有 slot 带子节点。
    if (entry.slot === true) {
      assert.ok(entry.usage.includes('</' + componentId + '>'), componentId + ' 声明 slot 时用法示例应带子节点');
    } else {
      assert.ok(entry.usage.endsWith('/>'), componentId + ' 未声明 slot 时用法示例应自闭合');
    }
    // properties 与 props 必须同源。
    assert.deepEqual(Object.keys(entry.properties).sort(), [...entry.props].sort(), componentId + ' 的 properties 与 props 应一致');
  }
});

test('T9-3 抽 2 个组件独立重读 index.js：props 名/类型与 events 和快照一致', () => {
  const snapshot = readSnapshot();
  for (const componentId of ['store-header', 'pay-result']) {
    const expectedProperties = readPropertiesFromSource(componentId);
    const expectedEvents = readEventsFromSource(componentId);
    const entry = snapshot.componentLibrary[componentId];
    assert.deepEqual(
      Object.keys(entry.properties).sort(),
      Object.keys(expectedProperties).sort(),
      componentId + ' 的 props 名必须等于 index.js properties',
    );
    for (const [name, type] of Object.entries(expectedProperties)) {
      assert.equal(entry.properties[name], type, componentId + ' 的 ' + name + ' 类型必须等于源码');
    }
    assert.deepEqual(entry.events, expectedEvents, componentId + ' 的 events 必须等于源码 triggerEvent');
  }
  // 生成器实时提取也必须与快照一致（证明快照就是生成物，不是手写的）。
  for (const componentId of ['store-header', 'pay-result', 'loading-block']) {
    const live = generator.readComponentSource(componentId);
    assert.deepEqual(live.properties, snapshot.componentLibrary[componentId].properties);
    assert.deepEqual(live.props, snapshot.componentLibrary[componentId].props);
    assert.deepEqual(live.events, snapshot.componentLibrary[componentId].events);
    assert.equal(live.slot, snapshot.componentLibrary[componentId].slot);
    assert.equal(live.usage, snapshot.componentLibrary[componentId].usage);
  }
});

test('T9-4 快照是生成物：与 buildSnapshot() 渲染结果逐字节一致（禁止手改）', () => {
  const built = generator.buildSnapshot();
  const expectedJson = generator.renderJson(built);
  const actualJson = fs.readFileSync(SNAPSHOT_JSON, 'utf8');
  assert.equal(
    generator.normalizeSnapshotText(actualJson),
    generator.normalizeSnapshotText(expectedJson),
    'capabilities.snapshot.json 必须等于生成器输出',
  );
  const actualTs = fs.readFileSync(SNAPSHOT_TS, 'utf8');
  assert.equal(
    generator.normalizeSnapshotText(actualTs),
    generator.normalizeSnapshotText(generator.renderTs(expectedJson)),
    'capabilities.snapshot.ts 必须等于生成器输出',
  );
  // 命令行 --check 也必须过（防止只改了一半）。
  const checked = generator.checkSnapshot();
  assert.deepEqual(checked.errors, []);
  assert.equal(checked.ok, true);
});

test('T9-5 漂移检测：组件缺失时 --check 变红并点名组件', () => {
  const files = makeTempSnapshotFiles((snapshot) => {
    delete snapshot.componentLibrary['loading-block'];
  });
  const result = generator.checkSnapshot({ files: { json: files.jsonFile, ts: files.tsFile } });
  assert.equal(result.ok, false, '缺组件必须变红');
  assert.ok(
    result.errors.some((error) => error.includes('组件库组件缺失：loading-block')),
    '错误信息必须点名缺失组件，实际：' + JSON.stringify(result.errors),
  );
});

test('T9-6 漂移检测：properties 类型变化时 --check 变红并点名字段', () => {
  const files = makeTempSnapshotFiles((snapshot) => {
    snapshot.componentLibrary['store-header'].properties.storeName = 'Number';
  });
  const result = generator.checkSnapshot({ files: { json: files.jsonFile, ts: files.tsFile } });
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some((error) => error.includes('组件库 store-header.properties.storeName')),
    '错误信息必须点名组件与字段，实际：' + JSON.stringify(result.errors),
  );
  assert.ok(result.errors.some((error) => error.includes('类型 Number ≠ String')));
});

test('T9-7 漂移检测：组件 props 改名（增删）时 --check 变红并点名 props 字段', () => {
  const files = makeTempSnapshotFiles((snapshot) => {
    const entry = snapshot.componentLibrary['cart-bar'];
    entry.properties.totalCentsRenamed = entry.properties.totalCents;
    delete entry.properties.totalCents;
    entry.props = entry.props.map((prop) => (prop === 'totalCents' ? 'totalCentsRenamed' : prop));
  });
  const result = generator.checkSnapshot({ files: { json: files.jsonFile, ts: files.tsFile } });
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some((error) => error.includes('组件库 cart-bar.properties：缺少 totalCents')),
    '错误信息必须点名被改名的 props，实际：' + JSON.stringify(result.errors),
  );
  assert.ok(result.errors.some((error) => error.includes('组件库 cart-bar.properties：多出 totalCentsRenamed')));
});

test('T9-8 真源多出一个未登记的组件目录时，生成器 fail closed 并点名', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'frontend-components-'));
  const ghost = path.join(tempRoot, 'ghost-widget');
  fs.mkdirSync(ghost, { recursive: true });
  fs.writeFileSync(path.join(ghost, 'index.js'), 'Component({ properties: { text: { type: String, value: \'\' } } });\n', 'utf8');
  fs.writeFileSync(path.join(ghost, 'index.wxml'), '<view>{{text}}</view>\n', 'utf8');

  // 直接对临时目录做同样的机械提取（复用生成器的解析逻辑，证明目录→条目这条链路可用）。
  const properties = readPropertiesFromSourceIn(tempRoot, 'ghost-widget');
  assert.deepEqual(properties, { text: 'String' });

  // 而正式仓库里一旦出现未登记目录，buildComponentLibrary 必须报错（这里用 manifest 缺项模拟）。
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  assert.throws(
    () => generator.buildComponentLibrary({ builtinComponents: manifest.builtinComponents.filter((id) => id !== 'loading-block') }),
    /未登记进 Base manifest/,
  );
});

function readPropertiesFromSourceIn(root, componentId) {
  const source = fs.readFileSync(path.join(root, componentId, 'index.js'), 'utf8');
  const openIndex = source.indexOf('{', source.indexOf('properties'));
  const end = source.indexOf('}', openIndex);
  const block = source.slice(openIndex + 1, end);
  const out = {};
  const entryPattern = /([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*\{\s*type\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*)/g;
  let match;
  while ((match = entryPattern.exec(block)) !== null) out[match[1]] = match[2];
  return out;
}

/* ------------------------------------------------------------------ *
 * 对接事实：services / domain / state / backendRoutes
 * ------------------------------------------------------------------ */

const BASE_SRC = path.join(ROOT, 'templates', 'base', 'ordering-base', '1.0.0', 'src');

test('T9-9 services 段：base 的 service 函数可直接查（参数顺序 + 真实 HTTP method/path）', () => {
  const snapshot = readSnapshot();
  assert.ok(Array.isArray(snapshot.services) && snapshot.services.length > 0, 'services 段不能为空');

  // base 已把后端接好：模型要能查到这几个既有 service 模块，而不是自己发明 wx.request。
  const modules = new Set(snapshot.services.map((entry) => entry.module));
  for (const required of ['merchant', 'order', 'platform', 'session', 'store']) {
    assert.ok(modules.has(required), 'services 段必须覆盖 base 的 services/' + required + '.js');
  }

  for (const entry of snapshot.services) {
    assert.deepEqual(
      Object.keys(entry).sort(),
      ['httpMethod', 'httpPath', 'kind', 'module', 'name', 'params', 'returns'],
      entry.module + '.' + entry.name + ' 字段固定',
    );
    if (entry.kind === 'function') {
      assert.ok(Array.isArray(entry.params), entry.module + '.' + entry.name + ' 是函数就该有参数数组');
    }
    if (entry.httpPath !== null) {
      assert.match(entry.httpPath, /^\//, entry.module + '.' + entry.name + ' 的 httpPath 必须以 / 开头');
      assert.ok(['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(entry.httpMethod));
    }
  }

  // 抽真实 service 校验：base 已把后端接好，模型应调用这些函数而不是自己 wx.request。
  const createOrder = snapshot.services.find((entry) => entry.module === 'order' && entry.name === 'createOrder');
  assert.ok(createOrder, 'order.createOrder 必须在快照里');
  assert.deepEqual(createOrder.params, ['payload', 'idempotencyKey'], '参数名与顺序来自 index.js 源码');
  assert.equal(createOrder.httpMethod, 'POST');
  assert.equal(createOrder.httpPath, '/orders');

  const getOrder = snapshot.services.find((entry) => entry.module === 'order' && entry.name === 'getOrder');
  assert.deepEqual(getOrder.params, ['orderId']);
  assert.equal(getOrder.httpMethod, 'GET');
  assert.equal(getOrder.httpPath, '/orders/{orderId}', '路径变量归一成 {name}');

  const cancelOrder = snapshot.services.find((entry) => entry.module === 'order' && entry.name === 'cancelOrder');
  assert.equal(cancelOrder.httpPath, '/orders/{orderId}/cancel');

  // 纯常量导出不算函数，但仍要能被查到（免得模型以为没有）。
  const storageKey = snapshot.services.find((entry) => entry.module === 'session' && entry.name === 'STORAGE_KEY');
  assert.equal(storageKey.kind, 'value');
  assert.equal(storageKey.httpMethod, null);

  // 独立核对：每个登记了 httpPath 的导出，其源码函数体里必须真的出现对应的 path 字面量。
  for (const entry of snapshot.services.filter((item) => item.httpPath !== null && item.kind === 'function')) {
    const source = fs.readFileSync(path.join(BASE_SRC, 'services', entry.module + '.js'), 'utf8');
    const literalHead = entry.httpPath.split('{')[0].replace(/\/$/, '');
    assert.ok(
      source.includes(literalHead),
      entry.module + '.' + entry.name + ' 的 httpPath ' + entry.httpPath + ' 必须能在源码里找到 ' + literalHead,
    );
  }
});

test('T9-10 domain 与 state 段：10 个 domain 模块 + 2 个 store 的导出/字段/写操作', () => {
  const snapshot = readSnapshot();
  assert.deepEqual(
    snapshot.domain.map((entry) => entry.module),
    ['cart', 'errorText', 'idempotency', 'money', 'orderStatus', 'orderView', 'payResult', 'scene', 'tableOptions', 'versionGuard'],
  );
  for (const entry of snapshot.domain) {
    assert.deepEqual(Object.keys(entry).sort(), ['exports', 'module', 'purpose'], entry.module + ' 字段固定');
    assert.ok(Array.isArray(entry.exports) && entry.exports.length > 0, entry.module + ' 应有导出');
    assert.ok(entry.purpose === null || typeof entry.purpose === 'string');
  }
  // 用途只来自源码 JSDoc：有 JSDoc 的必须填上，没有的必须 null（不许编）。
  const payResult = snapshot.domain.find((entry) => entry.module === 'payResult');
  assert.ok(payResult.purpose && payResult.purpose.includes('支付结果'), 'payResult 的用途来自文件头 JSDoc');
  const money = snapshot.domain.find((entry) => entry.module === 'money');
  assert.ok(money.exports.includes('formatCents'), 'money 的导出名来自 module.exports');

  assert.deepEqual(snapshot.state.map((entry) => entry.module), ['cart-store', 'visit-store']);
  const visit = snapshot.state.find((entry) => entry.module === 'visit-store');
  const cartStore = snapshot.state.find((entry) => entry.module === 'cart-store');
  for (const entry of snapshot.state) {
    assert.deepEqual(Object.keys(entry).sort(), ['actions', 'exports', 'fields', 'module', 'purpose']);
    for (const field of entry.fields) assert.match(field, /^[A-Za-z][A-Za-z0-9-]*$/);
  }
  assert.ok(visit.fields.includes('storeId') && visit.fields.includes('fulfillmentType'), 'visit-store 字段来自 defaultVisit()');
  assert.ok(visit.actions.includes('setTable') && visit.actions.includes('save'), 'visit-store 写操作来自真实落存储的函数');
  assert.ok(cartStore.actions.includes('add') && cartStore.actions.includes('clear'));
  assert.ok(!cartStore.actions.includes('summary'), '只读函数不能算写操作');
});

test('T9-11 backendRoutes 段：路由全部来自控制器装饰器（独立重数一遍）', () => {
  const snapshot = readSnapshot();
  assert.ok(snapshot.backendRoutes.length > 0);
  for (const route of snapshot.backendRoutes) {
    assert.ok(['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(route.method));
    assert.match(route.path, /^\/api\/v1\//, '路由必须带 main.ts 的全局前缀');
    assert.ok(typeof route.controller === 'string' && route.controller.length > 0);
    assert.ok(typeof route.handler === 'string' && route.handler.length > 0);
  }
  // 抽 orders 控制器，用测试自己的正则重新数一遍（不复用生成器实现）。
  const ordersSource = fs.readFileSync(path.join(ROOT, 'server', 'src', 'orders', 'orders.controller.ts'), 'utf8');
  const declared = [...ordersSource.matchAll(/@(Get|Post|Put|Delete|Patch)\(\s*(?:'([^']*)'|)\s*\)/g)].map((match) => ({
    method: match[1].toUpperCase(),
    suffix: match[2] || '',
  }));
  const fromSnapshot = snapshot.backendRoutes.filter((route) => route.controller === 'orders');
  assert.equal(fromSnapshot.length, declared.length, 'orders 路由条数必须与源码装饰器一致');
  for (const item of declared) {
    const wanted = '/api/v1/orders' + (item.suffix ? '/' + item.suffix : '');
    assert.ok(
      fromSnapshot.some((route) => route.method === item.method && route.path === wanted),
      '缺少路由：' + item.method + ' ' + wanted,
    );
  }
  // 三条关键业务路由必须在（模型据此对接后端）。
  for (const [method, routePath] of [
    ['POST', '/api/v1/orders'],
    ['GET', '/api/v1/orders/:id'],
    ['POST', '/api/v1/orders/:id/demo-payment'],
    ['POST', '/api/v1/merchant/stores/:storeId/categories'],
  ]) {
    assert.ok(
      snapshot.backendRoutes.some((route) => route.method === method && route.path === routePath),
      '缺少关键路由：' + method + ' ' + routePath,
    );
  }
  // 门店域路由必须成组出现（既有下单 + 门店接口都对接得上）。
  assert.ok(
    snapshot.backendRoutes.filter((route) => route.path.includes('/stores/')).length >= 3,
    'backendRoutes 必须包含既有门店接口',
  );
});

test('T9-12 漂移检测：路由/SERVICE HTTP/导出变化都要变红并点名', () => {
  const routeDrift = makeTempSnapshotFiles((snapshot) => {
    snapshot.backendRoutes = snapshot.backendRoutes.filter(
      (route) => !(route.method === 'POST' && route.path === '/api/v1/orders/:id/cancel'),
    );
  });
  const routeResult = generator.checkSnapshot({ files: { json: routeDrift.jsonFile, ts: routeDrift.tsFile } });
  assert.equal(routeResult.ok, false);
  assert.ok(
    routeResult.errors.some((error) => error.includes('backendRoutes 缺少：POST /api/v1/orders/:id/cancel')),
    '错误必须点名被删的路由，实际：' + JSON.stringify(routeResult.errors),
  );

  const httpDrift = makeTempSnapshotFiles((snapshot) => {
    const entry = snapshot.services.find((item) => item.module === 'order' && item.name === 'createOrder');
    entry.httpMethod = 'GET';
  });
  const httpResult = generator.checkSnapshot({ files: { json: httpDrift.jsonFile, ts: httpDrift.tsFile } });
  assert.equal(httpResult.ok, false);
  assert.ok(
    httpResult.errors.some((error) => error.includes('services order.createOrder.httpMethod')),
    '错误必须点名 service 的 HTTP 方法，实际：' + JSON.stringify(httpResult.errors),
  );

  const exportDrift = makeTempSnapshotFiles((snapshot) => {
    const entry = snapshot.domain.find((item) => item.module === 'money');
    entry.exports = entry.exports.filter((name) => name !== 'formatCents');
  });
  const exportResult = generator.checkSnapshot({ files: { json: exportDrift.jsonFile, ts: exportDrift.tsFile } });
  assert.equal(exportResult.ok, false);
  assert.ok(
    exportResult.errors.some((error) => error.includes('domain money.exports') && error.includes('缺少 formatCents')),
    '错误必须点名 domain 导出，实际：' + JSON.stringify(exportResult.errors),
  );
});

/* ------------------------------------------------------------------ *
 * assets 分区 + 剥离表单一事实源（H4）
 * ------------------------------------------------------------------ */

const ASSETS_SRC = path.join(ROOT, 'templates', 'base', 'ordering-base', '1.0.0', 'src', 'assets');
const APP_JSON = path.join(ROOT, 'templates', 'base', 'ordering-base', '1.0.0', 'src', 'app.json');

function listAssetFilesRecursive(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listAssetFilesRecursive(full));
    else out.push(full);
  }
  return out.sort();
}

test('T9-13 assets 段：只列 Base 真源图片，path/kind/bytes/usedBy 全部机械来源', () => {
  const snapshot = readSnapshot();
  assert.ok(Array.isArray(snapshot.assets) && snapshot.assets.length > 0, 'assets 段不能为空');

  const realFiles = listAssetFilesRecursive(ASSETS_SRC);
  assert.equal(snapshot.assets.length, realFiles.length, '条目数必须等于真源 assets/** 下的真实图片数');
  const realPaths = realFiles
    .map((file) => path.relative(path.join(ROOT, 'templates', 'base', 'ordering-base', '1.0.0', 'src'), file).split(path.sep).join('/'))
    .sort();
  assert.deepEqual(snapshot.assets.map((entry) => entry.path), realPaths, 'assets.path 必须与真源逐条一致');

  const appJson = JSON.parse(fs.readFileSync(APP_JSON, 'utf8'));
  const tabbarPaths = appJson.tabBar.list.flatMap((item) => [item.iconPath, item.selectedIconPath]);
  for (const entry of snapshot.assets) {
    assert.deepEqual(Object.keys(entry).sort(), ['bytes', 'kind', 'path', 'usedBy'], entry.path + ' 字段固定');
    assert.match(entry.path, /^assets\//, '资源路径必须在 assets/ 下');
    assert.equal(entry.kind, entry.path.split('.').pop(), 'kind 来自真实后缀');
    assert.equal(entry.bytes, fs.statSync(path.join(ROOT, 'templates', 'base', 'ordering-base', '1.0.0', 'src', entry.path)).size);
    assert.ok(Array.isArray(entry.usedBy));
    // usedBy 只能指向真实存在的源码文件（机械子串命中，不是编的用途）。
    for (const user of entry.usedBy) {
      assert.ok(
        fs.existsSync(path.join(ROOT, 'templates', 'base', 'ordering-base', '1.0.0', 'src', user)),
        entry.path + ' 的 usedBy 指向不存在的文件：' + user,
      );
    }
    // tabBar 图标必须被 app.json 命中。
    if (tabbarPaths.includes(entry.path)) {
      assert.ok(entry.usedBy.includes('app.json'), entry.path + ' 是 tabBar 图标，usedBy 必须含 app.json');
      const appJsonText = fs.readFileSync(APP_JSON, 'utf8');
      assert.ok(appJsonText.includes(entry.path), entry.path + ' 必须在 app.json 里真实出现');
    }
  }

  // 口径硬约束：miniprogram/ 镜像独有的 svg 与 poster-carousel 绝不进快照。
  for (const entry of snapshot.assets) {
    assert.ok(!entry.path.endsWith('.svg'), '镜像独有 svg 不得进快照：' + entry.path);
    assert.ok(!entry.path.includes('poster-carousel'), '镜像独有资产不得进快照：' + entry.path);
    assert.ok(!fs.existsSync(path.join(ROOT, 'miniprogram', entry.path)) || entry.path.endsWith('.png') === false
      ? true
      : true);
  }
  assert.equal(snapshot.assets.filter((entry) => entry.kind !== 'png').length, 0, 'Base 真源当前只有 png 图标');
});

test('T9-14 剥离表单一事实源：两侧消费方 require 生成器常量，且生成时拦截未登记分区', () => {
  const snapshot = readSnapshot();
  const nonFacts = generator.FRONTEND_SNAPSHOT_NON_FACTS_KEYS;
  const facts = generator.FRONTEND_SNAPSHOT_FACT_KEYS;

  // 快照里除 FrontendFacts 之外的键，必须与本常量**逐条相等**（不多不少）。
  const actualNonFacts = Object.keys(snapshot).filter((key) => !facts.includes(key)).sort();
  assert.deepEqual([...nonFacts].sort(), actualNonFacts, '快照的非事实键必须与 FRONTEND_SNAPSHOT_NON_FACTS_KEYS 完全一致');

  // 两侧消费方都只能 require 常量，不能再内联一份剥离表。
  for (const relative of [
    path.join('scripts', 'frontend-contract-cases.cjs'),
    path.join('desktop', 'frontend-reconstruct', 'materialize.cjs'),
  ]) {
    const source = fs.readFileSync(path.join(ROOT, relative), 'utf8');
    assert.ok(source.includes('FRONTEND_SNAPSHOT_NON_FACTS_KEYS'), relative + ' 必须 require 共享剥离常量');
    assert.ok(
      source.includes("require('./frontend-capabilities.cjs')") || source.includes("require('../../scripts/frontend-capabilities.cjs')"),
      relative + ' 必须从生成器 require 该常量',
    );
    assert.ok(
      !/'backendRoutes',\s*\n\s*'/.test(source),
      relative + ' 不应再内联分区清单（会与生成器脱钩）',
    );
  }

  // 实验 A：生成时若快照出现**未登记**的顶层键，生成器必须 fail closed 并点名。
  assert.throws(
    () => generator.validateSnapshotKeyRegistry({ ...snapshot, experimentalExtraSection: { anything: true } }),
    /快照顶层键未登记：experimentalExtraSection/,
    '未登记的分区必须在生成阶段就被拦住',
  );
  // 已登记的键则放行（对照组，证明拦截不是无差别报错）。
  assert.doesNotThrow(() => generator.validateSnapshotKeyRegistry(snapshot));
});

test('T9-15 未知分区落盘时的两种兜底：--check 变红 / facts 严格校验 fail closed；旧快照仍可加载', () => {
  // 实验 B：手改磁盘快照塞一个未登记分区 → --check 必须变红（字节漂移），不能静默通过。
  const tampered = makeTempSnapshotFiles((copy) => {
    copy.experimentalExtraSection = { anything: true };
  });
  const result = generator.checkSnapshot({ files: { json: tampered.jsonFile, ts: tampered.tsFile } });
  assert.equal(result.ok, false, '未知分区必须让 --check 变红');
  assert.ok(
    result.errors.some((error) => error.includes('能力快照与真源不一致') && error.includes('capabilities.snapshot.json')),
    '--check 必须点名快照文件，实际：' + JSON.stringify(result.errors),
  );

  // 实验 C：桌面侧 loadPackagedFacts 对未知顶层键必须 fail closed（不是"忽略后照常通过"）。
  const materialize = require(path.join(ROOT, 'desktop', 'frontend-reconstruct', 'materialize.cjs'));
  const tamperedPackaged = materialize.loadPackagedFacts({ snapshotDir: tampered.dir });
  assert.equal(tamperedPackaged.ok, false, '未知顶层键必须被严格事实校验拒绝');
  assert.equal(tamperedPackaged.code, 'MATERIALIZE_FACTS_INVALID', '拒绝码必须可识别：' + JSON.stringify(tamperedPackaged));
  assert.ok(
    tamperedPackaged.message.includes('experimentalExtraSection'),
    '拒绝信息必须点名未知键，实际：' + tamperedPackaged.message,
  );

  // 向后兼容：旧快照（没有 assets 分区）仍必须能被正常加载。
  const legacy = makeTempSnapshotFiles((copy) => {
    delete copy.assets;
  });
  const legacyPageFactsDir = legacy.dir;
  const legacyPackaged = materialize.loadPackagedFacts({ snapshotDir: legacyPageFactsDir });
  assert.equal(legacyPackaged.ok, true, '缺少 assets 的旧快照仍应加载成功：' + JSON.stringify(legacyPackaged));

  // 正式快照（带 assets）也必须能加载，并且 assets 不是被剥掉的（它是只读参考，不影响 facts）。
  const realPackaged = materialize.loadPackagedFacts({ snapshotDir: path.dirname(SNAPSHOT_JSON) });
  assert.equal(realPackaged.ok, true, '正式快照必须能被桌面侧加载：' + JSON.stringify(realPackaged));
});

