# E-ALL 独立验证器（`scripts/e-all-verify`）

只读探针 + 离线负例套件。**不属于产品实现**：只调用公开入口
（`createRunCoordinator` / `agent-tools-ipc` facade / `desktop/agent-runtime` 公开面 /
`agent-workspace/versions.initProject`），临时数据全部落在 `os.tmpdir()` 并自清，
仓库内只写 `docs/evidence/e-all/**`。

## 用法

```powershell
node scripts/e-all-verify/run.cjs --mode offline                      # 全部离线用例（默认）
node scripts/e-all-verify/run.cjs --mode real                         # 真实能力面（无能力即 BLOCKED）
node scripts/e-all-verify/run.cjs --mode offline --only input,inject  # 按组/面/用例 id 过滤
node scripts/e-all-verify/run.cjs --mode offline --no-write --verbose # 只看结果，不落证据
```

| 参数 | 说明 |
| --- | --- |
| `--mode offline\|real` | `offline` 跑全部离线/负例；`real` 只跑真实能力面 |
| `--only` | 逗号分隔，接受**组名**（`input`/`inject`/`cancel`…）、**面名**（`lifecycle`/`evidence`…）、**用例 id**（`N01`/`F02`…） |
| `--out` / `--log` | 覆盖报告/原始日志路径（默认 `docs/evidence/e-all/<mode>/`） |
| `--no-write` | 不写证据文件 |
| `--verbose` | 打印选择摘要 |

### 退出码（固定契约）

| 码 | 含义 |
| --- | --- |
| `0` | 选中用例全部真实执行且无 `FAIL` |
| `1` | 存在 `FAIL`（实现缺陷 → 结构化 finding 交 captain，由 core-owner 修） |
| `2` | 存在 `BLOCKED`（能力缺失/环境不可用），或用法/过滤错误 |

`FAIL` 绝不降级成"已知问题=通过"：缺陷修好后同一条用例自动转 `PASS`，无需改套件。

## 用例面（id 前缀 → 面）

| 前缀 | 面 | 覆盖 |
| --- | --- | --- |
| `N` | 输入面 | 缺图/坏图/多图/超字节/无视觉能力/assetId 通道/图像证据判定 |
| `I` | 注入面 | 未授权字段、绝对路径·穿越·反斜杠、命令注入、原型污染、工具面 |
| `C` `L` `B` | 生命周期与预算 | 取消（含 IPC 取消）、提交/采用/并发直调竞态、回合上限、写入失败不消耗预算 |
| `E` | 证据面 | 提交后写入、陈旧证据、partial 未确认、导出树篡改、证据诚实性 |
| `F` | 呈现面 | 失败 envelope、冻结 code、进度 stage、能力缺失、静态 CODES 引用 |
| `R` | 脱敏 | 视图/证据/日志/信封不含 Key、data URL、完整 prompt、绝对路径 |
| `T` | 可见性 | 截断字段恒存在、`checks[]` 恒四项、`get_diff` 预算 |
| `A` | 基线既有 | 与 E1–E4 无关的 pre-existing 失败（不阻塞） |
| `V` | 真实能力面 | 模型密钥存储 / 微信 CLI / 真实多模态的能力探测 |
| `W` | 接线自检（零上游） | 缺凭据 → RUNTIME_TOOL_MISSING、上游断网 → TXN_ABORTED、参考图资产缺失 → IMAGE_INVALID、微信不可用 → BLOCKED（每种都必须如实失败） |
| `G` | 验证器守卫 | 断言工具确实会失败、临时根自清、证据卫生 |

### UI 级固定探针：参考图必须真的进首轮 run（E-ALL-FIX / E-F1）

```powershell
node scripts/e-all-verify/probes/ui-image-asset.probe.mjs          # 18 条断言；退出码 0 / 1 / 2
node scripts/e-all-verify/probes/ui-image-asset.probe.mjs --json   # 机器可读（含逐条 detail）
```

它不是 `run.cjs` 的离线用例（不注册进 `PROBES`），而是**单独入口**，专门压 E-F1 的 UI 层：

- 正例：走**真实产品资产链**（`desktop/asset-store.cjs` 的 `pickImages → attachImages`，只有系统对话框是 double）
  拿 `assetId` → 用**真实 Runtime 资产解析器**（`desktop/agent-runtime/images.cjs#resolveAssetImage`）
  证明 bytes/sha256 与输入图逐字节一致 → 用**真实 UI controller** 跑 `run()`，断言
  `runTurn` payload 带同一个 `imageAssetIds:[assetId]`、`runDispatchedImage=true`；
- 负例 A：只有 `{name,bytes,mime,previewUrl}`、没有 `assetId` → BLOCKED，`run()` 二次拦截，`runTurn` **0 次**；
- 负例 B：登记失败 / 浏览器无宿主资产链 / 用户取消登记 → 一律 BLOCKED，`runTurn` **0 次**；
- RunControlBar 层：未登记时「运行一次」真的 `disabled` 且有可读原因；已登记 + consent 时可点（反例防恒禁用）。

模型与上游在这里是**受控 facade double**，所以结论只标 `stub-wiring`：它证明「产品的 UI 路径会把
同一个 assetId 送进首轮 run」，**不**冒充真实模型/微信证据（那部分只看 `real-chain.cjs`）。

### 真实链（E4，独立入口）

```powershell
# 1) 接线自检：桩模型跑通整条产品路径，零上游调用（证据标 stub-wiring）
node scripts/e-all-verify/real-chain.cjs --wiring-selftest

# 2) 真实上游：必须用 Electron 主进程（safeStorage 只在 Electron 内可用）
node_modules\electron\dist\electron.exe scripts/e-all-verify/real-chain.cjs --chain --budget 24
```

- 走**产品真实装配**：`agent:run-turn`（IPC facade）→ `RunCoordinator` → `agent-runtime` 的 `createDirectWorkspaceRuntime`
  → `modelChat` → `desktop/model-credentials.cjs#chat`；验证器只加两个**透明**能力：调用预算闸门与图片 part 计数。
- 预算：默认上限 24 次（含重试），每次调用先记账（`call n/24`、目的、模型名、图片 part 与字节数），超限直接失败。
- 失败语义：真实链只有在全部步骤通过**且**微信运行时 PASS 时才是 PASS；微信不可用 → `PARTIAL`；跑不起来/异常 → `BLOCKED`。
- 证据：`docs/evidence/e-all/real/{wiring-selftest.json,real-chain.json,wechat-verify.json,wechat-shots/}`，
  `stub-wiring` 与 `real-chain` 在文件里以 `mode` 字段严格区分。

### 交叉复核脚本（复审用）

`node scripts/e-all-verify/t14-crosscheck.cjs`：不复用探针，而是用**另一套参数**（60×12 KiB 组件 → 字节预算先撞；
80 个小文件 → 文件数预算先撞）独立比对 `getCandidateView` 与 `get_diff` 的变更集、截断数，以及 captain 给的等价式
`view.files.length + view.filesTruncatedCount === get_diff.changedFileCount`。退出码 0 = 全成立。t14 复审实测 16/16 通过。

## 硬保证

- **无 sleep / 无定时器**：所有"在途"用可控 Promise（`fixture.deferred`）制造，跑得再快也稳定。
- **零共享状态**：每个用例自建私有 `userData`，结束即删；`G02` 校验无残留。
- **不碰产品数据**：不写 `templates/**`、`miniprogram/`、正式 userData；不改 `contracts/`。
- **先拒后跑**：拒绝类断言额外校验"实现阶段零调用"（例如 `verify_wechat` 无导出树时 runner 调用数是 0）。
- **真实面不造假**：`--mode real` 缺能力只给 `BLOCKED`，绝不回退到替身；`V04` 静态校验 real 组不含替身构造。
- **证据自身脱敏**：`G03` 扫描报告与原始日志，命中 Key/`data:image/`/盘符或 UNC 路径/本机路径片段即 `FAIL`。

## 写一条新用例

```js
// probes/<name>.cjs
module.exports = {
  GROUP: 'input',
  CASES: [{
    id: 'N07',
    group: 'input',
    title: '一句话结论式标题',
    expected: '可判定的期望（会被原样写进报告与摘要）',
    run: async ({ log, onCleanup }) => {
      const ws = fixture.createWorkspace({ prefix: 'n07' });
      onCleanup(ws.dispose);                       // 必须自清
      log.step('关键现场', { ... });                // 进 raw.log，不进报告
      assertEqual(actual, expected, '失败时这句话就是结论');
      return { detail: '实际发生了什么', observed: { ... } };  // 进报告的 actual/observed
    },
  }],
};
```

然后在 `run.cjs` 的 `PROBES` 里注册；`id` 前缀决定所属面（见上表）。

## 只读边界

- 不 `git commit`、不改产品代码；findings 通过结构化 finding 报给 captain。
- 发现的问题分三类：`FAIL`（缺陷，进 finding）、`BLOCKED`（能力缺失，如实标注）、
  `NOT_RUN`（本模式声明不执行，带原因）。
