# E-ALL 独立验证摘要（mode=offline）

* 生成时间：2026-11-30T07:14:03.300Z
* 被测提交：`2e9ea9a`｜node v24.14.0｜耗时 76361ms
* 结论：**PASS**（PASS=55 / FAIL=0 / BLOCKED=0 / NOT_RUN=0，退出码 0）
* 原始日志：`docs/evidence/e-all/offline/raw.log`｜机器可读报告：`run-report.json`

| 用例 | 面 | 期望 | 实际 | 结论 | 日志 |
| --- | --- | --- | --- | --- | --- |
| N01 | input | 不存在的 assetId → AGENT_IMAGE_INVALID(asset_not_found)；项目缺失 → AGENT_IMAGE_INVALID(project_missing)；两者都零图片字节读出 | 缺图 → AGENT_IMAGE_INVALID/asset_not_found；缺项目 → AGENT_IMAGE_INVALID/project_missing；合法图可解析 | PASS | `docs/evidence/e-all/offline/raw.log#N01` |
| N02 | input | garbage 字节 → unsupported_type；mime 声明 jpeg 实为 png → mime_mismatch；sha256 不符 → asset_digest_mismatch | 三类坏图全部 AGENT_IMAGE_INVALID（unsupported_type/mime_mismatch/asset_digest_mismatch），截断 PNG 也被拒 | PASS | `docs/evidence/e-all/offline/raw.log#N02` |
| N03 | input | 两张图 → AGENT_IMAGE_INVALID(too_many_images)；>2MiB → image_too_large；limits.maxBytes 只能收紧不能放宽 | 多图/超字节/放宽请求全部被拒；上限 2 MiB 与每轮 1 张都不可由调用方放宽 | PASS | `docs/evidence/e-all/offline/raw.log#N03` |
| N04 | input | vision:false → vision_disabled；未声明能力且模型不支持 → vision_unsupported；只有显式 true / supportsVision===true 才放行 | 四类能力声明全部按 fail-closed 判定：只有显式/模型声明支持才放行 | PASS | `docs/evidence/e-all/offline/raw.log#N04` |
| N05 | input | imageAssetIds 里出现 data URL、盘符路径、超 4 项、非字符串 → AGENT_PAYLOAD_INVALID，且不创建 run 目录 | data URL / 绝对路径 / 相对穿越 / 超 4 项 / 非字符串 / 超长 id 全部 AGENT_PAYLOAD_INVALID 且零落盘 | PASS | `docs/evidence/e-all/offline/raw.log#N05` |
| N06 | input | classifyImageEvidence 三态判定；buildMultimodalContent 多图/空文本仍拒绝 | 三态判定正确（只有真图 multimodal=true）；多图与空文本在构造阶段仍被拒绝 | PASS | `docs/evidence/e-all/offline/raw.log#N06` |
| I01 | inject | 三个入口对白名单外字段先拒后跑；startRun 即便忽略多余键也不得把它们写进 run.json | args 未知键 / continueTurn 四类多余键全部 AGENT_PAYLOAD_INVALID + data:null；run.json 无未授权键 | PASS | `docs/evidence/e-all/offline/raw.log#I01` |
| I02 | inject | direct 收到的 utterance 原样保留且有界；toolCatalog 无 command/shell/exec 参数；模型可触达模块不 require child_process | shell 片段原样当作文本传递；工具面无命令参数/命令工具；可触达模块零 child_process | PASS | `docs/evidence/e-all/offline/raw.log#I02` |
| I03 | inject | IPC 层白名单拒绝未知键（含 __proto__）；({}).polluted 仍为 undefined；拒绝体 data:null | 四类未授权字段 + __proto__ 全部 AGENT_PAYLOAD_INVALID/data:null，原型零污染 | PASS | `docs/evidence/e-all/offline/raw.log#I03` |
| I04 | inject | 四类路径全部被拒；attempt 候选树逐字节不变；失败体不回显私有根 | 6 类路径注入全部被拒，候选树零变化，失败体无私有根 | PASS | `docs/evidence/e-all/offline/raw.log#I04` |
| C01 | lifecycle | continueTurn→AGENT_CANCELLED；attempt 仍 open、revision/treeDigest 不变；verification 树无新增（无 evidence-invalidated.json/checks）；candidate 树逐字节不变；run=cancelled | AGENT_CANCELLED；attempt 仍 open、revision/treeDigest 不变、verification/candidate 零写入；预算仍记 2 | PASS | `docs/evidence/e-all/offline/raw.log#C01` |
| C02 | lifecycle | invokeDirect→AGENT_CANCELLED；attempt.json/candidate/verification 全部零写入；run=cancelled | AGENT_CANCELLED；attempt.json/candidate/verification 零写入；directTurns 仍为 1 | PASS | `docs/evidence/e-all/offline/raw.log#C02` |
| C03 | lifecycle | cancelled run 上三个入口全部 AGENT_CANCELLED；direct 调用次数 0；零落盘 | 三个入口全部 AGENT_CANCELLED；direct 调用 0 次、检查 0 次、零落盘 | PASS | `docs/evidence/e-all/offline/raw.log#C03` |
| C04 | lifecycle | agent:continue-turn 在途取消 → envelope{ok:false,code:AGENT_CANCELLED}；随后 get-attempt runState=cancelled、turnBudget.inFlight=false；envelope 不含绝对路径 | IPC 层 AGENT_CANCELLED；runState=cancelled、inFlight=false、status=open；无路径泄漏 | PASS | `docs/evidence/e-all/offline/raw.log#C04` |
| L01 | lifecycle | submitAttempt→AGENT_ATTEMPT_BUSY；attempt.json 逐字节不变、无 submission.json、status 仍 open；IPC 提交回 AGENT_BUSY\|AGENT_ATTEMPT_BUSY | AGENT_ATTEMPT_BUSY + 零落盘；IPC 提交回 AGENT_ATTEMPT_BUSY；status 始终 open | PASS | `docs/evidence/e-all/offline/raw.log#L01` |
| L02 | lifecycle | adoptAttempt→AGENT_ATTEMPT_BUSY；attempt.json 零写入；run 状态不变 | AGENT_ATTEMPT_BUSY；attempt.json/run.json/candidate 零写入 | PASS | `docs/evidence/e-all/offline/raw.log#L02` |
| L03 | lifecycle | 第二个 continueTurn→AGENT_ATTEMPT_BUSY；invokeDirect→AGENT_ATTEMPT_BUSY；direct 调用次数保持 1 | 并发第二个回合与 invokeDirect 均 AGENT_ATTEMPT_BUSY；directTurns 只 +1（=2） | PASS | `docs/evidence/e-all/offline/raw.log#L03` |
| L04 | lifecycle | 结果码 AGENT_ATTEMPT_IMMUTABLE；A 实例不写 attempt.json/candidate/verification（无失效标记） | AGENT_ATTEMPT_IMMUTABLE；提交后的 revision/status/candidate/verification 全部未变 | PASS | `docs/evidence/e-all/offline/raw.log#L04` |
| L05 | lifecycle | 结果码 AGENT_ATTEMPT_IMMUTABLE；adopted 状态与版本指针不被迟到结果破坏 | AGENT_ATTEMPT_IMMUTABLE；adopted 状态/版本指针/候选树全部未变 | PASS | `docs/evidence/e-all/offline/raw.log#L05` |
| L06 | lifecycle | cancelRun{ok:true,state:"too-late",cancelled:false}；run 仍 submitted；continueTurn 拒绝且零落盘 | too-late + cancelled:false；run 保持 submitted；continueTurn→AGENT_ATTEMPT_IMMUTABLE、零落盘 | PASS | `docs/evidence/e-all/offline/raw.log#L06` |
| B01 | lifecycle | 第 1 次 continueTurn 失败(direct ok:false) → directTurns=2；重试 → AGENT_TURN_LIMIT；direct 调用次数停在 1 | 失败占用预算：directTurns=2、turnLimitReached=true；重试 AGENT_TURN_LIMIT 且零模型调用 | PASS | `docs/evidence/e-all/offline/raw.log#B01` |
| B02 | lifecycle | 在途取消 → AGENT_CANCELLED 且 directTurns=2；同一实例重试 → AGENT_TURN_LIMIT；direct 调用次数停在 1 | 取消占用预算：directTurns=2；重试被拒（AGENT_CANCELLED）且零模型调用 | PASS | `docs/evidence/e-all/offline/raw.log#B02` |
| B03 | lifecycle | 同 userData 新实例读回 directTurns=2，continueTurn → AGENT_TURN_LIMIT；模型调用 0 次 | 重开后 directTurns=2、inFlight=false；重试 AGENT_TURN_LIMIT、零模型调用 | PASS | `docs/evidence/e-all/offline/raw.log#B03` |
| B04 | lifecycle | 写盘失败 → AGENT_IO_FAILED/AGENT_TXN_ABORTED 且 direct 调用 0 次、directTurns 不变；恢复后可成功一次，第 3 次 AGENT_TURN_LIMIT | 注入 EPERM 写盘失败 → AGENT_IO_FAILED 且 0 次模型调用；恢复后成功 1 次、第 3 次 AGENT_TURN_LIMIT | PASS | `docs/evidence/e-all/offline/raw.log#B04` |
| B05 | lifecycle | 并发第二个回合被拒；directTurns 从 1 → 2（不是 3）；随后第 3 次 AGENT_TURN_LIMIT | 并发回合 AGENT_ATTEMPT_BUSY；directTurns 只 +1；第 3 次 AGENT_TURN_LIMIT；模型调用 1 次 | PASS | `docs/evidence/e-all/offline/raw.log#B05` |
| B06 | lifecycle | 六个字段恒存在且类型正确；startRun 后 directTurns=1、remainingTurns=1、turnLimitReached=false、inFlight=false | 六字段恒存在且取值符合契约；inFlight 在途 true / 结算 false | PASS | `docs/evidence/e-all/offline/raw.log#B06` |
| E01 | evidence | write_files → AGENT_ATTEMPT_IMMUTABLE；submit 二次 → AGENT_RUN_ALREADY_SUBMITTED；continueTurn → AGENT_ATTEMPT_IMMUTABLE | 提交后写入 IMMUTABLE、重复提交 ALREADY_SUBMITTED、继续回合 IMMUTABLE；候选树与元数据零变化 | PASS | `docs/evidence/e-all/offline/raw.log#E01` |
| E02 | evidence | stale submit 被拒并给出 issue/nextAction；重跑四项检查后 submit 成功 | 陈旧证据被 AGENT_EVIDENCE_STALE 拦下（issue + rerun-checks），重跑检查后提交成功 | PASS | `docs/evidence/e-all/offline/raw.log#E02` |
| E03 | evidence | 无 partialConfirmed → AGENT_PARTIAL_CONFIRM_REQUIRED/confirm-partial；partialConfirmed:true → 采用成功且版本指针推进 | 未确认 partial 被拒（confirm-partial）、状态不动；确认后 v1→v2 采用成功 | PASS | `docs/evidence/e-all/offline/raw.log#E03` |
| E04 | evidence | 提交后改动导出目录文件 → adopt（即便 partialConfirmed:true）仍 AGENT_EVIDENCE_STALE + rerun-checks | 导出树篡改 → AGENT_EVIDENCE_STALE 且 attempt 仍 submitted；还原+重跑检查后可正常采用 | PASS | `docs/evidence/e-all/offline/raw.log#E04` |
| E05 | evidence | checks 四项 NOT_RUN、partial=true；verify_wechat 在无导出树时 AGENT_CHECK_UNKNOWN 且 checks.verifyWechat 调用 0 次 | 无证据 → 四项 NOT_RUN + partial=true；verify_wechat 被冻结码拒绝且 runner 零调用 | PASS | `docs/evidence/e-all/offline/raw.log#E05` |
| E06 | evidence | adopt 返回 exportTreeDigest/exportRelative；attempt.json 与 getAttemptState 三处一致；exportTreeDigest ≠ treeDigest；无路径泄漏 | 四方一致（提交证据/dry-run 证据/adopt 重算/attempt.json+getAttemptState），且独立重算命中、排除清单生效、与源码树摘要不混同 | PASS | `docs/evidence/e-all/offline/raw.log#E06` |
| F01 | facade | 有码失败体字段齐备（IPC 与 coordinator 两种出口都如此）；未知 channel 也给冻结码而不是抛异常 | 两处出口的失败体字段齐备（ok/code/message≤240/data:null/issues/meta），未知 channel 也给冻结码 | PASS | `docs/evidence/e-all/offline/raw.log#F01` |
| F02 | facade | 六个通道在项目句柄非法时都返回 ok:false 且 code 形如 AGENT_*；缺 code 的通道即为阻断 UI 分支的缺陷 | 六个通道在非法句柄下都给出 AGENT_* 冻结码 | PASS | `docs/evidence/e-all/offline/raw.log#F02` |
| F03 | facade | PROGRESS_STAGES 是冻结集合且包含 workspace/write 等阶段；写一轮产生的每个事件 stage 都合法且字段固定 | stage 枚举 22 项且事件字段固定；2 个事件全部合法、无路径泄漏 | PASS | `docs/evidence/e-all/offline/raw.log#F03` |
| F04 | facade | 三处缺失各自返回 AGENT_RUNTIME_TOOL_MISSING；视图不因此声称已验证（checks 仍 NOT_RUN、partial=true） | direct/注册表/微信验证器三处缺失都返回 AGENT_RUNTIME_TOOL_MISSING；视图仍 NOT_RUN + partial=true | PASS | `docs/evidence/e-all/offline/raw.log#F04` |
| F05 | facade | desktop/agent-tools-ipc.cjs 源码中所有 CODES.X 引用都能在该模块的 CODES 表里找到 | agent-tools-ipc.cjs 的 26 个 CODES 引用与 2 个 EXPORT_CODES 引用全部存在 | PASS | `docs/evidence/e-all/offline/raw.log#F05` |
| R01 | redaction | 键集合 == 契约 returns.properties（+ok:true）；files[] 每项只有 path/status/addedLines/removedLines；JSON 无 content/source 字段与任何敏感串 | 字段与契约一致（21 项）；files[] 只有 4 个字段；无 content/source/prompt；无路径/Key/data URL/源码标记 | PASS | `docs/evidence/e-all/offline/raw.log#R01` |
| R02 | redaction | issues[].message ≤240、无盘符路径/data URI/Key；issue.file 只能是相对路径；issue 字段集合固定 | issues 保留但已脱敏：绝对路径 file 丢弃、message ≤240、无路径/base64/Key | PASS | `docs/evidence/e-all/offline/raw.log#R02` |
| R03 | redaction | request 键集合 == ["utterance"]；文本无人可读的绝对路径/data URI/Key；多传 messages/root/prompt 一律 AGENT_PAYLOAD_INVALID 且零模型调用 | request 只有 utterance；文本无路径/base64/Key；夹带 messages → AGENT_PAYLOAD_INVALID、零模型调用 | PASS | `docs/evidence/e-all/offline/raw.log#R03` |
| R04 | redaction | 三个只读结果的 JSON 不含候选源码正文/路径/Key/data URI；get_diff files[] 只有 path/status/sha256/bytes | get_diff/getAttemptState/getRun 均只回摘要字段；无路径/Key/base64/源码正文 | PASS | `docs/evidence/e-all/offline/raw.log#R04` |
| R05 | redaction | 三个 IPC 信封 JSON 不含私有 userData 根、盘符路径、Key、base64 data URI | 三个 IPC 信封均无私有根/盘符路径/Key/base64/源码标记 | PASS | `docs/evidence/e-all/offline/raw.log#R05` |
| T01 | presentation | 视图恒有 filesTruncated:boolean 与 filesTruncatedCount:int；未截断时为 false/0 | 两个字段恒存在且未截断时为 false/0；未变更文件不进入 files[] | PASS | `docs/evidence/e-all/offline/raw.log#T01` |
| T02 | presentation | 70 个变更 → files 恰好 64 项、filesTruncated=true、filesTruncatedCount=6，且 5 个 pages/** 全部在 files 中 | files=64、filesTruncated=true、filesTruncatedCount=6，5 个 pages/** 全部可见；get_diff 与视图序列逐项相同、unchanged 零占用、counts 全树事实 | PASS | `docs/evidence/e-all/offline/raw.log#T02` |
| T03 | presentation | 把 pages/menu/index.wxml 改成新内容后，get_diff 结果里必须出现该变更条目（status=modified）；不得只返回 64 个 unchanged 条目 | 截断时变更条目仍可见（get_diff 只返回 changed） | PASS | `docs/evidence/e-all/offline/raw.log#T03` |
| T04 | presentation | checks 长度 4、顺序固定，每项 checkId/status/stale/at 齐备，status ∈ {PASS,FAIL,BLOCKED,NOT_RUN} | 四项 checks 齐备、全部 NOT_RUN、partial=true（无证据不冒充通过） | PASS | `docs/evidence/e-all/offline/raw.log#T04` |
| T05 | presentation | 40 个大文件（合计 > diffMaxBytes）+ 3 个页面：两出口 files 序列逐项相同、截断数相同；不得一个按字节截、一个按文件数截 | 字节预算先撞线时两出口仍逐项一致（view 24 / diff 24） | PASS | `docs/evidence/e-all/offline/raw.log#T05` |
| A01 | advisory | fixture 声明 sha ≠ Base 真源 sha；ed42d53..HEAD 未触碰相关目录；真跑该测试仍以同一码失败 → 结论 pre-existing | 确认 pre-existing：fixture 声明 1547a4fe5305… 与 Base 真源 3d7f1b9ed36a… 已不一致；ed42d53..HEAD 未触碰相关目录；真跑仍失败于 SOURCE_BUNDLE_FILE_HASH_MISMATCH（expected 1547a4fe5305… ≠ actual 4545944bbc02…），不阻塞 E1–E4 | PASS | `docs/evidence/e-all/offline/raw.log#A01` |
| W01 | wiring | code=AGENT_RUNTIME_TOOL_MISSING；budget.calls=0；describe().ready=false | 缺凭据 → AGENT_RUNTIME_TOOL_MISSING，零上游调用 | PASS | `docs/evidence/e-all/offline/raw.log#W01` |
| W02 | wiring | code=AGENT_TXN_ABORTED；上游调用 1 次；候选树无新增文件 | 上游故障 → AGENT_TXN_ABORTED，调用台账记 1 次失败 | PASS | `docs/evidence/e-all/offline/raw.log#W02` |
| W03 | wiring | code=AGENT_IMAGE_INVALID；budget.calls=0 | 资产缺失 → AGENT_IMAGE_INVALID，零上游调用 | PASS | `docs/evidence/e-all/offline/raw.log#W03` |
| W04 | wiring | status=BLOCKED；reason 非空；shots 为空；不因缺能力就报 PASS | 缺导出树 → BLOCKED（带原因），不会冒充 PASS | PASS | `docs/evidence/e-all/offline/raw.log#W04` |
| G01 | guard | 四种失败路径都抛错 | 断言工具在四种失败路径上都抛错（报告具备判据价值） | PASS | `docs/evidence/e-all/offline/raw.log#G01` |
| G02 | guard | 没有未清理的 e-all-* 临时根 | 无残留临时根（每个用例自清） | PASS | `docs/evidence/e-all/offline/raw.log#G02` |
| G03 | guard | 报告与日志都不命中密钥、base64 图片、盘符或 UNC 路径 | 报告与原始日志未命中 Key / data URL / 盘符或 UNC 路径 / 本机路径片段 | PASS | `docs/evidence/e-all/offline/raw.log#G03` |
