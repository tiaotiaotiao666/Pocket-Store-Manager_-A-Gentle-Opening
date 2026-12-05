# 图片驱动前端重构最终验收（2026-12-05）

## 1. 结论

**VERDICT：PASS（限“单张参考图 → home 受控前端候选 → 静态门禁 → 微信真实运行 → 重开恢复 → 桌面采用”链路）。**

不是像素级复刻通过，也不是正式模板/安装包验收。以下边界必须和 PASS 一起阅读。

## 2. 真实链路结果

### 2.1 真实模型与候选

- 模型：`deepseek-flash`，`mock=false`。
- 桌面 Electron 内真实上传 `order-poster-home.png`，识别返回 `planned`。
- UI 生成候选：`fr-4b284d1da507`（v1.0.0，attempt-1，8 个文件）。
- 静态门禁：通过；Composer P0–P6 生成 138 个文件，`mini:check` 通过，output-consistency 通过；19 个节点按 Draft 顺序渲染，15 个节点样式落地。
- 识别结果：5 个分区、14 项必需能力、无缺项；保留门店首屏、绿色渐变主视觉、用餐方式、开始点餐和订单区，不包含个人中心与店主入口。

### 2.2 微信真实运行

- 真实微信开发者工具编译、automator、真实 AppID 副本运行；源候选未被修改。
- 页面：4/4 PASS（首页、菜单、菜品详情、结算/下单入口）。
- 关键交互：10/10 PASS。
- 交互合计：15/18 PASS；3 项非关键参考项如实为 `NOT_RUN`/`BLOCKED`。其中“分类切换”是因为该项目后端菜单只有 1 个分类，没有可切换目标，已按数据前提缺失降为参考项，不伪造 PASS。
- 截图：7 张。
- 真实关键链路包括：首页开始点餐 → 菜单、选桌、加购/减购、购物车、结算提交、订单详情演示支付。

### 2.3 重开恢复与采用

- 重开真实 Electron 项目后，阶段恢复到“参考图重构”。
- 上次识别结果、草稿、候选 `fr-4b284d1da507`、静态门禁与微信 PASS 证据全部恢复。
- 重开前后后端 `FrontendReconstruct run_start` 计数不变，确认没有自动重新调用模型。
- 真实点击“采用候选”成功，项目记录写入 `status="adopted"`、`runtimeStatus="PASS"`，并进入“视觉偏好”阶段。

## 3. 本轮关键修复

1. 原始 `project.json` 会话恢复改为读原始文档，修复二次恢复导致进度清空。
2. 新 IPC 实例恢复时重新登记预览身份，恢复候选可以采用。
3. 门店资料新增“按参考图重构”跳转入口，新项目也能进入。
4. Base 页面蓝图改为从 Catalog/Base 同源生成，可选入口不再强制全部显示。
5. 视觉 DSL 扩展 grid/stack、静态文本、卡片、区域引用、渐变与受控尺寸；模型工具 Schema 同步新增字段。
6. 微信不兼容的 `.fp-cand__box-* > *` 通用子选择器改为 stack 内容层独立 class。
7. 增加主视觉语义门禁：stack 只能用于 hero/banner/poster 且必须有可见内容。
8. 修复连续 repair 仍从旧 pendingDraft 开始的问题。
9. 修复重开时 `phase:"home"` + 未采用参考图会话误回“新建项目”；现恢复到“参考图重构”。
10. 修复重开后 `frontendScope.current` 未恢复导致“采用”无响应。
11. 微信验证把“单分类无切换目标”按数据前提缺失降为参考项，其他关键交互失败仍不允许 PASS。

## 4. 自动化门禁

- 根目录 `npm test`：**1685 pass / 0 fail / 2 skipped**。
- 服务端 `npm test`：**804 passed，52 files**。
- `npm run build`：成功。
- `node scripts/frontend-contract.cjs --check`：无漂移。
- `npm run frontend:capabilities:check`：通过。
- `npm run mini:check`：0 错误，1 个既有镜像身份警告。
- 服务端 TypeScript 检查与全部前端重构定向测试通过。

## 5. 证据入口（本机私有证据，不随仓库分发）

- `.npm-logs/frontend-real-acceptance-analysis.json`
- `.npm-logs/frontend-real-acceptance-build.json`
- `.npm-logs/frontend-fixed-runtime-result.json`
- `.npm-logs/actual-ui-candidate-runtime.json`
- `.npm-logs/desktop-cdp-*.json` / `.png`
- `<userData>/projects/p_mx365mduf4b4d6/frontend-runs/frun-mxaj9alc-d4i55r/attempts/attempt-1/verification/runtime/shots/`（7 张微信截图）
- `<userData>/projects/p_mx365mduf4b4d6/project.json`（adopted、runtimeStatus=PASS）

## 6. 剩余边界

- 视觉按可观察结构验收，不做像素百分比承诺；门店名称、订单明细等运行期数据与参考图不同，品牌图像用受控渐变占位。
- 重开后参考图预览需要重新上传才能再次识别；已保存的识别、草稿和候选会恢复，但不会自动重新调用模型。
- 当前完整实机验收覆盖 home 候选页面；menu 生成能力仍在契约内，但没有本轮新增的真实模型候选证据。
- 项目后端只有 1 个分类时，“分类切换”只能如实 `NOT_RUN` 为参考项；真实多分类项目应另行补这一条。
- 在旧桌面实例中“复核候选前端（只读）”曾出现一次界面卡住；重启新实例后生成、恢复、采用均正常，保留为观察项，未再复现。
- 不把候选写入正式 `templates/**`、`miniprogram/**` 或全局 Registry；正式资产入库仍走 `wechat-template-builder`。
## 7. 2026-12-06 基准修复复核

工作区曾出现两波（2026-12-05 23:47、2026-12-06 00:01）未提交改动被回退到旧版本，涉及：

- 第一波：`src/state/sessionMachine.mjs`、`src/domain/frontendReconstruct.mjs`、`server/test/b3-import-diff.test.ts`、`server/test/b3-imports.test.ts`。
- 第二波：`server/src/imports/import-diff.ts`、`src/components/screenRef/FrontendCandidatePanel.jsx`、`src/services/frontendReconstruct/frontendReconstructService.js`。

这些回退会删除 C0-B 四元组校验、候选 `preview` 渲染、`requestId/revision` 透传，并把菜品数量口径从统一的 1–8 退回硬编码“3–5 道”，导致 root / server 既有测试失败。

已按 HEAD 基准逐一恢复（先核对 `git diff` 与修改时间，未回滚用户既有未提交资产；`ProjectSkillStatus.txt` 等用户资产保持不动），恢复后重跑门禁：

- 根目录 `npm test`：**1685 pass / 0 fail / 2 skipped**。
- 服务端 `npm test`：**804 passed / 52 files**。
- `npm run build`：成功。
- `node scripts/frontend-contract.cjs --check` 无漂移、`frontend:capabilities:check` 通过、`mini:check` 0 错误、`mirror:check` 150 文件一致、`templates/` 与 `miniprogram/` 无改动。

真实微信证据（候选 `fr-4b284d1da507`、4/4 页面、10/10 关键交互、7 张截图）来自 2026-12-05 会话；本轮未重跑真实微信，但上述文件已恢复到该次验收对应的 HEAD 基线，证据仍然有效。
## 8. 2026-12-06 识别稳定性修复（自动重试 + 样式 Schema 硬约束 + 失败原因可见）

背景：真实操作同一张参考图（`c90015f0c58dbdb7cf04cee96198ada4.jpg`）连续失败，界面只显示"模型没有返回完整的结构化页面"。

根因（代码核对）：

- 服务端把 runAgent 的 `modelMaxAttempts` 显式设为 1，`retryable` 不触发自动重试；repair 2 轮只修草稿字段，不处理整次识别失败。
- 提交草稿的工具 Schema 中 `style` 仅为 `{type:'object'}`，允许字段/枚举没有结构化约束，模型易按 CSS 习惯产出非法值，再被业务门禁拒绝。

修复：

- 服务端对 `FRONTEND_MODEL_RESPONSE_INVALID` 在总时长预算内自动重跑 1 次（含首次共 2 次、退避 300ms、剩余 <10s 不再重试）；`modelMaxAttempts` 恢复 2。
- 工具 Schema 的 `style` 列出全部白名单字段、数值范围与枚举（同源 `contract.generated`），任意 CSS / 非法枚举 / 错误数值类型在参数层即拒。
- 错误响应仅对该码附白名单 `details.reason`；桌面 `lastAnalyze` 落 `code/message/reason`，不落图片或模型原文。

验证：

- 定向 32/32（截断重试成功、连续失败最多 2 次、预算不足不重试、参数层拦截任意 CSS）。
- 服务端全量 807 pass；root 全量 1686 pass / 0 fail / 2 skipped；build 成功；契约无漂移、能力/mini/mirror 通过。
- 真实复测：同一张图（jimp 缩放到 750 宽、质量 72，模拟界面自动压缩）→ `planned`、`mock=false`、`deepseek-flash`、4 次模型调用、三工具全 ok、约 69.8s，一次成功未触发重试。
- 证据：`.npm-logs/frontend-retry-real.json` / `.npm-logs/frontend-retry-real.cjs`。