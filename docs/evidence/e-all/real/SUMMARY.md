# E-ALL 独立验证摘要（mode=real）

* 生成时间：2026-11-26T07:54:59.904Z
* 被测提交：`0ea53f3`｜node v24.14.0｜耗时 6ms
* 结论：**BLOCKED**（PASS=4 / FAIL=0 / BLOCKED=3 / NOT_RUN=0，退出码 2）
* 原始日志：`docs/evidence/e-all/real/raw.log`｜机器可读报告：`run-report.json`

| 用例 | 面 | 期望 | 实际 | 结论 | 日志 |
| --- | --- | --- | --- | --- | --- |
| V01 | real | 本用例永不发起上游调用；缺能力时 status=BLOCKED 且给出明确原因 | 密钥存储存在，但真实上游调用属 t7 且需 captain 批准预算；本套件坚持「没有真实结果就标 BLOCKED」，不会用替身冒充真实链 | BLOCKED | `docs/evidence/e-all/real/raw.log#V01` |
| V02 | real | 缺 CLI 或缺少 scripts/wechat-devtools-run.cjs → BLOCKED；本用例不启动任何外部进程 | 微信 CLI 与运行器都在位，但真实截图验证属 t7（需确认开发者工具已登录并获批执行）；本套件不启动 GUI，也不把 dry-run 当成微信运行时证据 | BLOCKED | `docs/evidence/e-all/real/raw.log#V02` |
| V03 | real | 永远不会用 fixture 的 direct 替身冒充真实视觉；缺能力时 BLOCKED | 真实多模态调用需真实密钥 + 上游预算，属 t7；本套件不在本轮发起请求，也不伪造 multimodal=true | BLOCKED | `docs/evidence/e-all/real/raw.log#V03` |
| V04 | real | keyStoreProbe 只返回存在性与字节数；real 组不用 createDirectHarness/createFakeChecks | 探测只暴露存在性/字节数；real 组不含任何替身构造，结论只能是 PASS/BLOCKED | PASS | `docs/evidence/e-all/real/raw.log#V04` |
| G01 | guard | 四种失败路径都抛错 | 断言工具在四种失败路径上都抛错（报告具备判据价值） | PASS | `docs/evidence/e-all/real/raw.log#G01` |
| G02 | guard | 没有未清理的 e-all-* 临时根 | 无残留临时根（每个用例自清） | PASS | `docs/evidence/e-all/real/raw.log#G02` |
| G03 | guard | 报告与日志都不命中密钥、base64 图片、盘符或 UNC 路径 | 报告与原始日志未命中 Key / data URL / 盘符或 UNC 路径 / 本机路径片段 | PASS | `docs/evidence/e-all/real/raw.log#G03` |
