# 大工程内存与 SQLite 查询迁移计划

> 更新：2026-11-20。状态：`Q5a`–`Q5g` 已实现并提交，`Q5g` 加固完成，`Q6-0` 验收协议已冻结，`Q6-1` 应用集成走查已通过，`Q6-2` 正式 A/B 已采集并判定未通过（延迟与交互未通过，峰值未决）；`R5` 新候选已按同一冻结协议完成 `18` 次正式复测，仍判定未通过（正确性与稳态内存收益通过，延迟与交互未通过，峰值未决）；`R6` 打开、评估、导出、工作台统计与交互筛选修正已实现并完成局部诊断；首次正式 `T1` 复测因 backend runtime worker 退出中止，已定位为 Undici 8 的 h2 空闲会话超时未处理异常并修复为 HTTP/1.1-only，候选已重建（`app.asar` SHA-256 `96C4043BC3DAB5027EB836C7B213A5C0B08C4BD22E588603637FBF0DE1B4652D`），已获授权并在新证据根 `lg-memory-query-r6b-20261120-01` 完成正式 `Q6-0` 全部 `18` 次配对，总判定仍为 **fail**（稳态内存收益通过，打开延迟与 T1 窗口相对交互未通过，峰值未决；`T2-cold` 有 `1` 次候选仅因 tree sampler 缺口 `850.7 ms` 无效，未改写证据，该场景正式 `3` 对条件不完整；已获授权按 `AB` 顺序补跑该对一次：候选重跑有效，U0 重跑在 workspace 开始时 `fetch failed` 退出，该场景正式 `3` 对条件仍未补齐，用户已接受以 `2` 对有效证据收口、不再重试）；窗口正文已改按窗口批量读取，局部 p95 已回到 `U0` 相邻读数附近；`Q5f` 实施前的剩余全量读口清点见「Q5 剩余全量读口清点」。原有阶段状态如下：`Q0a` 冻结、小/中/大样本摸底及 `Q1` 单点实现、一对 T1 机制检查已完成；`Q1` 已按决定 C 收口为未证实收益的研究起点，`Q2a` 设计已接受，`Q2b` 最小责任分离已实现、排序单列瞬态已修正并通过定向验证；`Q2c` 评估后暂缓；`Q3` 只读设计门已交付并收口（`D3` 裁决 A、`D1`/`D2`/`D4`/`D5`/`D6` 与预算已冻结），并另行授权完成 `Q3` 小样本机制实现（测试自有 SQLite 文件、不接生产 reader）：机制模块 + `23` 项小样本测试 + `7` 文件 `98` 项定向回归，`typecheck`/`lint`/`check`/格式化检查通过；审查发现的事务收尾、文件所有权、会话/代身份、代预算、WAL 观察与关闭重试缺口已修复；`D6` 已用 Q0d `917,793` 行导出完成两代真实磁盘校准，回填 `448 MiB` 绝对上限并新增超限关闭/删库/`file.io_failed` 回归，`Q3` 机制阶段收口；`Q4` 只读设计门及审阅后的契约补充已交付（2026-11-13），架构/生命周期原则以候选记录、未整体冻结七项；`Q4a` 小样本机制实现已完成（共享语义核心 + 测试自有 SQLite 的 schema v2 查询适配器）；schema v2 首轮用文本结构在两代磁盘上校准（`994,344,960` 字节主库、`309,902,312` 字节 WAL），暴露出提交期整代重写的写入浪费；随后裁决 `Q4-D2a`—`Q4-D2c`（WAL 沿用 `64 MiB` 预留且提交不整代重写、文本列改整数代理键、结果不内联只改整数键）；2026-11-14 按裁决完成整数键重构（适配器测试 `6` → `8` 项、`4` 文件 `41` 项定向回归，`typecheck`/`lint`/`check`/格式化检查通过），重新校准两代主库 `335,638,528` 字节、WAL 高水位 `8,343,032` 字节，固定状态样本提交各只改 `1` 行，冻结公式候选为 `448 MiB`、实测 WAL 口径为 `384 MiB`；随后只读审查发现扩展状态部分重编号、失败事务内存键未回滚、比较器相等路径秩拆分与全扩展状态提交整代重写四类缺陷，已按修复计划改为状态身份键/排序秩分离、事务快照回滚、路径秩按比较器相等分组及码表级排序秩更新，适配器测试 `8` → `12` 项、`4` 文件 `45` 项定向回归通过，复测两代主库高水位 `335,642,624` 字节、WAL `8,343,032` 字节且提交不更新正文行，最终上限仍未冻结；2026-11-14 又按单独授权完成 `Q4b` 测试自有 SQLite 视图成员实现（`query_view`/`query_view_member`/`query_view_state`、窗口/行范围/行索引/锚点、分批候选、短事务发布、内容/页面增量、页面删除重编号、结构失效与分批回收），适配器测试 `12` → `15` 项、`4` 文件 `48` 项定向回归通过；按同一冻结公式完成两代 `917,793` 行、每代一个完整视图的磁盘校准，主库高水位 `422,555,648` 字节、WAL `8,240,032` 字节、SHM `32,768` 字节，冻结公式候选升至 `512 MiB`、实测 WAL 口径仍为 `448 MiB`，schema v2 上限未冻结、`Q3` v1 `448 MiB` 仍为当前冻结值；2026-11-14 再按单独授权完成 `Q4c` 测试自有 SQLite 的文字搜索与 `src`/`dst` 正文排序：复用共享 matcher 与 `Intl.Collator`、有界扫描、按视图隔离的 TEMP 运行表、多轮归并及取消/内容版本/正文缺源守卫，适配器测试 `15` → `23` 项、`4` 文件 `56` 项定向回归，`typecheck`/`lint`/`check`/格式化检查通过；随后按单独授权用 `PRAGMA temp_store_directory` 实测 TEMP 文件，并完成 Q0d `917,793` 行大样本校准：全量 `src` 升序、`dst` 降序、原文搜索与搜索+排序均与独立预期一致，TEMP 峰值 `267,981,932` 字节（`255.57 MiB`）；随后又授权完成单次组合校准，同时保留两代行、两个完整视图与全量 `src` 排序 TEMP，合计峰值 `690,705,872` 字节（`658.71 MiB`），冻结公式含 TEMP 为 `757,802,344` 字节（`722.70 MiB`）→ `768 MiB`、实测 WAL 口径 → `704 MiB`，均未冻结；组合校准同时把 FIFO 归并的最低工作区行数修正为 `1,704,514`（原均衡层级估算 `1,048,865` 偏低）。`Q4d` 生产接线已实现并通过定向验证；2026-11-15 完成 `Q5a` 统计与工作台 SQL 聚合（共享状态计数、每文件聚合、零条目资产与空路径口径，`6` 文件 `173` 项定向测试及 `typecheck`/`lint`/`check`/格式化检查通过）；随后完成 `Q5b` 事务内写入范围、`Q5c` 有界工作区快照、`Q5d` 有界质量统计、`Q5e` 批量规划快照、`Q5f` 条目缓存迁移与 `Q5g` 远端按资产读取并均已提交，`Q6-0` 验收协议已冻结，`Q6-1` 应用集成走查已通过，`Q6-2` 已完成采集并判定未通过。2026-11-14 用户裁决 schema v2 绝对磁盘上限为 `768 MiB`（`805,306,368` 字节，冻结公式含 TEMP 的取整值），并授权完成 `Q4d` 生产接线（实现见「Q4d 生产接线实现」）；`Q6-0` 正式验收协议已冻结。
>
> 已完成的机制阶段为另行授权的 `Q3` 小样本实现与 `D6` 校准：新增 `src/backend/database/proofreading-query-cache.ts` 机制模块与其测试，使用测试自有临时 SQLite 文件验证存放/身份/发布/增量/清理/取消协议，并修复审查发现的清理、事务、身份、代预算、WAL 与关闭重试缺口；随后用 Q0d 冷 T2 导出完成两代 `917,793` 行真实磁盘写入校准，回填绝对上限并补超限行为。`npm run check` 分层规则禁止 `src/backend/cache/` 直接 `import "node:sqlite"`，故 SQLite 连接生命周期落在 `database/` 白名单边界，磁盘 IO 经 `NativeFs`。不接生产 reader、不改 `ItemCache`/现有缓存链路、不构建/不启动应用/不跑性能/真实模型/远端/安装替换、不暂存、提交或推送。校准证据见 `C:\Users\bennyli\AppData\Local\Temp\opencode\lg-memory-query-q3-d6-calibration-20261113-01`。
>
> `Q4a` 实现轮完成用户单独授权的共享语义核心与测试自有 SQLite 的 schema v2 查询适配器，reader 与适配器共用筛选、自然序、计数和面板语义；适配器仅被测试引用，不接生产、不删除 `item_by_id`。该轮不跑大样本校准/构建/应用/性能。随后单独授权的两轮磁盘校准见「Q4a schema v2 文本结构磁盘校准」与「Q4a 整数键实现与重新校准」：第一轮文本结构暴露出提交期整代重写，第二轮整数键结构消除了正文行整代重写；修复轮进一步把扩展状态排序限制在 `query_status` 码表，并复测两代磁盘高水位。随后单独授权的 `Q4b` 轮完成测试自有 SQLite 的视图成员生命周期、窗口/行范围/行索引/锚点、增量保留与失效回收，并把 `view_member` 纳入同一公式重新校准两代磁盘，见「Q4b 视图成员实现与磁盘校准」。其后单独授权的 `Q4c` 轮完成文字搜索与 `src`/`dst` 正文排序的候选缩小、有界扫描、TEMP 运行表和多轮归并，见「Q4c 文本搜索与正文排序实现」；随后的 `Q4c` 校准轮用专用 `PRAGMA temp_store_directory` 实测 TEMP 文件，并在 Q0d `917,793` 行上验证全量正文排序、搜索与组合查询，见「Q4c 大样本 TEMP 校准」；最后的组合校准轮在同一次测试自有 SQLite 运行中同时保留两代行、两个完整视图与全量 `src` 排序 TEMP，闭合了 Q4b 主库与 Q4c TEMP 只能事后复合的缺口，并把归并工作区下限修正为 FIFO 队列口径，见「Q4c 两代 + 两视图 + 全量正文排序组合校准」。

后续任务入口：[R6 收口后的查询性能修复计划](MEMORY-QUERY-FOLLOWUP-PLAN.md)。该文件仅维护后续探索、实施候选与验证安排；本文件继续维护冻结协议、预算裁决与历史结论，R6 收口和 **fail** 判定不变。

## 1. 目标、边界与历史证据

目标是降低大工程的长期内存占用，同时保持当前查询、编辑、校对、导出和任务行为。优先消除重复持有，再把适合的查询移交 SQLite；不是为了降低 JS 堆而把等量占用转到原生内存、另一个进程或每次操作的全量重算。

- 保留 SQLite 和 `.lg` 作为工程事实的唯一权威来源。磁盘上的可重建查询投影不是第二个事实写入口。
- 目标形态是“唯一正文读取入口 + 独立评估结果 + 磁盘查询索引 + 有预算的热数据”。唯一权威来源不禁止可重建磁盘投影，但禁止长期维护两套完整 JS 正文镜像。
- 不预先承诺减少多少 MiB。原型容量、JS 堆、进程私有提交、工作集分别报告，不能互相替代。
- 首轮不换数据库、不换语言、不引入压缩、SAB、FTS 或新的全文匹配引擎。它们不是本方案的必要条件。
- 首轮不修改内置产品技能及其脚本，不恢复旧 P2，不默认启动旧 P4/P5。工作区脚本自己的全量加载作为独立影响记录，不借本计划自动扩大维护范围。
- 不改变公开 API/SSE 字段、工作区 JSONL 形状、选择范围、排序规则及写入授权。内部同步端口改异步时，应更新直接调用者，而不是建立永久的双实现兼容层。

历史关系：现有 [PLAN.md](PLAN.md) 和其中引用的 P1/P2 归档保持原样。本文件使用 `Q0`—`Q6` 编号，不改写旧验收结果或旧门槛。P1 留在新基线中；旧列式实验未证明产品收益，不等于本方案已被证伪。约 `+135 MiB` 的历史私有提交增量仍未在产品 isolate 内定量归因，不将“V8 保留页”写成已确认原因，也不将消除它作为本方案的既定收益。

固定基线 `U0` 是 `Q0a` 冻结的整个脏工作区，而非纯 `HEAD`，也不是以后不断变化的当前工作区。冻结时 `HEAD` 为 `6210aee0ff07f35a35e43ccd27ad82bbf94c4d0c`，分支为 `feat/agent-proofreading-auto-resume`；已有其他任务改动和未跟踪的 `compute-worker-integration.test.ts` 均须保留。当前工作区已有 `Q1` 与 `Q2b` 候选，不能重新命名为已通过的 `U0`。未来执行前重新清点，明确相对 `U0` 的任务差异与无关差异，配对两侧包含相同的无关改动。

**授权门：** 先前分别授权的冻结、摸底、单点实现、隔离构建、驱动修正、完整重跑及汇总/清理已经执行；其后另获授权执行 `Q2b` 实现、排序单列瞬态修正、定向验证、`Q3` 只读设计门交付、`D3` 阶段边界裁决、`D1`/`D2`/`D4`/`D5`/`D6` 与预算冻结、`Q3` 小样本机制实现（测试自有 SQLite 文件、不接生产 reader）及 `D6` 校准。2026-11-13 的 `Q4` 只读设计门及审阅后的契约补充仅授权盘点、设计与计划修改，不改产品代码、不创建 SQLite、不运行测试/应用/性能，也不等于 `Q4` 原则冻结或 `Q4a` 实施授权。其后用户单独授权 `Q4a` 小样本实现（测试自有 SQLite、不接生产），该授权不覆盖 `Q4b`—`Q4d`、`Q4` 原则冻结或 schema/预算冻结；随后又单独授权并完成 `Q4a` schema v2 两代磁盘校准（Q0d `917,793` 行，测试自有 SQLite），该校准不覆盖 `Q4b`、生产接线或最终上限冻结；2026-11-13 又基于该读数裁决 `Q4-D2a`—`Q4-D2c` 的三项结构方向，该轮裁决只写入本计划、不含代码实施或重新校准；2026-11-14 用户单独授权并完成「schema v2 整数键重构与重新校准」（测试自有 SQLite、只改 `proofreading-query-adapter` 与其测试、随后重新校准），该授权仍不覆盖 `Q4b`—`Q4d`、生产接线、最终上限冻结或其他阶段；同日用户批准并执行该轮只读审查发现的四类缺陷修复（仍限测试自有 SQLite、适配器与其测试、复测两代磁盘），该授权同样不覆盖 `Q4b`—`Q4d`、生产接线或上限冻结；同日用户另行授权并完成 `Q4b` 测试自有 SQLite 的视图成员、窗口、行范围、行索引、锚点与生命周期验证，以及按同一冻结公式的磁盘校准（不接生产 reader、不改 `ItemCache`、不构建/启动应用、不跑性能/真实模型/远端），该授权不覆盖 `Q4c`—`Q4d`、生产接线或 schema v2 上限冻结。随后用户又单独授权并完成 `Q4c` 测试自有 SQLite 的文字搜索与正文排序（共享 matcher/`Intl.Collator`、分块 TEMP 运行表、多轮归并、取消/内容版本/正文缺源守卫与工作区上限；不接生产 reader、不改 `ItemCache`、不构建/启动应用、不跑性能/真实模型/远端），该授权同样不覆盖 `Q4d`、生产接线或 schema v2 上限冻结；其后用户继续单独授权并完成 `Q4c` 的 TEMP 文件峰值与 Q0d `917,793` 行大样本校准（专用 `PRAGMA temp_store_directory`、显式提高机制工作区行上限、只读 Q0d 导出并写测试自有 SQLite；仍不接生产 reader、不构建/启动应用、不跑性能/真实模型/远端），该校准不覆盖 `Q4d`、生产接线或 schema v2 上限冻结。其后用户又单独授权并完成 `Q4c` 两代行 + 两完整视图 + 全量 `src` 排序 TEMP 的组合校准（同一次测试自有 SQLite 运行、专用 TEMP 目录、`10ms` 组合采样；仍不接生产 reader、不改 `ItemCache`、不构建/启动应用、不跑性能/真实模型/远端），该组合校准同样不覆盖 `Q4d`、生产接线或 schema v2 上限冻结。2026-11-14 用户裁决 schema v2 绝对磁盘上限为 `768 MiB`，并单独授权 `Q4d` 生产接线（`ProofreadingCache`/`CacheManager`、`AppPathService` 会话根、崩溃残留回收、`state = unavailable`、错误映射与资源清理，并在行为门通过后移除 `item_by_id`/`natural_row_ids`/生产视图数组）；该授权不覆盖 `Q5`—`Q6`、`Q3` v1 数值改写、构建/应用/性能/真实模型/远端或提交推送。后续按决策分类确认原则与候选验证范围，不要求先冻结未经验证的 schema/索引或预算；生产接线、应用运行、性能采集、`Q2c` 和候选保留决定均不自动获授权。每阶段交付审阅后再决定是否继续；提交、推送、真实模型、安装替换始终单独确认。

### 1.1 当前证据索引与结论边界

下表目录均位于 `C:\Users\bennyli\AppData\Local\Temp\opencode`。目录名、运行身份和原始文件共同定位证据，不把归档内当时的“下一步”或“等待审阅”视为本次状态。

|证据目录|已完成内容与权威入口|限制|
|---|---|---|
|`lg-memory-query-q0a-20261109-01`|`U0` 快照、消费者清单、契约矩阵与驱动规格；`README.md`、`manifests/worktree-files.json`|冻结身份不是产品收益证明|
|`lg-memory-query-q0b-20261109-01`|`2,000` 行真实应用及语义夹具预检；`README.md`、各运行请求/结果|已有连续变更、重建/失效、质量统计及热/冷工作区的部分覆盖，不是完整正式矩阵|
|`lg-memory-query-q0c-20261109-01`|`100,000` 行 T1、冷 T2 单轮摸底；`README.md`|没有跨轮噪声或大样本连续操作结论|
|`lg-memory-query-q0d-20261109-01`|`917,793` 行 T1、冷 T2 历史摸底；`docs/NEXT-STEP.md` 记录当时提出的 Q1 单点和保存问题|历史参照，不能直接与后来的候选作正式配对|
|`lg-memory-query-q1-20261109-01`|Q1 隔离构建、原始运行与失败归档；`README.md`、`builds/build-a.json`、`failed-runs/`|已由新根取代汇总角色，原始失败和构建证据不改写|
|`lg-memory-query-q1-20261110-02`|修正短 `fp` 门禁后的完整重跑；`summary/results.json`、`summary/sampling.json`、`cleanup.json`|本次 Q1 运行与汇总入口，不是正式 A/B 验收|
|`lg-memory-query-q4b-view-calibration-20261114-01`|`Q4b` 两代 `917,793` 行 + 每代完整视图磁盘校准；`summary.json`、`readings.jsonl`、`calibration.test.ts.txt`、`README.md`|校准测试运行后已移除；只证明测试自有 SQLite 的结构与磁盘高水位，不代表生产接线、性能或正式验收|
|`lg-memory-query-q4c-text-calibration-20261114-01`|`Q4c` 单代 `917,793` 行全量 `src`/`dst` 正文排序、原文搜索、搜索+排序与 TEMP 文件高水位校准；`summary.json`、`readings.jsonl`、`calibration.test.ts.txt`、`README.md`、`attempt-01-filtered-454337/`、`attempt-02-all-outcomes-1m/`|校准测试运行后已移除；单代四视图结构不能直接替代 Q4b 两代主库口径，TEMP 瞬时采样间隔 `10ms`，不代表生产接线、性能或正式验收；其中按均衡层级估算的归并下限已被组合校准更正|
|`lg-memory-query-q4c-two-generation-calibration-20261114-01`|`Q4c` 同一次运行内两代 `917,793` 行 + 两个完整自然序视图 + 全量 `src` 排序 TEMP 的组合校准；`summary.json`、`readings.jsonl`、`calibration.test.ts.txt`、`README.md`、`combined-monitor.mjs`、`merge-analysis.mjs`、`merge-analysis.json`、`attempt-01-summary-after-close/`|校准测试运行后已移除；只证明测试自有 SQLite 的单次组合结构与磁盘高水位，第三个视图在首个成员处取消，不覆盖并发、worker 正文传输、生产接线、性能或正式验收|

新 Q1 根的 `preflight-02`、`t1-a-02`、`t1-b-02`、`cold-t2-02` 成功门分别为 `7/7`、`22/22`、`22/22`、`21/21`；`analyze.mjs`、`summarize.mjs`、`cleanup.mjs` 均通过且无失败项。这里的“通过”仅指对应驱动门和记录，不代表第 3、7 节全矩阵已通过。

**本轮角色固定为 A = Q1 候选、B = 冻结参考构建**，不是按通常习惯猜测 A 为基线；构建身份见新根 `builds/a/app`、`builds/b/app` 及身份记录。以下仅抄录单轮观察值：

|T1 指标|A：Q1 候选|B：参考|可以得出的结论|
|---|---|---|---|
|首次评估|`94,658 ms`|`88,675 ms`|A 约慢 `6.75%`，收益或回归均待重复验证|
|首次保存|`7,127 ms`|`7,245 ms`|不能归因于投影顺序，仍属独立问题|
|终态树私有提交中位数|`1,285.08 MiB`|`1,262.13 MiB`|A 高约 `1.82%`，未证明稳态下降|
|树私有提交观测峰值|`1,780.81 MiB`|`1,993.18 MiB`|A 低约 `10.65%`，不是完整进程树峰值验收|

仍须保留的限制：

- `cold-t2-02` 使用 B 的 `builds/b/app`，只绑定同根 `t1-b-02`；`workspace` 为 `159,515 ms`，内容、ID、计数、警告和 reset 一致。这证明参考构建的驱动/输出检查，不是 Q1 候选的冷 T2 对照；候选冷 T2 和热工作区尚无本轮配对。
- T1 每侧仅 `36` 次混合热查询，每动作 `6` 次；窗口 p95 为 A `7 ms`、B `17 ms`。混合 p95 的 `170/281 ms` 不能代替各动作门槛，不能据此宣称筛选、全文搜索或排序均已验收。
- 树采样实际约 `1.24–1.29 s`；短寿命脚本宿主的 `scriptChildren.dataRows` 为 `0`。`summary/sampling.json` 通过不等于短宿主或所有短峰值被覆盖，完整进程树峰值仍未决。
- `summary/results.json` 的 `environment` 是空数组，`summary/` 无 `environment-*.json`。汇总中的环境文件说明是模板文字，不是本轮环境证据，不能用旧轮环境补作本轮采集。
- `44/44` 是隔离驱动反例测试。产品测试源码已有新增断言，但运行记录须另行逐项核对，不能将驱动通过扩大为产品语义全矩阵通过。新旧根结果不合并充当正式重复。

`fp` 是 `4` 字符 base36 短冲突令牌，不是唯一 ID。新根仅保留 `fingerprintPresent` 成功门，重复数量作诊断；真正的完整性与唯一性由 entry/extra 的 `item_id` 等检查证明。旧根误判和启动期后端/网络失败均保留原证据，不改写成成功。

本次修改会改变本计划相对冻结快照的字节身份；旧 `cleanup.json` 只证明其记录时的工作区一致性，不证明本次修改后的工作区仍与旧快照相同。后续另建新快照，不重写旧锁、旧清理记录、夹具、驱动或原始 JSON。

## 2. 已确认的责任入口与隐藏依赖

以下是源码与只读归档核对所得事实，不是新的产品内存测量；执行时应按符号复核。

|责任入口|当前行为|计划影响|
|---|---|---|
|[ProjectDatabaseAccess](src/backend/database/project-database-access.ts) 的 `read_all_items`|`SELECT id, data FROM items ORDER BY id` 后 `.all()`、解析 JSON|加载峰值与有界读取入口|
|[ProjectDataReader](src/backend/project/project-data-reader.ts) 的 `read_snapshot` / `read_items`|产生全量规范条目数组|最后移除加载期全量正文契约|
|[CacheManager](src/backend/cache/cache-manager.ts) / `ItemCache`（历史文件已在 Q5f 移除）|仍安装全量 `Map<number, ProjectItemPublicRecord>`；`readBatches` 已改为同步投影后深克隆，预算仍序列化完整记录|Q1 改复制目标，不改正文拥有权与常驻模型|
|[ProofreadingCache](src/backend/cache/proofreading-cache.ts) 的 `build_full` / `read_sync_batches` / `to_runtime_item`|将校对投影传给 `readBatches`，先解释姓名/内部路径再丢弃无关字段；同步身份及取消守卫保持|复核完整/增量投影一致性；后续正文读取适配器的组合入口|
|[ComputeWorkerClient](src/backend/worker/compute-worker-client.ts)|`postMessage` 跨线程传输；P1 保持单批背压和作业 FIFO|保留线程隔离、取消与结算屏障|
|[proofreading-reader.ts](src/shared/proofreading/proofreading-reader.ts) 的 `begin_evaluated_full`|批次只把定位、状态和评估事实写入 `item_by_id`；正文经窄源端口按需读取|正文与评估结果已拆分，常驻状态不再保留第二份完整正文|
|同文件的 `upsert_runtime_item_in_state` / `apply_counter_delta`|只读取上一代常驻评估记录扣旧计数，再评估新条目、加新计数；不读取旧正文|旧计数贡献已独立；后续紧凑化仍须保留同一去重与失效语义|
|同文件的 `resolve_proofreading_rows` / `create_list_view_cache`|遍历、筛选、排序；缓存完整 ID 顺序与反向 `Map`|数据库查询与磁盘视图成员索引|
|[list.ts](src/shared/proofreading/list.ts) / [text-pattern.ts](src/shared/text/text-pattern.ts)|`Intl.Collator("zh-Hans-CN")` 排序；共享字面量和 JS 正则语义|不能直接换成 SQLite 默认排序、`LIKE` 或分词搜索|
|[project-summary-service.ts](src/backend/project/project-summary-service.ts)|为工作台分组和统计复制全部条目|优先改为聚合与轻量查询|
|[workspace/service.ts](src/backend/agent/workspace/service.ts)|复制并排序完整条目，跨警告查询和写盘持有；预演也读取完整条目|有界快照导出、预演读取范围|
|[quality-rule-statistics-cache.ts](src/backend/cache/quality-rule-statistics-cache.ts)|`readItems()` 后生成全量文本组再送 worker|批次统计与结果聚合，不与旧 P2 混为一谈|
|[batch-translation-project-store.ts](src/backend/batch-translation/batch-translation-project-store.ts) / [batch-translation-runner.ts](src/backend/batch-translation/core/batch-translation-runner.ts)|任务启动深克隆全部条目，再准备目标、规划和上下文|迁移缓存前必须检查任务快照、上下文与规划存活期|
|[ProjectWriteStore](src/backend/project/project-write-store.ts) 的 `read_item_scope_records`|缓存重复组范围不可用或修订不匹配时回读全表|删除 `ItemCache` 前先替代该范围查询，避免每次保存全表读取|
|[project-committed-change.ts](src/backend/project/project-committed-change.ts)|完整替换事件携带全部规范记录|最后调整内部提交载荷，公开事件契约保持不变|
|[project-lifecycle-service.ts](src/backend/project/project-lifecycle-service.ts)|打开事务内还做预过滤对齐、重复协调与统计|不能只改 `.all()` 就宣称打开工程已经有界|
|[database-operations.ts](src/backend/database/database-operations.ts)|同工程排队；访问句柄只在批次有效；每批结束关闭连接|有界游标不能跨作用域复用，连接与长查询调度须单独验证|
|[translation-file-generation-service.ts](src/backend/file/translation-file-generation-service.ts) 的 `read_project_items`|读全表后生成完整 `Item[]`，再补重复组译文|译文生成的瞬态峰值；不能与工作区 JSONL 导出混称同一负载|
|[workspace-submission-service.ts](src/backend/remote/workspace-submission-service.ts) 的 `read_asset_items` / [novel-source-service.ts](src/backend/remote/novel-source-service.ts)|存在读全表后按资产处理的路径|记录按资产投影的候选，不为测量实际上传或访问远端|
|[project-content-service.ts](src/backend/project/project-content-service.ts) / [project-migrations.ts](src/backend/migration/project-migrations.ts) 及其迁移操作|内容变更及部分打开期迁移读取完整条目|区分普通热查询、显式批量操作与一次性迁移，避免漏计或混测|

补充：`read_project_preview` 当前虽只读取状态，仍会 `.all()` 生成全量状态数组；不能把它描述为已经只返回 SQL 计数。`ItemCache.replace` 的浅复制不等于复制全部字符串；各容器独立成本仍待测。

当前复制链为“完整记录 → 完整 `JSON.stringify` 预算估算 → 同步 `to_runtime_item` 投影 → 投影结果 `structuredClone` → worker 消息克隆 → 后端投影与评估进入 reader”。Q1 未消除完整序列化、投影隔离或跨线程克隆。`ItemCache.readItem` 仍只做顶层浅复制；`Q2b` 在源适配器归一化姓名并在响应边界 `structuredClone`，但不把浅复制本身当作嵌套隔离已成立的依据。

首次保存约 `8 秒` 仍未归因：`ItemCache.readWriteScope` 的首次全表重复组构建、`ProjectWriteStore.read_item_scope_records` 的修订不匹配全表回读只是候选路径，尚无实际命中及分段耗时证据。本次不诊断、不提前预热；若另行授权，分开比较首次/后续保存、数据库事务和提交后同步，不能把该问题归入 Q1 的预期收益。

`Q0a` 的消费者清单按“会话常驻”“单次操作瞬态”“条件性迁移/批量操作”分类，记录拥有者、字段、数量级、复制边界、释放点和受影响契约。仅使用 `CacheReadPort` 的小型规则、提示词或语言读口不等于持有全量正文；清单不自动授权重构每个消费者。

## 3. 必须守住的行为

依据现有实现及相邻测试，以下是迁移的硬门槛：

1. 正文、评估、计数与响应修订一致。规则、语言、格式上下文、工程世代变化后，迟到结果不得发布。
2. 新评估完整成功后才发布。失败、取消或缺批不能破坏旧完整结果，也不能暴露半状态；失效后查询仍按现有同步责任等待或报告错误。
3. 普通条目增量更新当前窗口内容，但保留该视图的成员与顺序；用户重新查询才重新筛选和排序。结构变化、完整同步及相关文件归属变化按原语义撤销旧 `view_id`。
4. `row_ids_range`、`row_index`、锚点恢复、`items_by_row_ids`、批量选择与当前视图一致。警告查询、摘要和上下文不替换 GUI 视图。
5. 上下文遵守同文件边界、空白过滤与当前名额规则；PDF 页面身份、处置和文本条目不能混淆；容器路径与内部路径共同确定文件范围。
6. 搜索覆盖正文和姓名，保留多关键字 OR、`NFKC`、共享 casefold、空输入与非法正则行为。非法正则在列表中提示但不裁剪结果；不可改成静默空列表。
7. 排序保留 `Intl.Collator`、状态排序位、自然顺序兜底和混合 PDF 行规则。降序不意味着把所有自然顺序兜底一起反转。
8. 警告摘要按条目及警告类型去重。无警告不等于无术语应用；不能丢弃健康条目的有效术语结果。姓名数组的后续格式信息和完整 `extra_field` 在详情、提交与导出中保留。
9. `.lg` 仍经 `ProjectWriteStore` 提交，顺序为事实提交、运行态更新、公开通知。提交后查询缓存失败不能伪装成事实回滚或诱导重复写入，继续遵守 `data.committed_sync_failed` 语义。
10. 工程卸载、切换、同路径重开、关闭与取消都等实际游标、worker、写句柄结算后清理。产品 Agent 和 GUI 不另建互相独立的质量判定逻辑。

## 4. 目标架构与首版存储选择

```text
.lg：唯一工程事实；ProjectWriteStore：唯一语义写入口
  │ 按身份、范围和修订读取
  ├─ 有预算的正文热缓存 ───────────────→ 当前窗口、编辑器、当前任务批次
  │
  └─ 可重建 SQLite 查询缓存
       ├─ 文件、顺序、状态等查询投影
       ├─ 评估摘要、稀疏警告证据、术语应用
       └─ 当前 view_id 的成员与 ordinal 索引
            ↑
       计算线程：只接收有界不可变输入，返回评估事实
```

### 4.1 推荐的首版范围

- `Q3` 优先验证**每个工程会话专用的磁盘 SQLite 缓存文件**，不是 `:memory:`。正文仍以 `.lg` 为权威；查询投影和评估结果可删除重建。
- 首版不跨应用启动复用查询缓存，不改 `.lg` schema，不加入用户工程格式兼容层。这样先验证磁盘查询缓存的可重建、发布与清理机制，避免把同路径文件替换、备份恢复后修订碰撞当作缓存命中；`Q3` 单独不降低生产内存，移除 `O(N)` 内存评估的收益由 `Q4` 迁移 reader 查询后兑现（见 `Q3` 设计门 D3）。
- 会话内复用评估，普通增量局部更新，不因离开校对页就销毁并重算。跨启动复用、把索引永久写入 `.lg` 等另作决策，不是本计划默认附带功能。
- `Q3` 设计门只选择一种产品存放方案，不长期同时维护 sidecar 和 `.lg` 两套实现。若会话缓存方案成本不合适，先交付证据、调整设计，而不是自动修改工程格式。

### 4.2 状态拥有者与预算

|状态|拥有者与寿命|约束|
|---|---|---|
|源条目与修订|`.lg`、`ProjectWriteStore`|查询缓存和 worker 不直接写用户事实|
|正文热缓存|后端工程读取入口，当前会话|同时限制估算字节和条目数；不返回可变共享引用|
|评估代与查询投影|后端会话查询缓存服务|磁盘存全量；JS 只缓存有预算的页与详情；`Q3` 先验证磁盘机制、`Q4` 迁移查询后撤除常驻 `O(N)` 评估 Map|
|列表成员与顺序|当前 `view_id`|默认只维护现有的一个活动视图及一个待发布候选；磁盘按位置和身份双向定位|
|批次输入、排序工作区|对应作业|字节、行数、并发数均有上限；超长单条单独处理，不截断数据|
|页面状态与阅读位置|现有前端拥有者|不把百万行缓存搬进 renderer|

预算分层冻结，不在 `Q0` 为尚未实现的组件凭空指定 MiB：

|冻结时点|内容|
|---|---|
|`Q0`|预算对象、计量方法、超限/超长单条规则、回收时点与测量上限；保留当前 `PROOFREADING_BATCH_BUDGET` 的 `20,000` 条 / 估算 `16 MiB` 和单批在途，不借基线采集调参|
|`Q2` 设计门|确认评估常驻与两代重叠的测量/停止上限、响应组装和临时扫描预算；仅在确有需要时新增详情热缓存并固定预算|
|`Q3` 设计门|已冻结（2026-11-12）：阶段边界 A（Q3 验证磁盘机制、Q4 兑现内存收益）与 SQL 连接数、页缓存、WAL、结果队列、候选代、磁盘空间校准方法及降级规则；具体数值见 Q3 设计门预算表。磁盘空间绝对上限已于 2026-11-13 按该方法的 Q0d 两代校准回填 `448 MiB`，`Q3` 机制阶段收口|
|`Q4` 设计门|只读设计门与审阅后的契约补充已交付（2026-11-13）；`Q4a` 小样本实现、两轮 schema v2 磁盘校准与审查缺陷修复/复测已执行（2026-11-14 整数键结构），`Q4-D2a`—`Q4-D2c` 已落地；`Q4b` 视图成员实现与两代磁盘校准已完成（测试自有 SQLite）；`Q4c` 文字搜索与正文排序机制已实现并通过小样本验证，随后完成 TEMP 文件峰值、Q0d `917,793` 行大样本校准与两代 + 两视图 + TEMP 组合校准；schema v2 上限已冻结 `768 MiB`，具体列/索引仍为候选；`Q4d` 生产接线已实现并通过定向验证，reader 仅保留为测试 oracle|
|`Q5` 设计门|确认任务批次与其余消费者的具体上限，再迁移对应读口|

各阶段在候选性能结果出现前固定相关预算；预算或算法调整生成新候选身份并重做适用对照，不在同一组结果里混用配置。输入 JSON 长度估算不是实际堆或原生内存的严格上界；真实占用仍须测量，超长单条单独处理并披露其峰值。内存紧张时让冷数据落盘，不创建第二套完整对象镜像。

上表状态归属描述最终目标，不代表 Q2 已落盘。Q2 仍保留 `ItemCache`，先移除 reader 的第二份正文，允许必要的 `O(N)` 评估状态；既有 ID/顺序索引、筛选/排序临时结果也须单列。`Q3` 验证评估落盘与查询投影的磁盘机制（测试自有 SQLite，不接生产 reader），`Q4` 迁移 reader 查询并撤除常驻 `O(N)` 评估 Map 后才兑现生产内存收益，不能提前宣称 Q2/Q3 已解决全部 `O(N)` 占用。

### 4.3 一致性、失败与清理

- 会话、评估代、查询视图采用显式身份。评估身份包含工程世代、实际源修订、规则及处理配置、算法/缓存 schema 版本；不能只用路径或汇总 `projectRevision`。
- 全量评估分批写入未发布代，校验总量、批序与身份后短事务切换活动代。候选失败只清理本代材料；旧数据的回收要等待使用者结算。
- 分批读 `.lg` 时，采用一致快照或“每批修订校验、变化即取消重启”中的一种明确方案。不得把旧评估与最新正文拼接。默认优先验证后者，以延续 P1 的失效/背压语义；旧窗口已返回的内容可继续显示，不冒充新修订。
- `.lg` 和缓存文件不假定存在跨文件原子提交。源提交之后缓存更新失败，标记不可用/待重建；在完整修订恢复前不返回“最新”成功响应。缓存故障与恢复失败都记录原始错误，不无说明地吞异常。
- 磁盘满、损坏、锁超时和权限错误必须有可观察恢复。故障恢复不得回退为全量 JS 镜像来掩盖问题；也不因派生缓存错误删除用户 `.lg`。
- 验证生成目录边界、跨实例隔离、工程关闭清理与崩溃残留回收。清理仅覆盖本缓存明确拥有的文件，不动工作区 `work`、用户材料、历史实验和其他实例。

## 5. 分阶段执行与停止门

每阶段交付：精确差异、行为证据、容量/性能读数、失败和未决项、继续或停止建议。正确性失败立即停止。基础阶段不要求独自达到最终节省比例，但不能凭结构更简洁就宣称产品内存改善。

### Q0 — 建立可重现基线与最小评估协议

目标是让后续比较可信，不是提前证明节省比例，也不是解释历史 `+135 MiB`。**状态：** `Q0a`—`Q0c` 及另获授权的 `Q0d` 大样本摸底已执行，见 §1.1；正式噪声方法、阈值与复测上限已由 `Q6-0` 冻结，见「Q6-0 验收协议冻结」。以下保留分步范围和执行门作为后续复现约束，不表示本次重跑，也不把所有原定交付追认为已完成。

#### Q0a — 离线冻结与契约清单

**状态：** `U0`、消费者清单、契约矩阵和最小驱动规格已冻结；第 5 项的正式验收参数已由 `Q6-0` 冻结，`Q0a` 快照仍不代表性能验收。

**原执行范围：** 在新任务目录保存基线材料、整理清单和驱动规格；不启动应用、不构建、不运行测试、不打开用户工程。以下材料已经冻结，待执行的协议项与已取得结果分开记录。

1. 已将当时完整工作区冻结为 `U0`。保存 `HEAD`、分支、完整 tracked diff、必要未跟踪文件和逐文件哈希；同时记录源码、测试、`builtin/`、锁文件、构建配置及运行资源身份。只保存 `git diff` 会漏掉未跟踪文件，只保存 `HEAD` 会丢失现有用户改动。后续复现读取该快照，新增快照使用新身份，不覆盖或重新定义 `U0`。
2. 建立独立源码快照，不复制用户 `userdata/`、日志或凭据。记录实际依赖版本与依赖锁身份；若复用依赖目录联接，期间不得更新依赖，构建前后核对身份。基线不得通过联接依赖仍在变化的源码或构建输出。
3. 完成第 2 节消费者分类及数据拥有关系图，覆盖加载、普通保存、完整提交、工作区、质量统计、批量规划及条件性全表操作。标出 `O(N)` 常驻和 `O(N)` 瞬态，区分共享引用、浅复制、深复制和跨线程克隆，不凭容器数量估算实际 MiB。
4. 对照第 3、7 节建立契约矩阵：行为、公开入口、独立预期、已有测试、缺口及补齐阶段。重点冻结普通编辑保留旧视图成员/顺序、Unicode 匹配、排序兜底、证据/姓名、重复组、修订失效与提交后失败；只补真实缺口，不重写全部测试。
5. 审阅第 6 节的操作、样本身份、采样时点、指标、超时、稳定性判定、噪声统计方法与复测上限；将最终收益门槛与各阶段机制门分开。运行版协议必须在对应采集前给出明确数值和判断方法，不能带着未决参数开始正式比较。

**交付/门：** 基线清单、消费者清单、契约矩阵、最小驱动规格与授权清单。`U0` 此时是冻结源码/输入，不冒充已取得的产品性能基线；用户审阅后决定是否进入 `Q0b`。

#### Q0b — 小样本真实应用预检

**状态：** `2,000` 行工程与语义夹具预检已完成；历史覆盖范围和旧驱动日志限制以该根 `README.md` 为准，不扩大为 Q1 候选已复跑。

**范围：** 另获授权后适配驱动、准备测试自有夹具、执行适用目标测试及启动隔离应用；默认不做诊断构建，不运行大工程。

1. 从小型自有源文件准备约 `2,000` 行的真实小工程，并用更小的独立夹具覆盖语义边界。记录条目数、正文/资产体积、规则、警告/术语密度、格式与哈希；不能只按行数称为“小工程”。旧裁剪夹具的限制见 §6.1。
2. 优先核对现有发行目录与 `U0` 的源码、构建参数和全部必要资源是否对应。仅有相同版本号、文件存在或单独的 `app.asar` 哈希不能证明对应关系；证据不足时报告缺口，另获隔离构建授权后从 `U0` 生成目录产物，不使用正在运行的安装版代替。
3. 从历史 P3 工具复制必要的隔离启动、采样和比较能力到新目录，核对当前 HTTP、实例注册、renderer 桥与退出契约；不在旧证据目录修改或直接重跑。每轮使用唯一应用根、工程副本、用户数据、端口和输出目录；资源联接仅指向已冻结的只读产物，不能指向会被下一轮构建覆盖的目录。
4. 校对和保存走现有 HTTP；工作区沿真实 Agent 工具路径，通过 loopback mock 固定调用 `workspace_run`，脚本仅输出固定标记，不加载全量 JSONL。只使用测试配置，不读取用户模型凭据、不请求真实模型、不增加产品测试 API；启动期额外网络/资源准备如会影响负载，必须预检并记录。
5. 验证启动、打开、同步、列表/窗口、查询、普通保存、冷/热工作区和正常关闭。记录驱动及 renderer 的请求顺序，确认冷路径之前未触发评估；普通编辑后先用旧 `view_id` 验证内容变化与成员/顺序保留，再发新查询。首次保存可能建立重复组索引，与后续保存分开记账。
6. 验证采样绑定、时间轴、阶段覆盖、子进程识别及本轮资源回收。先正常退出，异常时只回收本轮明确创建的进程；输出比较和大文件哈希放在应用退出后，避免比较器的内存与 IO 干扰负载。

**交付/门：** 可复现的小样本结果、驱动/采样身份、正确性输出与清理记录。现有 `GuiBackendBootstrap` 测试显式使用 `in_process`，真实 compute 集成测试只覆盖其自身边界；二者不能代替真实 GUI 的内存测量。接口不符、资源缺失、路径隔离或采样不可信时停在本阶段，不靠扩大样本排障。

#### Q0c — 有限规模摸底与进入实现的决定

**状态：** `100,000` 行 T1/冷 T2 已完成；其后另获授权的 `917,793` 行摸底归档为 `Q0d`，不重命名或重写旧阶段。两种规模均只有量级证据，不是最终验收。

**范围：** `Q0b` 通过并获运行授权后，先用 `100,000` 行样本，T1 校对和 T2 冷工作区各一轮，分别使用新进程；目的仅是确认量级、运行成本及测量能力。

- 只有中样本的操作、采样与清理可信，且仍需验证规模风险时，才提请用冻结的 `917,793` 行副本对上述两个负载各做至多一轮。大样本不是默认前置，也可推迟到 `Q1` 首次配对；不在 `Q0` 运行完整 T0—T5 矩阵或正式多轮 A/B。
- 分别记录打开、评估完成、首视图、热查询、保存、工作区完成等阶段标记，只对协议指定终态执行空闲观察，不要求每一步都等待 `60 s`。终态使用 §6.2 的操作完成时间窗，冷工作区不先构建 reader；热工作区在独立的规定场景里测，不混入冷场景。
- 单轮只有量级信息，不能估计可靠的跨轮噪声、宣称 `20%` 收益或完成最终峰值验收。跨轮波动和配对收益留给 §6.4；相邻阶段差值也不能直接归因到某一容器。
- 正式采集前审阅并冻结最终指标、阈值、噪声算法及复测上限；新增组件的具体预算按 §4.2 在对应设计门冻结。原计划要求在优化结果出现前确认这些参数，目前未核到冻结记录，因此 Q1 只作机制检查，不倒填为已按正式协议验收。不为获得更好结果临时调 GC、内存限制、批次或观察窗口。

**交付/门：** 已采样本与未采范围、操作成本和占用量级、机制检查的准入建议；正式评估协议的未决单独记录。已完成摸底不等于完整测量能力和正式门槛均已关闭。新增规模或场景须先解决适用的驱动/采样问题并获授权，不以节省比例或历史归因完成为摸底条件；大样本之外未测的行为与格式仍保留为风险。

**可选诊断分支：** 只有新的基线或后续候选出现无法由行为/进程指标解释的异常，且诊断结果会影响继续决策时，才提出独立的最小诊断范围。main、Backend Runtime、compute 的实际线程身份及各 isolate 堆采样不是 `Q0` 必做前置；不默认新增探针、生成大堆快照、主动 GC、提权 ETW 或重启已停止的 P1 归因。

### Q1 — 减少无效分配，不改变常驻模型

**状态：** 仅“先投影、后深克隆”单点已实现，一对代表性 T1 机制检查及参考构建冷 T2 检查已完成。用户已选择决定 C：保留为未证实收益的研究起点，不合并、不改名、不替换固定 `U0`，也不宣称 `20%` 或性能通过；本阶段不再补跑。相对 `U0` 的运行时/类型变化为 `cache-types.ts`、`item-cache.ts`、`proofreading-cache.ts`；对应测试适配为 `item-cache.test.ts`、`proofreading-cache.test.ts`、`quality-rule-statistics-cache.test.ts`、`agent/workspace/service.test.ts`。精确路径/哈希对照 Q0a 清单与 Q1 快照，不把整个脏工作区都算作 Q1。

**动作与当前取舍：**

- 已实现：批次先投影为校对实际需要的字段，再对小结果隔离；姓名数组与内部路径继续由原投影处理。源码测试已补复制前投影、预算、失败游标、嵌套隔离及完整/增量投影一致性断言，执行记录另核。
- 未实施：删除“同 isolate 中提前深克隆 + `postMessage` 再克隆”。当前保留两处隔离；若未来再提候选，须独立证明拥有权，保持外部读口隔离。
- 未实施：替代每条 `JSON.stringify` 预算估算。当前保留完整记录估算、`20,000` 条 / 估算 `16 MiB` 上限及超长单条例外，不与投影顺序同时调参。
- 未实施：数据库流式加载，留到 `Q5` 的加载责任整体处理；迭代器仍不得跨已关闭连接作用域。

**交付/门：** 嵌套隔离、背压、取消、过期游标与线程测试通过；观察分配路径、采样峰值和耗时，分配量未直接测量时不得把源码推断写成实测。先做局部机制检查，不改 SQL 查询或引入列式双表示；只有信号值得继续才按冻结上限复测。没有可复现收益的独立改动不自动保留；不要求本阶段独自达到最终 `20%` 稳态目标。

**收口清单：**

1. 只读核对七文件差异、复制目标与既有产品测试日志，按“已运行通过 / 仅有源码覆盖 / 仍有缺口”列出证据；缺日志不自动重跑。真实线程、格式、姓名和增量行为不能由驱动 `44/44` 替代。
2. 将剩余动作明确标为暂不实施或另立候选，不以完成本单点宣称 Q1 所有优化均完成。记录 §1.1 的未决，不为收口自动补大样本、候选冷 T2 或完整矩阵。
3. 提交候选决定供审阅：停止/撤出、按预先约定上限复测，或仅作为未证实收益的研究起点继续 Q2。后者不是性能通过，也不能替换固定 `U0`；Q2 若使用它，必须写明依赖及最终相对 `U0` 的累计比较。
4. 用户确认决定后才标记 Q1 收口、授权下一阶段；任何撤出只处理本任务明确差异，不丢弃无关改动或改写旧构建。

**收口决定：** C，作为未证实收益的研究起点保留。Q1 不是通过基线，不占据“上一已通过候选”角色；后续若以它为基础，累计比较仍须最终相对固定 `U0`。首次保存约 `8 秒` 仍独立未决，不归因 Q1。

### Q2 — 正文与评估拆分，紧凑摘要与稀疏详情

**状态与最小范围：** `Q2a` 设计已接受；`Q2b` 最小责任分离已实现并通过定向验证，排序瞬态已修正为只保留当前列字符串；`Q2c` 评估后暂缓，收益未决。暂留 `ItemCache`、当前评估器和查询语义，不引入 SQL、通用内存数据库、零复制或新的持久化事实入口。先分离责任，再决定是否值得紧凑化；不同时改存储、查询算法和位编码。

#### Q2a — 只读设计门

**状态：** 设计已交付并经用户接受。结论为同步窄文本端口、`source_blank`/`file_type` 常驻、`src`/`dst`/`name_src`/`name_dst` 按需读取；文本排序接受 `O(M)` 单列瞬态；精确 MiB 预算留待 Q2b 基线后冻结。

先交付字段/消费者表、源读取契约、全量/增量发布时序、预算与适用测试清单。以下问题逐项有答案后，才申请实现；不能仅以“给 reader 一个 `readItem` 回调”代替设计。

|设计门|必须明确的决定与证据|
|---|---|
|正文责任与依赖方向|reader 仅保存身份、必要索引和评估事实；通过窄源端口读取正文，在响应边界组装。端口由共享层声明、后端组合/适配，不让共享 reader 导入 `ItemCache` 或得到整个 `CacheReadPort`；逐项列出列表、搜索/排序、上下文、警告、详情所需字段及读取规模|
|修订一致性|读取绑定工程世代、条目/规则/语言/处理配置及相关文件/PDF 修订；源已前进而评估尚未发布时，沿用等待同步或报错，不把旧评估与最新正文拼接。明确同步临界区和跨 `await` 的前后守卫；旧窗口已经显示的内容不等于允许再次混读|
|增量旧计数|源提交可能先覆盖 `ItemCache`，因此扣旧计数只能依赖旧评估代保存的最小贡献，如旧状态分类、警告/术语贡献；不能临时从源读旧正文。定义同一条多警告/术语的去重、无效增量的失效与重建策略|
|完整代发布与失败|保留 `begin_evaluated_full` 的批次身份、重复/缺批/总量检查；旧完整评估与候选仅重复评估状态，不再各留正文。取消、失败、迟到和切工程不能发布半代；状态切换、旧代使用者结算与清理归属明确|
|嵌套隔离|`Readonly` 和 `ItemCache.readItem` 的顶层浅复制不足以隔离姓名数组/元数据。区分同步借读、作业持有和公开返回，定义何处投影/复制及禁止引用逃逸；修改返回值不得回流源或另一响应，不靠 worker 克隆掩盖后端别名|
|证据与术语|独立保留非空警告证据及全部有效术语应用，包含健康条目；规则文本/字典绑定该评估代，不从最新规则补旧结果。对外 `ProofreadingEvaluation`、姓名与格式路径不变；完整 `extra_field` 仍从原详情/提交/导出责任取得|
|扫描、预算与释放|列出常驻评估、旧/新代重叠、ID 索引及查询临时对象的数量级；不能借窄端口重新建常驻正文副本。固定 §4.2 上限与超长单条例外，说明大范围搜索/排序仍有哪些全量瞬态；失败释放源闭包、游标及候选引用，不为 Q3/Q4 临时再造通用索引框架|

#### Q2b — 最小责任分离候选

1. 经授权后，只拆 `ProofreadingItemRecord & ProofreadingEvaluation` 的持有责任，接通源适配器；全量和增量使用同一投影/组装规则，不改变评估算法或公开字段。必要索引和评估结构先用可读的显式类型，不急于位压缩。
2. 按设计门维护旧计数贡献、完整代发布及响应修订。查询失效继续走已有恢复路径；不因去掉正文而令每次窗口读取触发全量评估。
3. 先用测试自有源证明 reader 不再长期持有第二份完整正文，核对直接调用者与 §7 适用测试；不加入生产诊断 API，不仅凭字符串相等推断物理共享。
4. 交付责任分离的独立差异、机制证据及剩余 `O(N)` 项。只有另获应用运行授权才测稳态、瞬态和耗时；性能不足时先复核持有路径，不直接推进 SQL 或紧凑化。

**状态：** 已实现。运行时/类型改动为 `proofreading-types.ts`、`list.ts`、`proofreading-reader.ts`、`proofreading-cache.ts`、`cache-manager.ts`；测试改动为 `list.test.ts`、`proofreading-reader.test.ts`、`proofreading-cache.test.ts`。

- reader 常驻 `ProofreadingEvaluatedRecord`，只含定位、状态、`source_blank`、警告与术语证据；正文和姓名经 `ProofreadingTextSource` 按需读取。
- 列表窗口、上下文、警告分页和按行详情只组装实际返回的行；文本搜索扫描参与筛选的行；文本排序只在本次调用内保留当前排序列的 `O(M)` 字符串，不进入 reader 状态，也不保留完整 `ProofreadingItemText`。
- 增量旧计数只扣常驻评估事实，不读取已被基础缓存覆盖的旧正文。完整代仍先构建候选，校验总量后切换；缺源抛 `runtime.internal_invariant`，源修订前进抛 `request.validation_failed`。
- 生产适配器按 `projectPath` 与 `items` 修订校验源；姓名数组归一化，公开响应再 `structuredClone`，消费者修改不回流源或另一响应。
- 定向验证：`npm run typecheck` 通过；排序瞬态修正及新增用例后，校对、缓存与 worker 入口共 `6` 文件 `75` 项定向测试通过；`npm run lint`、`npm run check` 与本任务文件格式化检查通过。
- 仍常驻或瞬态：每条评估事实、自然顺序 `row_id` 数组、当前视图有序 `row_id` 数组、文本排序的 `O(M)` 单列字符串，以及首次加载/完整同步的既有全量输入。相应实际分配量、热查询身份复核成本、两代重叠和搜索/排序耗时尚未测量。
- 未执行：构建、应用启动、性能采集、真实模型或远端操作。定向测试通过只证明所列行为，不构成 MiB 收益或正式验收。

#### Q2c — 按证据决定紧凑化

**状态：评估后暂缓，未实现。** 现有证据只能确认警告/术语证据稀疏、评估摘要不含正文，不能证明逐条评估记录的实际占用很小；Q0d 的 `7,302` 个术语应用来自 `items/warnings.jsonl` 警告导出，只覆盖有警告条目，不代表全部术语应用。按计划 `Q3` 验证磁盘评估机制、`Q4` 迁移查询后撤除常驻 `O(N)` 评估 Map、`Q4b` 已在测试自有 SQLite 将视图成员落盘、`Q5` 撤除全量正文，因此暂不投入会被替换的稠密槽、位编码或规则字典重构。若 `Q3`/`Q4` 设计不能按计划替换评估状态，或 `Q2b` 后测量显示评估状态是主要峰值，再重新提出 Q2c。未做 MiB 收益或性能结论。

- 只有评估状态本身是值得处理的剩余占用，才提出紧凑摘要、稀疏警告详情和代内规则字典候选，单独冻结预算与行为测试；没有必要时明确跳过，不把所有理论优化都做一遍。
- 非空证据稀疏存放不等于丢弃无警告条目的术语应用。规则身份、字段、片段、顺序与公开结构须可无损还原；不重新维护另一套质量逻辑。
- 若采用稠密槽或紧凑数组，独立验证条目增删、稀疏/大主键、容量扩展及回收。数据库 `item_id` 和 PDF `row_id` 保持原身份；不能按最大主键分配数组，不能未经边界校验就压成 `Uint32Array`。
- 预计很快会被 Q3/Q4 磁盘索引替换的结构，只做必要最小改动；若投入不合算，记录跳过理由，不设永久双表示兼容层。

**交付/门：** 完整查询、证据、计数、混合 PDF、姓名、增量与旧视图行为等价；重点覆盖源先更新/评估未更新时不得混读、连续状态变化扣旧计数、规则重建失败保留旧完整代但不返回错误修订、嵌套返回值不回流，以及缺批/重复批/取消/切工程清理。证明正文责任已分离，逐项报告仍常驻及瞬态的 `O(N)` 数据；正式稳态收益按 §6 另测，不由结构改变自动通过。进入 Q3 仍须审阅单独的存储设计与授权。

### Q3 — 会话 SQLite 查询缓存与分批评估落盘

**状态：** `Q3` 只读设计门已交付并收口（2026-11-12）：`D3` 阶段边界已裁决 `A`（Q3 验证磁盘机制、Q4 兑现内存收益），`D1`/`D2`/`D4`/`D5`/`D6` 与预算已冻结。其后用户单独授权并执行 `Q3` 小样本机制实现（见下方「Q3 小样本实现」）：新增独立机制模块与测试自有 SQLite 文件的小样本验证，已按审查计划修复行为门缺口并通过 `23` 项小样本测试与 `7` 文件 `98` 项定向回归。`D6` 已于 2026-11-13 用 Q0d `917,793` 行导出完成两代真实磁盘校准，回填 `448 MiB` 绝对上限并补超限关闭/删库/`file.io_failed` 回归，**`Q3` 机制阶段收口**。**不接生产 reader、不构建/不启动应用/不跑性能/真实模型/远端/安装替换**。设计门本身未创建 SQLite 文件、未改产品代码、未运行应用或性能采集。下方「动作」保留为原执行范围约束，不因设计交付或冻结追认为已执行。

#### Q3 设计门（只读设计）

**代码事实基线**（只读盘点，均取自当前工作区）：

- 驱动：`node:sqlite` 的 `DatabaseSync`（同步 API）；`package.json` 无第三方 SQLite 绑定。`ProjectDatabase`（`src/backend/database/database-operations.ts`）用 `@earendil-works/pi-durable` 的 `NodeSqliteDatabase` 仅作事务/序列化适配。
- 连接：`.lg` 按 `path.resolve(project_path)` 串行排队（`schedule` / `queues`），**每批打开→关闭**（`use_connection` → `execute_connection` → `close_connection_record`），空闲不持连接；`connection_records` 只回收关闭失败的连接，**无连接池、无长期读事务**。
- PRAGMA：`query_only=ON`（query 模式）、`journal_mode=WAL` + `synchronous=NORMAL`（`enable_project_writes`）、`auto_vacuum=FULL` + `VACUUM`（`apply_project_storage_mode`）；`busy_timeout` 由 `new DatabaseSync(..., { timeout: 5000 })` 传入；**无 `page_size`、无产品级 `wal_autocheckpoint`**。
- 事务：SDK `NodeSqliteDatabase.transaction` 发 `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK`；`run_in_transaction`（`src/backend/migration/database-migrations.ts`）同样用 `BEGIN IMMEDIATE`。
- 取消：`ProjectDatabase` 公开方法不接受 `AbortSignal`；取消只在批次边界 `signal.throwIfAborted()`（如 `src/backend/project/project-translation-transfer-service.ts`）与句柄 `active`/`closed` 失效（抛 `runtime.cancelled`）处生效。**没有任何机制中断正在执行的同步 SQL**。
- 会话身份：`CacheManager.epoch`（`src/backend/cache/cache-manager.ts`）、`ProjectSessionState.session_revision`、`ProofreadingCacheKey = { projectPath, sessionEpoch, revisions{items,quality,proofreading}, processingConfig }`（`src/backend/cache/proofreading-cache.ts`）。`snapshot().epoch` 与 `session_key = JSON.stringify([projectPath, sessionEpoch])` 是现成的会话隔离凭据。
- 临时/会话原语：`NativeFs.make_temp_dir` / `make_dir_exclusive` / `create_file_exclusive`（`src/native/native-fs.ts`）、`random_id`（`src/shared/utils/identifier.ts`）、`AgentWorkspaceDirectories`（随机 8 位 ID + 原子占用 + `prune` 上限 20，`src/backend/agent/workspace/directories.ts`）、`AppPathService.get_user_data_path` / `get_agent_workspace_root_dir`（`src/backend/app/app-path-service.ts`）、`.${randomUUID()}.tmp` 快照模式（`project-translation-transfer-service.ts`）。**无「按工程路径 + epoch 生成会话 SQLite 文件」的现成实现**。
- 错误：`APP_ERROR_DEFINITIONS`（`src/shared/error/app-error.ts`）中**无磁盘满/缓存损坏专用码**；可复用 `file.io_failed`、`file.invalid_structure`、`database.busy`、`runtime.internal_invariant`、`data.committed_sync_failed`、`runtime.cancelled`、`request.validation_failed`。`database_error` / `database_cleanup_error`（`src/backend/database/database-error.ts`）是存储边界统一包装。
- 测试模板：`database-operations.test.ts` 用 `os.tmpdir()` + `mkdtempSync` → `ProjectDatabase.close()` → `fs.rmSync(..., { recursive: true, force: true })`；`:memory:` 用 `using db = new DatabaseSync(...)` 自动释放。
- 现状：磁盘会话查询缓存在当前代码库中**完全不存在**；`src/backend/cache/` 全为内存缓存。

**方案选择**（`D1`/`D2`/`D4`/`D5` 已冻结、`D3` 已裁决 A；2026-11-12。下表「推荐」列即为冻结值）：

| 决策 | 推荐（已冻结值） | 依据 | 状态 |
|---|---|---|---|
| 存放形态 | 每工程会话专用磁盘 SQLite 文件，**不是 `:memory:`**，不与 `.lg` 同目录 | §4.1 要求磁盘文件、缓存可删重建，用于 Q3 验证磁盘发布/回收机制（非为 Q3 消除生产内存对象）；正文仍以 `.lg` 为权威；同目录会污染工程目录并混淆 `-wal`/`-shm` 副文件 | **D1 已冻结** |
| 存放根与生命周期 | 新增 `AppPathService` 会话缓存根（如 `<data_root>/query-cache/`），每实例 `make_dir_exclusive` 随机子目录，内含 `cache.sqlite`；首版**不跨启动复用**，`clearProject`/切换/关闭时 checkpoint→close→删目录，崩溃残留由下次启动按根扫描回收（只删命名前缀匹配且不属于活跃会话的目录） | 比 `os.tmpdir()` 便于配额、跨实例隔离与「只删本缓存拥有文件」的清理边界；`AgentWorkspaceDirectories` 已有原子占用 + `prune` 范式；§4.1、§4.3 | **D1 已冻结** |
| 连接策略 | 会话内**单一长连接**（专用文件、单后端线程同步读写），不复用 `.lg` 的每批打开/关闭 | 缓存文件为本会话独占、无跨实例写竞争；避免每批重开与关闭时 WAL checkpoint 抖动；单线程同步 API 无需并发读连接 | **D2 已冻结** |
| 读写排队 | 沿用单一同步写入口（后端拥有者），查询读与候选写在同一连接上串行；不为读开第二个连接，也不与 `.lg` 共队列 | `DatabaseSync` 同步、单线程；`ProjectDatabase.schedule` 仅作写入侧参照 | **D2 已冻结** |
| schema 版本 | `PRAGMA user_version` 整数（当前代码未用），**版本不符即删库重建，不做迁移兼容** | 查询缓存可删除重建、不是事实源；避免引入第二套迁移框架（现有 `database-migrations.ts` 为 `.lg` 专用） | **D4 已冻结** |
| 错误码 | 复用现有码 + `diagnostic_context` 区分，**不新增磁盘满/损坏专用码** | 避免扩大公开错误契约；`database_error` 已保留 `sqlite_code` 与原始上下文 | **D5 已冻结** |
| 生产接线 | Q3 只做测试自有 SQLite 文件的机制验证、不接生产 reader；Q2b 内存评估仍是唯一生产评估状态，Q4 才迁移 reader | Q3 动作 1「在测试自有 SQLite 文件中验证…这是候选 schema，不在本轮直接创建」、动作 4 全为「验证」；§4.1/§4.2 已按 D3 裁决修正为「Q3 验证磁盘机制、Q4 兑现内存收益」 | **D3 已裁决 A**（2026-11-12） |

**范围与收益时点（D3 已裁决 A）**：原计划 §4.2 把「评估落盘」归 Q3、「查询有界化」归 Q4，本章交付/门又禁止「迁移 reader 后长期并存完整内存评估和磁盘评估镜像」。但当前 reader 的全部查询（`read_list_view`、`build_filter_panel`、`read_warning_page`、`read_context_items` 等）都读内存 `item_by_id` Map（Q2b 的 `ProofreadingEvaluatedRecord`）。若 Q3 在生产侧移除该 Map，所有查询立即需要改为读磁盘——那正是 Q4 的职责；若 Q3 同时保留 Map 供查询、又落盘一份，就形成被禁止的双镜像，且不降低内存。用户已裁决 **A**：Q3 交付可验证的磁盘机制、生产内存收益由 Q4 查询迁移后兑现；§4.1/§4.2/动作 4 措辞已同步修正。**结论：Q3 单独不降低生产内存占用**，不在本阶段隐含假设收益。

**候选 schema**（仅设计，本轮不创建；正文不入库）：

| 表 | 关键列 | 用途 |
|---|---|---|
| `cache_meta` | `schema_version`, `session_key`, `identity_json`, `active_generation`, `state` | 单一权威行，身份与活动代指针 |
| `generation` | `generation_id`, `identity_json`, `state`（`building`/`active`/`retired`/`unavailable`）, `item_count`, `batch_count` | 代与发布状态；最多 1 active + 1 building |
| `item_projection` | `generation_id`, `item_id`, `file_path`, `internal_file_path`, `row_number`, `status`, `file_type`, `source_blank`, `natural_ordinal` | 文件/状态/顺序投影，避免每次解析行 JSON（Q3 动作 2）；不含 `src`/`dst`/姓名/`extra_field` |
| `evaluation` | `generation_id`, `item_id`, `outcome_codes`, `warning_codes`, `has_glossary_miss` | 支撑筛选与计数的紧凑摘要，一条一行；后续 Q4 若查询计划需要再评估补充标记列 |
| `warning_detail` | `generation_id`, `item_id`, `ordinal`, `payload_json` | **稀疏**：仅非空警告证据；`payload_json` 无损还原 `ProofreadingWarning` 结构与顺序 |
| `glossary_application` | `generation_id`, `item_id`, `ordinal`, `payload_json` | **稀疏**：仅非空术语应用；`payload_json` 无损还原 `GlossaryApplication`（含 `entry_id`/`src`/`dst`/`case_sensitive`/`fields` 的 `applied` 标记） |
| `view_member` | `view_id`, `ordinal`, `row_id`, `generation_id` | 视图成员与 `view_id + ordinal` / `view_id + row_id` 双向定位，供 Q4b 使用；Q3 只建表与代回收清理，Q4b 已在测试自有 SQLite 的 schema v2 实现成员写入与窗口查询 |

索引原则（Q3 动作 2「以实际查询计划和成本为依据，不盲目建索引」）：`item_projection` / `evaluation` 主键 `(generation_id, item_id)`；`view_member` 主键 `(view_id, ordinal)` + `(view_id, row_id)` 唯一；`status`/`file_path`/`outcome` 等筛选列**先不建二级索引**，待 Q4 用 `EXPLAIN QUERY PLAN` 与实际扫描行数决定。

**发布协议**（对齐 §4.3 与现有 `begin_evaluated_full` / `commit`）：

1. 建库写 `cache_meta.state = building`、创建 `generation_id = Gc`（`state = building`），`active_generation` 仍指向上一代 `Ga`（首代为空）。
2. 复用 `ItemCache.readBatches(PROOFREADING_BATCH_BUDGET, ...)`（`20,000` 条 / 估算 `16 MiB`、单批在途）逐批读源；worker 用**同一** `createProofreadingEvaluator` 返回 `ProofreadingEvaluatedSlice`。
3. 后端拥有者在每批 `accept` 内，于**一个短事务**把该批 `item_projection` / `evaluation` / `warning_detail` / `glossary_application` 写入 `Gc`；不攒完整 `evaluations` 数组（Q3 动作 3 背压）。每批前后复核身份（`assert_sync_current` 等价物）与批序。
4. 全部批完成后校验总量 == `total_item_count`、批序连续无缺/重、身份一致；短事务把 `cache_meta.active_generation = Gc`、`Gc.state = active`、`Ga.state = retired`。
5. **旧代回收等待使用者结算**：已返回的 `view_id` 对应读游标结算后才删 `Ga` 的行，不能切换即删（§4.3）。
6. 失败/取消/迟到/切工程：只清 `Gc`（`DELETE ... WHERE generation_id = Gc`），`Ga` 保持 active，不发布半代。

**增量协议**（对齐 `applyChange` / `upsert_runtime_item_in_state`）：单条 `delta` 在 `active` 代内以事务**重写该 `item_id` 的评估行 + 先删后插其稀疏详情**，旧计数贡献只从同一代 `evaluation` / `glossary_application` 读取，不回读 `.lg` 旧正文（延续 Q2b 语义）。`quality` / `project` 变化或修订倒退（`should_clear_delta_identity`）触发整代重建，不做部分失效。

**取消、关闭与 WAL**（Q3 动作 5、§4.2）：

- 取消点只在**批次边界**（每批写入前、发布事务前）与 `accept` 之后检查 `signal` / 身份；**同步 SQL 执行中不检查**，不假设 `AbortSignal` 能中断它。最长不可中断单元 = 单批写入（受 `20,000` 条上限约束）+ 发布事务。
- 单批写入用 `BEGIN IMMEDIATE`…`COMMIT`，`busy_timeout` 沿用 `5000` ms；锁等待超时映射 `database.busy`，只清候选代。
- 会话长连接须显式设 `PRAGMA wal_autocheckpoint` 并设 WAL 大小观察上限，**不用长期读事务固定 WAL**；批次/发布等边界按需观察 WAL 大小，超限时执行 `wal_checkpoint(TRUNCATE)` 并复读，关闭时同样 `wal_checkpoint(TRUNCATE)` 再 close + 删文件/空目录。

**错误与恢复**（§4.3）：磁盘满/IO → `file.io_failed`（`database_error` 包装保留 `sqlite_code`）；损坏/schema 不符 → `file.invalid_structure` 或 `runtime.internal_invariant` → 删库重建；锁超时 → `database.busy`。缓存故障标记 `state = unavailable`（参照 `CacheManager.freshness = recoverable_error` 的「已提交但派生态不可用」模型）：不返回「最新」成功响应、不删 `.lg`、不回退全量 JS 正文镜像，原始错误记入 `diagnostic_context` 不吞。崩溃残留只回收本缓存拥有的 `cache.sqlite` + `-wal` + `-shm`，不动 `userdata/workspace`、工程文件、日志与其他实例。

**预算（`D6` 已冻结，2026-11-12）**：以下为 Q3 实现与适用对照的固定基准，调整任意数值都生成新候选身份并重做适用对照，不借基线采集调参（§4.2）。磁盘空间一项先冻结**校准方法与超限降级规则**，再按该方法实测回填绝对 MiB；回填不改变 Q3/Q4 阶段边界。

| 对象 | 冻结上限 | 说明 |
|---|---|---|
| SQL 连接数 | 每会话缓存文件 **1** 写连接、**0** 额外读连接 | 单线程同步 API；不与 `.lg` 排队共用 |
| 页缓存 | `PRAGMA page_size = 4096`；`PRAGMA cache_size = -16384`（16 MiB 页缓存上限） | 与 `.lg` 默认页大小一致 |
| WAL | `wal_autocheckpoint = 1000` 页；WAL 大小观察上限 `64 MiB` | 超限时主动 checkpoint；不用长期读事务固定 WAL |
| 结果队列 | 单批在途 `20,000` 条 / 估算 `16 MiB`（复用 `PROOFREADING_BATCH_BUDGET`） | 不攒完整 `evaluations` 数组；worker 背压已存在 |
| 候选代 | **最多 2 代**（1 active + 1 building），旧代结算后回收 | §4.2「一个活动视图及一个待发布候选」 |
| 磁盘空间 | 每会话缓存文件 **`448 MiB`（`469,762,048` 字节）**，覆盖 `1 active + 1 building/retired` 两代状态 | 2026-11-13 用 Q0d `917,793` 行导出实测两代主库文件高水位 `355,450,880` 字节（含回收后 freelist），加 `64 MiB` WAL 与实测 SHM 高水位 `360,448` 字节后约 `403.3 MiB`，向上取整到 64 MiB 边界。超限时关闭连接、删除自有 `cache.sqlite`/`-wal`/`-shm` 并报 `file.io_failed`，由调用方重建；不截断正文。`view_member`/Q4 查询索引不在本次 schema 内，Q4b/Q4 增加结构时重新校准；Q4d 生产接线采用 schema v2 上限 `768 MiB`，本行 `448 MiB` 保留为 Q3 机制阶段历史基准 |

**验证矩阵**（测试自有 SQLite 文件，对齐 §7.1 / Q3 动作 4）：夹具用 `os.tmpdir()` + `mkdtempSync` → `close()` → `rmSync`，`:memory:` 用 `using`（不依赖内置技能具体名称/数量/内容）。场景覆盖：建库与 `user_version`、身份不符重建、缺批/重复批/乱序批/总量不符、两代发布与切换原子性、旧代延迟回收、单条增量重写与旧计数扣减、`quality`/修订倒退整代重建、批次边界取消、磁盘满注入、文件损坏、会话切换、崩溃残留回收、同时排队任务不与写事务死锁。独立预期用显式断言或冻结的旧构建结果核对证据、计数、顺序与公开字段，不比较两个共用实现的输出。交付证据含可删/可重建/可恢复/有界结果管线与 `EXPLAIN QUERY PLAN` 扫描行数（为 Q4 索引决策备料）。

**明确排除**：不改 `.lg` schema、不引入第二套迁移框架、不跨启动复用、不把正文写进缓存、不迁移 reader 查询（Q4）、不删 `ItemCache`（Q5）、不长期并存完整内存评估与磁盘评估镜像（本章交付/门，Q4 迁移后核查）、不新增磁盘满/损坏专用错误码（D5 已冻结，维持复用现有码）、不做性能/正式 A/B、不构建/不启动应用/不跑真实模型或远端。**Q3 单独不产生生产内存下降、不宣称稳态或峰值 MiB 收益**；收益按 §6 另测、由 Q4 兑现。

**决策状态**：`D3` **已裁决 A**（阶段边界与收益时点：Q3 验证磁盘机制、Q4 兑现内存收益）；`D1` 存放根与生命周期、`D2` 连接/WAL 策略、`D4` schema 版本不符即重建、`D5` 错误码复用、`D6` 上表预算数值（连接数、页缓存、WAL、结果队列、候选代、磁盘空间校准方法与降级规则）**已冻结**（2026-11-12，用户确认）。磁盘空间绝对上限已于 2026-11-13 按冻结方法实测回填 `448 MiB`。冻结值是 Q3 实现与适用对照的固定基准；调整任意值生成新候选身份并重做适用对照。**冻结不等于实现授权**；已获授权的小样本实现与 `D6` 校准已完成，`Q3` 机制阶段收口。

**交付/门**：本设计 + `D3` 裁决 + `D1`/`D2`/`D4`/`D5`/`D6` 冻结结论。Q3 小样本若无法证明取消/一致性/清理协议，停在本阶段、不进入产品实现；进入 Q3 实现仍须单独授权。磁盘空间绝对上限已按冻结方法用 Q0d 两代投影实测回填，校准读数与证据见「Q3 小样本实现」；未接生产 reader，生产接线与 Q4 查询迁移仍须另行授权。

**动作：**

1. 在测试自有 SQLite 文件中验证第 4 节的存放、身份和发布协议。设计必要的文件/行索引、评估摘要、警告详情、术语关系和视图成员表；这是候选 schema，不在本轮直接创建。
2. 先投影文件、状态、顺序等常用字段，避免每次查询解析所有行 JSON；索引设计以实际查询计划和成本为依据，不给每个字段盲目建索引。
3. worker 继续使用唯一评估器，分批返回事实；数据库写入由后端拥有者完成。结果写入有背压，不能为了批量插入先攒完整 `evaluations` 数组。
4. 验证单条更新、规则重建、磁盘满、缺批、崩溃中断、缓存损坏、会话切换及同时排队的统计任务。旧完整代与候选代在**测试自有 SQLite 文件**中以磁盘两代验证发布与回收协议，不产生两代完整 JS 对象；生产 reader 仍由 Q2b 内存评估服务，Q4 迁移查询后才撤除该常驻状态（D3 裁决 A）。
5. 明确连接和线程策略：现有“每批打开/关闭”的代价、读写排队、长扫描、锁等待、取消、关闭及 WAL 增长。不能用长期读事务无上限固定 WAL，也不能假设同步 SQL 能被 `AbortSignal` 立即中断。

**交付/门：** 在小样本证明可删、可重建、可恢复和有界结果管线。生产只采用通过审阅的一种缓存方案；没有可行取消/一致性/清理协议时停在本阶段。迁移 reader 后不得长期并存完整内存评估和磁盘评估镜像。

#### Q3 小样本实现（机制模块 + 测试自有 SQLite，已授权并执行）

**范围与落点：** 用户单独授权的 `Q3` 小样本实现仅做**机制模块 + 测试自有 SQLite 文件的小样本验证**。新增文件：

- `src/backend/database/proofreading-query-cache.ts`：自包含的 `ProofreadingQueryCache` 机制模块，构造接收 `directory`、`identity`、`native_fs`、可选 `budget` 与 `signal`。
- `src/backend/database/proofreading-query-cache.test.ts`：`23` 项小样本测试，夹具用 `os.tmpdir()` + `mkdtempSync` 创建测试自有目录，收尾 `close()` + `rmSync`；WAL 超限场景使用只替换 `stat` 读数的测试注入口，checkpoint 仍由真实 SQLite 执行；绝对磁盘上限回归只替换主库 `stat` 读数，避免测试真写 `448 MiB`。

落点原因：`npm run check` 的 `NativeFs 落点边界`/分层规则（`buildtools/check/backend-rules.mjs`）禁止 `src/backend/cache/` 直接 `import "node:sqlite"`，且禁止后端生产代码裸 `node:fs`；SQLite 连接生命周期只允许在 `database/`/`migration/` 边界。故机制模块落在 `src/backend/database/`，磁盘 IO 全部经注入的 `NativeFs`，`node:path` 合法。此为冻结功能范围内的落点调整，不改变 D1/D3 决议：模块**未**接线 `AppPathService.get_user_data_path` 或生产 `ProofreadingCache`，D1 存放根接线是未来生产工作。

**实现要点（对齐冻结设计）：** `PRAGMA user_version` 版本不符、`cache_meta` 缺失或**会话身份**不符即删库重建、不做迁移兼容（D4）；确定性重建，磁盘满/IO/损坏/锁等其余异常一律包装上抛、不静默重写文件（D5，错误映射见下）。文件生命周期绑定 `session_key`，每个评估代单独保存 `identity_json`；同一会话可用新评估身份构建候选代，发布事务完成后才切换活动代与活动身份，打开既有文件时不再把评估身份等同于文件生命周期。单一长连接 `busy_timeout=5000`、`page_size=4096`、`cache_size=-16384`、`wal_autocheckpoint=1000`、`journal_size_limit=64 MiB`（D2/D6）。

分代发布（`building`/`active`/`retired`）统计所有未回收代，最多 2 代且最多 1 个候选；`discard_generation` 只允许删除 `building` 代；回收旧代时在事务内一并删除 `item_projection`/`evaluation`/`warning_detail`/`glossary_application`/`view_member`。批序校验、单批 `20,000` 条/`16 MiB` 预算、批边界取消（`signal.throwIfAborted()`）、单条增量先删后插、稀疏警告/术语详情无损还原。事务入口统一覆盖 `BEGIN`/执行/`COMMIT`，按 `isTransaction` 决定是否回滚，避免磁盘满自动回滚后的二次 `ROLLBACK` 覆盖主因；锁错误在 `BEGIN` 阶段也映射 `database.busy`。

WAL 在批次写入、发布、单条增量、候选丢弃和旧代回收后观察真实文件大小；超过 `64 MiB` 主动 `wal_checkpoint(TRUNCATE)` 并复读，checkpoint 忙或仍超限时有界失败，并在诊断中标记 `committed: true`。绝对磁盘上限另在相同边界检查主库 + WAL + SHM 总和；超限先 checkpoint 复读，仍超限则关闭连接、删除自有 `cache.sqlite`/`-wal`/`-shm` 并抛 `file.io_failed`（`reason = proofreading_query_cache_disk_limit_exceeded`，`committed: true`），由调用方重建。关闭先 checkpoint 再 close；checkpoint 失败不阻止关闭，close 未确认时保留可重试状态。`close_and_remove` 不再接收路径参数，只删除实例拥有的文件，最后只尝试删除空目录，不递归删除同目录材料或相邻目录。错误按 SQLite 主码映射 `file.io_failed`/`file.invalid_structure`/`database.busy`，其余经 `database_error` 保留 `sqlite_code` 与原始 `cause`。只读 `read_status`/`read_item` 供机制验证，不含视图成员写入与窗口查询（Q4b）。

**验证结果（精确）：**

- `npx vitest run --config buildtools/vitest/vitest.config.ts src/backend/database/proofreading-query-cache.test.ts --project node`：`23` 项全部通过（`23 passed`）。覆盖建库与 `user_version`/PRAGMA、版本不符重建、会话身份不符重建、同一会话跨修订候选发布、候选身份校验、发布失败/发布前取消/迟到批次、批次边界取消、事务执行失败整批回滚、真实磁盘满、真实锁竞争、候选唯一与含 `retired` 的两代预算、活动/旧代误删拒绝、稀疏证据无损还原、单条增量与身份切换、清理边界、checkpoint/关闭失败重试、WAL 超限成功 checkpoint/仍超限/被读事务阻塞、绝对磁盘上限超限关闭/删库/`file.io_failed`、损坏文件上抛。
- 定向回归 `7` 文件 `98` 项通过：新测试 + `proofreading-reader.test.ts`、`proofreading-cache.test.ts`、`list.test.ts`、`cache-manager.test.ts`、`compute-worker-integration.test.ts`、`compute-worker-task.test.ts`。
- `npm run typecheck`、`npm run lint`、`npm run check` 通过；两个任务文件经 `node buildtools/format-related-files.mjs` 格式化，并以 `--check` 复检干净。

#### Q3 D6 绝对磁盘上限校准（2026-11-13，已授权并执行）

**输入与边界：** 只读使用 Q0d 冷 T2 导出的 `items/entries.jsonl`（`917,793` 行，SHA-256 `299F4F53F3F2B2EA2E51A95ADCE9A897170EDAB119C38F8D316453244D00874C`）与 `items/warnings.jsonl`（`7,921` 行、`8,104` 条警告、`7,302` 条术语应用，SHA-256 `E8B2392EE6313FA34B6B03CFF85104ABFBB233F2C75B95586C1EE25BF5A5F467`）；未打开或写入 `.lg`，未启动应用、未接生产 reader。

**方法：** 一次性 Vitest 校准测试（运行后从仓库移除，归档于证据根）导入现有 `ProofreadingQueryCache` 与 `NativeFs`，在测试自有目录写两代完整投影，每代 `46` 批（`45 × 20,000 + 17,793`）。每批后记录 `cache.sqlite`/`-wal`/`-shm` 大小、`page_count`、`freelist_count`；发布两代后核对行数与 `read_item` 抽查，执行 `PRAGMA integrity_check`，再 `retire_generations`、`close`、`close_and_remove`。

**实测读数：**

| 边界 | 主库字节 | WAL 字节 | SHM 字节 | 合计字节 |
|---|---:|---:|---:|---:|
| 第 1 代发布 | 174,268,416 | 8,211,192 | 32,768 | 182,512,376 |
| 第 2 代发布（两代） | 352,010,240 | 8,211,192 | 32,768 | 360,254,200 |
| 回收旧代后（主库高水位） | 355,450,880 | 0 | 360,448 | 355,811,328 |
| 关闭后 | 355,450,880 | 0 | 0 | 355,450,880 |
| `close_and_remove` 后 | 0 | 0 | 0 | 0 |

- 两代高水位 `360,254,200` 字节（约 `343.6 MiB`），主库文件高水位 `355,450,880` 字节（约 `339.0 MiB`，含回收后 `43,364` 个 freelist 页）。
- 两代行数均为 `item_projection = 917,793`、`evaluation = 917,793`、`warning_detail = 8,104`、`glossary_application = 7,302`；`PRAGMA integrity_check = ok`；抽查 `item_id 643`（警告 + 术语）、`6`（仅警告）、`1`（健康）通过。
- 单代写入约 `17.0 s`、两代约 `33.3 s`、完整校准约 `45.2 s`；只用于说明校准操作成本，不是性能结论。
- `close_and_remove` 后目录与三个自有文件均无残留。

**上限回填：** 冻结公式预留 `32 KiB` SHM；实测 SHM 高水位 `360,448` 字节，按实测值计入：`355,450,880 + 64 MiB WAL + 360,448 = 422,920,192` 字节（约 `403.3 MiB`），`ceil_to_64MiB` 后为 `448 MiB`（`469,762,048` 字节）；取整结果与按 `32 KiB` 计算一致。`auto_vacuum` 未启用，回收旧代不缩小文件，因此按两代文件高水位而非回收后的逻辑大小计算。`view_member` 和 Q4 查询索引不在本次 schema 内；Q4b/Q4 增加结构时重新校准。证据根：`C:\Users\bennyli\AppData\Local\Temp\opencode\lg-memory-query-q3-d6-calibration-20261113-01`（`summary.json`、`readings.jsonl`、`calibration.test.ts.txt`）。

**边界与未决：** 模块未被任何生产代码引用（仅本类测试 import）；`ItemCache`、现有缓存链路、生产 `ProofreadingCache`/reader 均未改动；Q3 单独不降低生产内存（D3=A）。审查发现的清理、事务、身份、代预算、WAL 与关闭重试缺口已修复并由上述测试覆盖；`Q3` 机制阶段已收口。绝对磁盘上限已按冻结方法实测回填 `448 MiB`，并在每批/发布/增量/回收边界执行关闭、删库、`file.io_failed` 降级；尚未接入生产缓存服务的 `state = unavailable` 映射，那是 Q4 接线工作。生产接线、迁移 reader、撤除常驻评估 Map 属 Q4 之后、须另行授权；`view_member`/Q4 查询索引增加时重新校准磁盘上限。未做性能/正式 A/B、未构建/启动应用、未跑真实模型/远端/安装替换、未停止用户实例、未暂存/提交/推送。

### Q4 — reader 查询迁移，保持视图与文本语义

**状态：** 2026-11-13 只读设计门与契约补充已交付；其后用户单独授权并完成 `Q4a` 小样本机制实现（测试自有 SQLite、共享语义核心、schema v2 查询适配器），schema v2 文本结构磁盘校准暴露出提交期整代重写，据此裁决 `Q4-D2a`—`Q4-D2c`；2026-11-14 用户再次单独授权并完成整数键重构与重新校准，随后批准并完成审查缺陷修复与复测，见下方「Q4a 小样本实现」「Q4a schema v2 文本结构磁盘校准」「Q4a 结构裁决与整数键落地」「Q4a 整数键实现与重新校准」与「Q4a 审查缺陷修复」。同日用户另行授权并完成 `Q4b` 测试自有 SQLite 的视图成员、窗口/行范围/行索引/锚点、增量与失效回收及两代磁盘校准，见「Q4b 视图成员实现与磁盘校准」。随后用户又单独授权并完成 `Q4c` 文字搜索与正文排序的候选缩小、有界扫描、TEMP 运行表、多轮归并及取消/内容版本/正文缺源守卫，见「Q4c 文本搜索与正文排序实现」；随后继续单独授权并完成 `Q4c` 的 TEMP 文件峰值与 Q0d `917,793` 行大样本校准，见「Q4c 大样本 TEMP 校准」。最后又单独授权并完成两代行 + 两完整视图 + 全量 `src` 排序 TEMP 的组合校准，闭合事后复合缺口并修正 FIFO 归并的工作区下限，见「Q4c 两代 + 两视图 + 全量正文排序组合校准」。`Q3` 机制模块仍未接线生产 `ProofreadingCache`，`ItemCache` 仍持有完整正文；schema v2 上限已于 2026-11-14 冻结为 `768 MiB`；`Q4d` 生产接线已实现，定向验证与资源回收通过，见「Q4d 生产接线实现」。

#### Q4 只读设计门

**代码事实基线：**

- 生产查询路径为 `ProofreadingQueryService` → `ProofreadingCache` → `createProofreadingReader`。reader 常驻 `item_by_id`（`Map<string, ProofreadingEvaluatedRecord>`）、`natural_row_ids`、`page_by_id`、计数 Map、默认筛选和单个 `list_view_cache`；完整正文仍由 `ItemCache` 提供。
- `read_list_view` 每次扫描全部自然顺序行，执行筛选、搜索、排序后生成完整 `ordered_row_ids` 和 `row_index_by_id`；`read_warning_page`、`build_filter_panel` 也扫描全量行；`read_context_items` 用 `indexOf` 定位后再扫描同文件邻项。
- Q3 schema v1 已有 `item_projection`、`evaluation`、`warning_detail`、`glossary_application` 和空置的 `view_member`，但只有 `read_status`/`read_item` 两个读口；`natural_ordinal` 当前是写入顺序，不是 reader 的自然顺序；`outcome_codes`、`warning_codes` 和术语证据仍以 JSON 存放，尚无文件顺序、页面投影、视图元数据或 Q4 查询索引。
- Q3 的 `448 MiB` 是按 v1 两代投影校准的基准。Q4 增加 schema、索引、页面或视图成员后必须重新校准，不能直接沿用为最终上限。

**查询面盘点：**

|入口|当前实现|Q4 迁移责任|
|---|---|---|
|`sync` / 全量构建|worker 分批评估 → `begin_evaluated_full.append` 写入 `item_by_id`；提交后保留整代评估 Map|`Q4a` 在测试自有 SQLite 验证批次写入候选代；`Q4d` 生产接线已改为候选代分批写入，生产会话不保留完整评估 Map|
|`list`|全量自然顺序扫描；筛选、搜索、排序后物化完整 ID 数组和索引 Map|Q4a 下推筛选/自然顺序/计数；Q4b 已在测试自有 SQLite 写入成员；Q4c 已在测试自有 SQLite 实现文字搜索与 `src`/`dst` 正文排序并完成 Q0d 全量校准，生产接线留 Q4d|
|`window` / `row_ids_range` / `row_index`|从内存 ID 数组切片和 Map 查索引|Q4b 已在测试自有 SQLite 按 `view_id + ordinal` 读窗口、按 `view_id + row_id` 反查；禁止滚动时重跑全量筛选或增大 `OFFSET`|
|`items_by_row_ids`|`item_by_id` 直接查|Q4a 批量读投影/评估 + 按身份读正文；页面行保持返回空|
|`warnings`|全量扫描后组合筛选、搜索、自然序切片|Q4a 下推警告/状态/文件筛选与计数；Q4d 处理分页、导出和大结果边界|
|`warning_summary`|常驻计数 Map|Q4a 用 SQL 聚合 `PROCESSED` 条目的警告类型|
|`filter_panel`|全量扫描结果、文件和术语证据|Q4a 用规范化结果/警告/术语表聚合；分别保持结果计数、术语计数与可选项的实际条件，不能套用通用分面规则|
|`context`|自然顺序数组 + `indexOf` + 同文件邻项扫描|Q4d 用自然序范围和同文件条件读取，跳过空正文并保持同文件边界|
|`raw_item`|`ItemCache` 直接读取完整条目|Q5 才迁移；Q4 不改其事实来源|
|PDF 页面|`page_by_id` 常驻页面记录；列表可混合页面行|Q4b 已在测试自有 SQLite 保存页面成员并验证删除剪除；Q4c 页面搜索经窄源端口读取已翻译 markdown；Q4d 完成生产混合行接线和页面状态|

**必须保持的现有语义：**

- 默认筛选与请求筛选合并；显式空文件选择表示空集，不回退默认全选；`include_without_glossary_miss`、指定术语 miss 和页面无术语语义不能合并简化。
- 自然顺序沿用 `list.ts` 的工程文件顺序、路径比较器、行号/页码；两个条目以数值 `item_id` 兜底，其余组合以行身份比较器兜底。文件/状态/正文列值相同时仍沿自然顺序，降序不反转该兜底；不能直接把 Q3 的写入序 `natural_ordinal` 当作自然序。
- 普通内容或评估增量保留当前视图成员和顺序；成功的新查询才替换视图；文件结构变化和完整评估代切换使旧视图失效；页面内容更新保留视图，页面删除剪除成员。只保留一个公开活动视图，另允许一个未发布候选。
- 文字搜索继续复用共享 matcher，非法正则只返回诊断、不裁剪结果；正文排序继续使用 `Intl.Collator("zh-Hans-CN")`，同值按自然顺序兜底。SQL 原生比较必须逐字等价后才可替换。
- warning 查询只消费成功条目的警告，按自然顺序分页；上下文跳过空正文、同文件停止、前后各最多十条，页面目标返回空。
- `build_filter_panel` 的 `outcome_count_by_code` 只受文件筛选影响，忽略结果与术语筛选；`without_glossary_miss_count` 和术语列表受文件与结果筛选影响，忽略术语筛选。页面计入无术语 miss；文本的术语列表另要求存在 `GLOSSARY` 警告，再统计至少一个字段未落实的应用。`available_outcomes` 来自固定词表加全局运行态扩展项，不由当前筛选请求创建。依据为 `src/shared/proofreading/proofreading-reader.ts` 的 `build_filter_panel`。
- `read_warning_summary` 按不同成功条目与警告类型去重；`total_count` 是各类型计数之和，不是命中任意警告的不同条目数。`glossary_term_entries` 沿用应用计数及既有排序，不把所有聚合统一改成同一种去重口径。
- 响应继续复制正文、姓名和评估证据，不能把 SQLite 行对象或缓存嵌套引用直接交给调用方。

**推荐架构（待裁决）：**

1. 提取 `shared/proofreading` 的纯语义核心：筛选编译、结果/警告/术语判定、默认筛选、搜索 matcher、排序比较器和窗口边界。生产 SQL 适配器与测试内存 oracle 共用该核心以避免规则漂移，但相等对照不是唯一正确性证据，仍须独立预期验证。
2. Q3 的 `ProofreadingQueryCache` 继续拥有生命周期、事务、WAL、磁盘上限和代切换；新增查询适配器实现窄查询端口。`shared` 不直接依赖 `node:sqlite`，SQL 连接仍只落在 `database/` 白名单边界。
3. SQL 先按可索引字段缩小候选，再由共享语义做精确筛选/搜索/排序；SQL 条件必须是不会漏行的超集。计数、摘要和面板优先用规范化表聚合，不能为每行回读 JSON 数组。
4. `view_member` 成为视图事实：候选成员分批写入，验证完成后短事务切换活动视图指针；窗口、行范围和锚点只读活动视图，旧视图按现有语义失效。不把全部扫描/排序放进一个长事务，不保留生产双路径。
5. Q4a—Q4c 先用测试自有 SQLite 和现有 reader oracle 验证，不接生产；Q4d 才接入 `ProofreadingCache`/`CacheManager`、`AppPathService` 会话根、崩溃残留回收和 `state = unavailable`。
6. 区分查询候选失败与活动缓存不可信；后者标记 `state = unavailable`，不得冒充最新结果或回退全量 reader。恢复遵守下文的单次尝试与持续超限停止规则，不以自动重建循环掩盖故障。

**长查询与候选视图契约（推荐，未实现）：**

- 后端会话查询服务拥有作业与候选身份。跨批作业绑定不可变的会话身份、`generation_id`、实际 `items`/`quality`/`proofreading`/`files`/`pdf` 修订、处理配置、schema/算法版本和查询参数；列表候选另绑定单调查询序号，不能只检查代身份，因为同一活动代内也会发生增量更新。
- 每次取批前、worker 结果吸收前、候选写入前及最终发布前复核身份与取消状态。源事实前进则撤销本作业，不混读不同修订的正文与评估，不在同一请求中无界重启。长窗口/按身份读取若因分批产生 `await`，响应组装完成后也须复核，失败时不返回半个成功响应。
- 每会话至多一个构建中的列表候选；更新的列表请求撤销旧候选，等待 worker、游标和写句柄结算后再占用候选额度。迟到结果不得写入或发布，警告/摘要/上下文查询不占用列表候选身份，也不推进其查询序号。
- 扫描、排序和成员写入使用有预算的批次及短事务；跨 `await` 只保留代/作业身份，不保留打开的 SQL 读事务或行游标。发布前验证候选完整性、行数、连续序号、行身份唯一性与当前查询序号；同一短事务更新活动指针和元数据，不在发布事务内重做扫描、外部归并或全量旧视图删除。
- 候选尚未发布时，活动视图按既有增量语义服务；候选失效不撤销仍有效的活动视图。发布后旧 `view_id` 立即失效；普通编辑只更新活动视图的内容，不重算成员。若活动评估或源修订已不可用，则不得因磁盘上仍有旧成员而返回最新成功响应。
- 候选撤销及旧视图/旧代回收均由拥有者等待实际使用者结算后进行，按批清理自有行和排序临时文件；未完成回收仍计入预算，额度不足时不启动下一候选，不能积压完整旧视图或排序文件。失效的 `view_id` 不作为无限期保留旧代的理由。页面删除后的成员序号须重新连续并原子可见，`Q4b` 已在测试自有 SQLite 验证其写入方式与清理边界，不能暴露中间缺口。

**预算与响应边界（未测项不冻结数值）：**

|对象|当前性质与验证门|
|---|---|
|SQLite 页缓存|沿用 `cache_size=-16384` 的 `16 MiB` 配置；不是 SQLite 总原生内存或进程占用的硬上限，另计查询排序、statement 和结果组装占用|
|窗口与批量响应|`160` 只是默认窗口数；现有 `normalize_window_bounds` 未设最大 `count`，`items_by_row_ids` 也不是固定小请求。不得通过静默截断、漏行或更换公开响应形状来满足预算|
|扫描/排序分块|`20,000` 条 / 估算 `16 MiB` 只是排序分块候选，不等于实测峰值；单批在途、超长单条不截断。`Q4c` 已实现机制候选 `chunk_rows`、`merge_fan_in`、`scan_budget_rows`、工作区行/字符上限并验证分块归并与超限失败；Q0d `917,793` 行校准已完成 TEMP 文件峰值与全量排序/搜索验证，组合校准进一步把 FIFO 归并的工作区行下限修正为 `1,704,514`，默认 `250,000` 不足；worker 拷贝和作业并发仍未实测，相应上限未冻结|
|磁盘工作区|v2 主库、WAL/SHM、活动视图与候选重叠、排序运行文件及回收中残留分别计量；排序临时文件不包含在 Q3 的三文件 `448 MiB` 校准内，须有独立及聚合预算、超限退出和清理规则。`Q4c` 已实测 TEMP 文件在使用 `PRAGMA temp_store_directory` 时的峰值与关闭清理行为；组合校准在同一时点测得主库 + WAL/SHM + TEMP 合计 `690,705,872` 字节（`658.71 MiB`），冻结公式含 `64 MiB` WAL 预留为 `757,802,344` 字节（`722.70 MiB`）→ `768 MiB`，实测 WAL 口径 → `704 MiB`；2026-11-14 用户裁决采用 `768 MiB` 作为 schema v2 绝对上限，`704 MiB` 未采用；`DROP TABLE`/`VACUUM temp` 不缩小已分配文件，持久高水位计入磁盘预算|
|页面与 PDF|页面 Map、PDF 文本及构建/更新重叠在 `Q4d` 前用自有夹具测量，确定保留字段、读取方式和上限；不能以行数或正文窗口数代替预算|

内部读取可分批，但现有完整数组响应仍可能形成 `O(M)` 瞬态；`Q4d` 必须核对批量选择、警告导出及按身份读取的真实调用者，披露不可避免的输出占用。若不能兼顾既有契约和预算，列为阻塞，另请用户裁决公开接口/调用方式调整；不能把内部分页当成已解决完整输出峰值。数值预算在对应实验采集前冻结，校准方法、样本和停止上限须先明确，不事后用结果反定预算。

**故障与恢复契约（推荐，未实现）：**

|场景|处理|
|---|---|
|候选取消、迟到、修订变化或计算失败，且存储仍可信|只撤销并清理本作业候选，保留仍与源身份一致的活动视图/代；本请求按既有错误契约失败，不把查询级失败一律升级为全缓存不可用|
|活动缓存的完整性/修订不可确认，或 IO、损坏、锁超时等使其无法可靠服务|在拥有者运行态标记 `state = unavailable`，保留原始错误与提交上下文，不返回最新成功响应；不能只依赖故障库内的状态行表达不可用|
|缓存写入超限|沿用 Q3 的 checkpoint、复读、关闭、只删自有 `cache.sqlite`/`-wal`/`-shm`、`file.io_failed`；此时不能宣称旧活动视图仍可服务，不扩大为删除 `.lg` 或其他材料|
|恢复构建|后续查询最多触发一次恢复构建，并合并同身份并发请求；该次失败即向调用方报告，不在请求内循环重建。同一输入身份、schema 与预算再次确认绝对超限后，停止自动重建并保留会话内失败原因；相关输入/预算变化或明确重试请求才能解除停止状态，不假设已有新 UI/API|

上述区分不更改 Q3 已冻结的错误码映射、超限清理或事实提交后的 `data.committed_sync_failed` 语义。清理失败若使连接或活动数据不再可信，同样进入不可用；恢复必须先等失败作业与关闭句柄结算。

**schema v2 候选（只读设计，未实现）：**

|对象|候选变更|用途|
|---|---|---|
|`file_entry`|新增 `(generation_id, file_path, file_order, kind)`|自然顺序和文件/页面混合排序不再依赖 JS Map|
|`item_projection`|沿用现有列；写入正确的 `natural_ordinal`|自然顺序、上下文和 warning 分页|
|`page_projection`|新增页面行身份、文件、页码、状态和自然序号|混合视图、页面筛选、锚点；是否保存页面正文另行测量|
|`evaluation_outcome`|新增 `(generation_id, item_id, outcome_code)`|结果筛选、计数和面板聚合|
|`warning_detail`|增加 `code`（保留 `payload_json` 用于完整还原）|警告筛选、摘要和面板|
|`glossary_application`|增加 `entry_id`、`has_miss`（保留 payload）|术语 miss 筛选、面板计数和默认筛选|
|`view_meta`|候选记录视图/作业身份、所属代、行数、绑定修订与发布状态；`Q4b` 已用单例 `query_view_state` 落活动/候选指针|分批构建、短事务发布、过期判断和清理|
|`view_member`|增加行类型和可空 `item_id`；保留 `row_id` 唯一约束|窗口按 ordinal、反查按 row_id，避免文本 ID 转数值|

**索引候选与验证：**

|查询形态|候选索引|验证重点|
|---|---|---|
|自然顺序|`item_projection(generation_id, natural_ordinal)`；页面表同构|扫描行数、排序是否仍发生、页面/条目 tie-break|
|文件筛选|`(generation_id, file_path, internal_file_path, natural_ordinal)`|显式空集、容器同名路径、页面 null 内部路径|
|状态/结果筛选|`evaluation_outcome(generation_id, outcome_code, item_id)`；`item_projection(generation_id, status, natural_ordinal)`|一条命中多个结果时按条目去重|
|警告筛选/摘要|`warning_detail(generation_id, code, item_id)`|稀疏警告、同条目多警告、成功状态限制|
|术语筛选/面板|`glossary_application(generation_id, entry_id, item_id)`（可评估 `has_miss=1` 部分索引）|include-without-miss、同名 entry、姓名证据|
|上下文|`(generation_id, file_path, source_blank, natural_ordinal)`|空正文跳过、同文件边界、前后十条上限|
|视图窗口/反查|`view_member` 主键 `(view_id, ordinal)` 与唯一 `(view_id, row_id)`|禁止滚动 `OFFSET` 全量扫描；过期视图返回空身份|

索引不作为“建了就快”的结论：`Q4a` 先在小型自有混合夹具验证语义与代表性 `EXPLAIN QUERY PLAN`；具体表/索引保留为机制候选，不预先冻结全部集合。其后已另行授权完成多轮大样本机制校准（Q0d `917,793` 行、测试自有 SQLite），记录扫描范围、排序临时空间及 v2 两代磁盘高水位；整数键结构把两代主库高水位从 `994,344,960` 降到 `335,638,528` 字节，修复后复测为 `335,642,624` 字节。`Q4b` 已把 `query_view_member` 纳入两代校准，主库高水位 `422,555,648` 字节，冻结公式候选为 `512 MiB`、实测 WAL 口径为 `448 MiB`。`Q4c` 已在 Q0d 全量上实测 TEMP 临时文件峰值 `267,981,932` 字节，并验证全量 `src`/`dst` 排序与搜索；把 TEMP 计入同一冻结公式后，候选升至 `768 MiB`（冻结公式含 TEMP）与 `704 MiB`（实测 WAL 含 TEMP）。随后的组合校准在同一次运行中同时保留两代行、两个完整视图与全量 `src` 排序 TEMP，实测合计峰值 `690,705,872` 字节（`658.71 MiB`），确认上述两个候选均未低估该结构，并把 FIFO 归并的工作区行下限修正为 `1,704,514`。schema v2 绝对上限已于 2026-11-14 冻结为 `768 MiB`；具体列/索引集合仍须结合搜索/排序结构另行裁决，不能用小夹具计划替代大样本证据。v2 结构变化不直接修改 Q3 的 v1 证据和 `448 MiB` 基准；并发会话的聚合预算仍须另验。

> 上表的表名沿用 Q3 v1 设计门口径；`Q4a` 实际实现使用 `query_generation`/`query_file`/`query_status`/`query_outcome`/`query_warning_code`/`query_glossary_entry`/`query_row`/`query_row_outcome`/`query_warning`/`query_glossary`。本节的 `file_path`、`row_id`、`status`、`outcome_code` 等文本列与相关索引，以「Q4a 结构裁决与整数键落地」的 `Q4-D2a`—`Q4-D2c` 为准：统一改整数代理键，提交期不得整代重写。

**实施切片（`Q4a`—`Q4d` 生产接线已实现）：**

- **Q4a：** 验证必要的 schema v2 表与索引候选、共享语义核心、SQL 筛选/自然顺序、文件与状态列排序、计数/摘要/面板；先以小型自有混合夹具的独立预期验证，再作 reader 完整结果对照。暂不接生产，不删除 `item_by_id`。schema v2 两轮磁盘校准（文本结构、整数键重构后）均已另行授权并执行，见「Q4a schema v2 文本结构磁盘校准」与「Q4a 整数键实现与重新校准」。
- **Q4b：** 已完成测试自有 SQLite 的视图成员、窗口、行范围、行索引和锚点；覆盖内容/评估增量保留视图、文件结构失效、页面删除剪除、候选分批不可见、短事务发布、取消/迟到、旧视图分批回收及 schema 生命周期守卫。按同一冻结公式纳入 `view_member` 重新校准两代磁盘，见「Q4b 视图成员实现与磁盘校准」。仍不接生产。
- **Q4c：** 已完成测试自有 SQLite 的文字搜索与正文排序：共享 matcher、原文/译文/姓名/页面范围、非法正则诊断、`src`/`dst` 升降序与自然序兜底、分块 TEMP 运行表、多轮归并、工作区预算、取消、内容变化和正文缺源守卫；随后完成 TEMP 文件峰值与 Q0d `917,793` 行大样本校准，最后以两代行 + 两完整视图 + 全量排序 TEMP 的组合校准闭合复合上限口径。仍不接生产。见「Q4c 文本搜索与正文排序实现」「Q4c 大样本 TEMP 校准」与「Q4c 两代 + 两视图 + 全量正文排序组合校准」。
- **Q4d：** 已完成 `ProofreadingCache`/`CacheManager` 生产接线、`AppPathService` 会话根、独占目录、崩溃残留回收、`state = unavailable`、错误映射和资源清理；生产查询路径不再引用 `createProofreadingReader`，`item_by_id`、`natural_row_ids` 与视图数组只保留在共享 reader 测试 oracle 中，列表与警告查询互不改变对方视图。仍不撤 `ItemCache`（Q5）。见「Q4d 生产接线实现」。

**决策分类（本轮未冻结）：**

|决策|提请裁决的内容|当前性质|
|---|---|---|
|`Q4-D1`|共享语义核心 + SQL 适配器；不以 SQL 重写全部语义，不保留生产双 reader；验证须有独立预期|可提请冻结的架构原则|
|`Q4-D2`|schema v2、具体表/索引、自然序生成方式及磁盘上限|`Q4-D2a`/`Q4-D2b`/`Q4-D2c` 已于 2026-11-13 裁决（WAL 口径与提交形态、整数代理键、结果不内联），并于 2026-11-14 实施整数键结构；`Q4b` 已把 `query_view`/`query_view_member`/`query_view_state` 纳入 schema v2 并完成两代校准，`Q4c` 已确定 TEMP 运行表与工作区形状并完成 TEMP 文件峰值校准，随后完成两代 + 两视图 + TEMP 组合校准，确认 `768 MiB`/`704 MiB` 两个候选口径；最终上限已于 2026-11-14 冻结为 `768 MiB`，具体列/索引集合仍是候选，须另行裁决|
|`Q4-D3`|一个公开活动视图 + 至多一个未发布候选；增量保留、结构/完整代切换失效、页面删除剪除；分批构建后短事务发布|`Q4b` 已在测试自有 SQLite 验证候选/活动/退役/丢弃、短事务发布与分批回收；`Q4d` 生产会话已接入并在发布后回收退役视图|
|`Q4-D4`|`Q4a`—`Q4c` 只用测试自有 SQLite，`Q4d` 才生产接线；逐步审阅，大样本校准、构建/应用/性能另获授权|可提请冻结的阶段原则；冻结不等于实施授权|
|`Q4-D5`|保留 JS matcher 与 `Intl.Collator`；SQL 缩小候选，跨批复核身份，迟到结果不发布|可提请冻结的语义原则；扫描/排序成本已作测试自有 SQLite 大样本校准|
|`Q4-D6`|不新增完整条目/评估/视图常驻副本；保留页缓存配置但不把默认窗口当上限；按上文拆分响应、排序、PDF 与聚合预算|不新增全量副本可提请冻结；未测预算及分块数值仍是候选|
|`Q4-D7`|区分候选失败与活动缓存不可信；不删 `.lg`、不伪报最新、不回退全量 reader；恢复单次尝试且持续超限停止自动重建|可提请冻结的故障原则；`Q4d` 已实现状态归属、单次恢复及按身份停止条件|

**验证矩阵（实施时执行，不在本设计门运行）：**

- 独立预期：提取共享核心前，先用测试自有混合夹具明确断言完整有序 ID、各计数、证据顺序、筛选面板条件和旧视图增量行为；预期不得调用待验证的 matcher、比较器或 SQL 查询生成。新旧 reader 对照只作补充，现有固定断言及可用冻结旧构建结果仍按 §7.1 复用，不在本轮生成测试或 golden 文件。
- Q4a：多结果去重、文件/内部路径、术语 miss/include、空正文、页面混合、自然序、文件/状态列升降序、警告类型去重与总数、筛选面板的不同条件及代表性 `EXPLAIN QUERY PLAN`；从小型自有夹具开始，不以共用核心输出相等作为唯一通过门。
- Q4b（已执行，测试自有 SQLite）：窗口、行范围、行索引、锚点、旧视图过期、内容增量保留、文件结构/完整代切换失效、页面删除后的序号连续、候选分批写入不可见、取消/迟到不发布、短事务切换、旧视图/代结算回收和磁盘上限；禁止用滚动 `OFFSET` 代替视图索引。本轮结果见「Q4b 视图成员实现与磁盘校准」。
- Q4c（已执行，测试自有 SQLite）：普通文本/正则/大小写/原文/译文/姓名字段、非法正则、`src`/`dst` 升降序与自然序兜底、分块归并、单条超长输入、取消、内容变化和正文缺源（修订不一致）；未使用 worker。随后用 Q0d `917,793` 行完成全量 `src` 升序、`dst` 降序、原文搜索与搜索+排序校准，并实测 TEMP 文件高水位；最后在同一次运行中完成两代行 + 两完整视图 + 全量 `src` 排序 TEMP 的组合校准。本轮结果见「Q4c 文本搜索与正文排序实现」「Q4c 大样本 TEMP 校准」与「Q4c 两代 + 两视图 + 全量正文排序组合校准」。
- Q4d（实现与定向验证已完成，大样本项待授权）：上下文、按身份读取、warning 分页/导出、大选择与完整响应峰值、PDF 混合行与锚点、候选失败保留有效活动态、缓存不可信转 `state = unavailable`、恢复请求合并、持续超限停止重建，以及生产查询路径不再持有 `item_by_id`/`natural_row_ids`/视图数组。已覆盖定向行为与资源回收；完整响应峰值、PDF 页面预算、worker 正文传输和并发聚合尚未实测。
- 实施阶段交付查询计划、扫描行数、临时磁盘/原生内存、完整结果对照、热窗口与搜索排序延迟。超慢单次正则可能无法靠批次中断，须验证可终止计算边界，不能承诺批次一定解决所有取消问题；语义或交互门槛无法满足的动作列为阻塞，不静默改规则、不以常驻完整 JS reader 兜底。
- 性能、应用启动、构建、真实模型和正式 A/B 仍须另获授权；本设计门不产生收益或延迟结论。

**未决与风险：**

- Q0d 样本只有单个短 TXT，无 PDF、姓名或复杂元数据；页面 Map、PDF 文本和 schema v2 磁盘上限需要额外夹具或重新校准。
- 自然序与文件列排序中的路径比较使用 `Intl.Collator`，SQL 默认 collation 不一定等价；若不能在 SQL 中逐字保持，须在边界内用共享比较器生成序号或做有界归并。
- 大选择、warning 导出和 `items_by_row_ids` 的完整数组响应仍可能形成大结果；`Q4d` 核对真实消费者和响应预算，无法兼顾则阻塞并另请产品契约裁决，不静默截断或声称分批读取已消除最终输出峰值。
- Q3 单文件上限不约束并发会话；Q4 生产接线需要聚合预算或并发限制，不能在多工程同时打开时简单相乘。
- 文字搜索/排序若跨 worker 传输正文，可能产生新的峰值；`Q4c` 已先用进程内窄源端口验证输入读取、分块、归并和取消，不把“移到 worker”当作零成本；worker 输入/输出拷贝留给 `Q4d` 单独验证。

#### Q4a 小样本实现（测试自有 SQLite，已授权并执行）

**范围与落点：** 新增 `src/shared/proofreading/proofreading-query-semantics.ts`，集中筛选归一化、文件/术语谓词、默认筛选、窗口边界和筛选面板收口；`proofreading-reader.ts` 改为复用该核心，`list.ts` 导出自然序、状态序和行文件引用辅助，`proofreading-types.ts` 增加按计数构造警告摘要的共享出口。新增 `src/backend/database/proofreading-query-adapter.ts` 与 `.test.ts`：schema v2 只使用 `query_*` 自有表，适配器只接收调用方连接，未接入生产缓存或 reader；生产代码无引用，`item_by_id`、`natural_row_ids` 与现有 reader 视图仍保留。表结构在 2026-11-14 按 `Q4-D2a`—`Q4-D2c` 重构为整数代理键，详见下方「Q4a 结构裁决与整数键落地」。

**验证：** 小型混合夹具先断言独立字面预期，再与 `createProofreadingReader` 完整结果对照，覆盖多结果去重、文件/内部路径、术语 miss/include、空正文、页面混合、自然序、文件/状态升降序、警告摘要去重与总数、警告分页、筛选面板的不同条件及证据回读；代表性 `EXPLAIN QUERY PLAN` 断言自然序、文件排序、状态排序和警告摘要索引；schema 入口拒绝不兼容版本与缺表/缺列/缺索引，且不覆盖既有版本号。新增 `6` 项测试，相关 `4` 文件 `39` 项定向回归通过，`typecheck`/`lint`/`check`/格式化检查通过。警告分页本轮不含文字搜索，搜索留在 `Q4c`；未跑生产性能、构建或应用运行。

**边界：** `Q4a` 只验证机制与语义等价；schema 入口已区分空库落戳与既有 v2 结构校验，其他版本明确拒绝，重建由生命周期拥有者处理，但重建接线仍留给 `Q4d`。`Q4b` 视图成员已在测试自有 SQLite 实现并另行校准；`Q4c` 已在后续轮次实现文字搜索与正文排序并完成 TEMP/大样本校准及组合校准，见「Q4c 文本搜索与正文排序实现」「Q4c 大样本 TEMP 校准」与「Q4c 两代 + 两视图 + 全量正文排序组合校准」；`Q4d` 生产接线已实现，生产查询路径不再引用 reader，`item_by_id` 等仅保留为测试 oracle，见「Q4d 生产接线实现」。文本结构两代磁盘高水位首次校准为 `994,344,960` 字节主库 / `309,902,312` 字节 WAL（远高于 Q3 v1 `448 MiB`）；按 `Q4-D2a`—`Q4-D2c` 重构为整数键后重新校准为 `335,638,528` 字节主库 / `8,343,032` 字节 WAL，审查缺陷修复后复测为 `335,642,624` 字节主库 / `8,343,032` 字节 WAL，冻结公式候选回到 `448 MiB`。三轮数值都未冻结最终上限，详见下方校准记录与「Q4a 审查缺陷修复」。

#### Q4a schema v2 文本结构磁盘校准（2026-11-13，已授权并执行，已被整数键结构取代）

**范围：** 使用 Q0d 冷 T2 导出的 `917,793` 行（`entries.jsonl` SHA-256 `299F4F53...00874C`、`warnings.jsonl` SHA-256 `E8B2392E...5A5F467`），在测试自有 SQLite 文件写两代 schema v2 投影。未改产品代码、未接生产 reader、未读写 `.lg`、未构建/启动应用、未跑性能/真实模型/远端/安装替换。

**读数：**

|边界|主库|WAL|SHM|合计|
|---|---:|---:|---:|---:|
|单代提交|496,992,256|309,667,472|622,592|807,282,320|
|两代提交（高水位）|994,344,960|309,902,312|622,592|1,304,869,864|
|`checkpoint(TRUNCATE)` 后|994,344,960|0|622,592|994,967,552|
|`close()` 后|994,344,960|0|0|994,344,960|

- 两代各表：`query_row = 917,793`、`query_row_outcome = 917,976`、`query_warning = 8,104`、`query_glossary = 7,302`、`query_file = 1`。
- `query_generation` 两代均 `complete=1`、`row_count=item_count=917,793`、`page_count=0`。
- `read_items_by_row_ids` 抽查 `item_id 1/6/289/643` 与源导出逐字段一致；`PRAGMA integrity_check = ok`。
- 两代写入约 `188 s`，完整校准约 `285 s`；只说明操作成本，不是性能结论。

**上限候选：**

- 冻结公式口径（`64 MiB` WAL 预留）：`994,344,960 + 67,108,864 + 622,592 = 1,062,076,416` 字节 ≈ `1,012.9 MiB`，取整 `1,024 MiB`。
- 实测 WAL 口径：`994,344,960 + 309,902,312 + 622,592 = 1,304,869,864` 字节 ≈ `1,244.4 MiB`，取整 `1,280 MiB`。
- 两者都远高于 Q3 v1 `448 MiB`；schema v2 不能沿用旧上限。
- 已裁决不采用实测 WAL 口径（`Q4-D2a`）：`1,280 MiB` 只是当前写入方式的观测结果，不是预算。`1,024 MiB` 同样只对应本次未优化的文本结构，结构按 `Q4-D2b`/`Q4-D2c` 改完后须重新校准，任何数值都不是最终上限。

**结构观察：** `dbstat` 针对两代库（主库 `994,344,960` 字节 ≈ `948.3 MiB`）采集，下表按 `MiB`（`1,048,576` 字节）给出两代合计并折算单代：

|对象|两代合计 MiB|单代 MiB|
|---|---:|---:|
|`query_row` 表|222.0|111.0|
|`query_row_file` 索引|146.5|73.3|
|`query_row_outcome_code` 索引|96.1|48.1|
|`query_row_outcome` 自动索引|96.0|48.0|
|`query_row_outcome` 表|86.4|43.2|
|`query_row_status_sort` 索引|76.1|38.1|
|`query_row` 主键自动索引|73.1|36.6|
|`query_row_file_sort` 索引|72.4|36.2|
|`query_row_natural` 索引|70.3|35.1|

`query_row_file` 以 `(generation_id, file_path, internal_file_path, natural_ordinal)` 存储长路径文本，是最大单一索引；Q0d 只有单个文件、同一 `37` 字节路径重复 `917,793` 次，其他工程若路径更长或内部路径更多，占用会继续上升。`query_row_outcome` 平均每行约 `1.0002` 条结果，表加两个索引在单代共 `43.2 + 48.1 + 48.0 = 139.3 MiB`。`query_row_status_sort` 同时保存 `status_rank`、`status_sort_rank`、`natural_ordinal`，而固定状态词表只有少量不同值。三项已在下方「Q4a 结构裁决与整数键落地」定下处理方向并已实施；`Q4b` 已把 `view_member` 纳入并完成重新校准，见「Q4b 视图成员实现与磁盘校准」。

（原归档曾把这些字节数按十进制 MB 写作 “MiB”，归档说明已同步改为真正的 `MiB`；`dbstat` 原始字节不受影响。）

**写入成本旁证：** 单代写到 `batch_45` 时主库 `471,937,024` 字节、WAL `11,470,112` 字节；执行 `commit` 后主库 `496,992,256`、WAL 跃升到 `309,667,472`。第 2 代 `batch_44`、`batch_45` 的 WAL 均停在 `67,108,864`（`journal_size_limit`），提交后同样升到 `309,902,312`。`commit` 的三次回写虽然只有 `1` 条路径、`4` 个状态、逐行序号三类输入，但每条 `UPDATE` 都命中全部 `917,793` 行，因而把每页都写进 WAL。这是 `Q4-D2a` 要求消除的写入形态，不是查询成本。

**证据：** `C:\Users\bennyli\AppData\Local\Temp\opencode\lg-memory-query-q4a-schema-v2-calibration-20261113-01`（`summary.json`、`readings.jsonl`、`calibration.test.ts.txt`、`console.txt`、`README.md`）。`summary.json` SHA-256 `FD090CBF3ECE59DE296C642629912DDF8BF657864F14C263E19FBB567F7F7F5F`，`readings.jsonl` `5228D2F56FEB3CE2ACA90352CF4A2F80F0514524C9A99E92E16F5F7B8BAA8577`。校准测试运行后已从仓库移除。

#### Q4a 结构裁决与整数键落地（2026-11-13 裁决，2026-11-14 实施）

**`Q4-D2a` WAL 口径与提交写入形态：** 配额沿用冻结公式的 `64 MiB` WAL 预留，不采用实测 `309.9 MB` 口径；同时把「候选提交不得整代重写」列为 schema v2 硬约束。

- 理由：`309,902,312` 字节 WAL 不是结构固有成本，而是 `commit` 内的三次回写。`assign_file_sort_ranks` 的 `UPDATE` 虽只按不同路径执行（Q0d 只有 `1` 条路径），但语句本身匹配并重写全部 `917,793` 行；`assign_status_sort_ranks` 同理（`4` 个状态覆盖全部行）；`assign_natural_ordinals` 更是逐行 `UPDATE`。单代 `batch_45` 的 WAL 只有 `11,470,112`，第 2 代各批 WAL 一直停在 `journal_size_limit` 的 `67,108,864`，只在 `commit` 处跃升。按观测值设上限等于把可消除的写入浪费固化成预算。
- 落地要求：排序值不得在 `commit` 里靠整代 `UPDATE` 回填。`commit` 只做计数校验、默认筛选落库和 `complete` 标记。任何仍需回写正文行的大范围 `UPDATE` 都视为违反本约束，须先单独报告。
- 与 `Q4-D2b` 的衔接：文件与状态排序交给整数键的数值次序，`query_file.file_order` 只按文件数（而非行数）赋整数，因而不再需要在 `917,793` 行上各存一份秩；原先的 `file_sort_rank`、`status_rank`、`status_sort_rank` 三列及其索引可整体取消。
- 自然序已按此约束落地（2026-11-14）：不保存 `natural_ordinal`，改为在 `query_row` 存 `file_order`、`position`、`kind_rank`、`row_key` 四个整数列，由索引直接 `ORDER BY`；写入时就地引用，提交期不做任何正文行回写。`kind_rank` 让条目排在页面之前，因此不需要页面的 `page:[...]` 文本参与排序。
- 该约束使 WAL 高水位预期回到 `journal_size_limit` 量级；实测见下方「Q4a 整数键实现与重新校准」，`view_member` 纳入后的上限候选见「Q4b 视图成员实现与磁盘校准」。

**`Q4-D2b` 文本列归一化为整数代理键：** 不保留长文本参与行级存储，`generation_id`、`file_path`、`internal_file_path`、`row_id`、`status`、`outcome_code`、`warning.code`、`glossary.entry_id` 统一改为整数代理键，文本只存小表。

- `query_file(generation_id, file_key)` 保存 `file_path`、`internal_file_path` 与 `file_order`。`file_key` 对应一个 `(file_path, internal_file_path)` 对，因为文件筛选是按这一对选择的；`query_row` 只存 `file_key`。
- 键的数值次序须等于现有比较器：文件列排序按 `compare_proofreading_text(file_path)` 的定序赋 `file_key`；状态按 `compare_proofreading_status_order` 的定序赋 `status_key`。自然序还要「工程文件顺序」这一层，因此 `query_file.file_order` 必须保留，不能只用 `file_key`。
- 状态与结果用固定词表加运行态扩展表：状态只有 `7` 个已知值，本次样本只出现 `4` 个；结果本次只有 `8` 个不同值，`917,976` 条中 `98.7%` 是 `RULE_SKIPPED` 与 `NO_WARNING`。每代只有个位数到几十行文本，替代 `917,793` 行的重复字符串。
- `row_id` 改为整数键：条目行直接用 `item_id` 作为 `row_key`；页面行用负整数 `row_key`（同一代内递减，不与条目键冲突），公开身份仍由 `query_file.file_path` 与 `query_row.position` 重建。对外仍返回原有 `row_id` 文本，只在边界转换，不改变公开契约。
- 自然序兜底：条目对条目用数值 `item_id`（现即 `row_key`）；条目与页面混合时用 `kind_rank` 分出先后，与现有 reader 中「数字串身份排在 `page:` 之前」的 `Intl.Collator` 结果一致。同文件内页码唯一，页面之间的文本兜底在现有语义下不可达，因此不需要保留 `page:[...]` 文本参与索引。该校准用 `917,793` 行全量自然序逐项对照源导出顺序验证。
- 状态、结果、警告码与术语表每代只有个位数到几十行文本（实测 `query_status = 4`、`query_outcome = 8`、`query_warning_code = 4`、`query_glossary_entry = 58`），已不再随行数增长。

**`Q4-D2c` 结果不内联，只改整数 `outcome_key`：** `query_row_outcome` 保持统一表结构，`outcome_code` 换成整数键，不用「行内单结果列 + 稀疏多结果表」两套表示。

- 理由：本次 `917,976` 条结果对应 `917,793` 行，多结果行只有 `183` 条；内联能再省约 `43.2 MiB`/代的主表，但会让筛选、计数、面板、警告摘要每条路径都要处理「行内列或关联表」两种来源，语义分叉成本高于收益。
- 单表加整数键仍可消除 `outcome_code` 文本重复与 `query_row_outcome_code` 索引中的字符串比较；代价是单结果行仍有一行关联记录，这部分开销接受。
- 若改整数键后 `query_row_outcome` 仍显著偏大，再作为独立候选重新评估，不在本轮预先承诺内联。

**尚未裁决：** `view_member` 已在 `Q4b` 纳入并完成两代校准，`Q4c` 已确定 TEMP 运行表与工作区形状，完成 Q0d 全量 TEMP 峰值校准与两代 + 两视图 + TEMP 组合校准；`Q4-D2` 的磁盘上限已于 2026-11-14 冻结为 `768 MiB`（冻结公式含 TEMP，候选对比见 `704 MiB`），具体列/索引集合仍未冻结。视图结构与校准见「Q4b 视图成员实现与磁盘校准」，搜索/排序见「Q4c 文本搜索与正文排序实现」，TEMP 与全量校准见「Q4c 大样本 TEMP 校准」，组合测量见「Q4c 两代 + 两视图 + 全量正文排序组合校准」。

#### Q4a 整数键实现与重新校准（2026-11-14，已授权并执行）

**范围：** 按 `Q4-D2a`—`Q4-D2c` 重构测试自有 schema v2 适配器与其测试；不接生产 reader、不改 `ItemCache`、不构建/启动应用、不跑性能或真实模型。校准使用 Q0d `917,793` 行导出，输入哈希与上一轮一致。

**结构落地：**

- 行级存储只有整数：`query_row(row_key, kind_rank, file_key, position, status_key, file_order, path_rank, source_blank, has_glossary_miss, has_glossary_warning)`。
- 新增五张码表：`query_status`、`query_outcome`、`query_warning_code`、`query_glossary_entry`，与已有的 `query_file`（含 `file_path`、`internal_file_path`、`file_order`、`path_rank`、`file_type`）一起承接全部文本。
- `query_generation` 增加 `generation_key` 整数主键，`generation_id` 降为唯一文本列，仅供入口定位。
- 提交只做计数校验、扩展状态排序秩落码表、默认筛选落库与 `complete` 标记；任何情况下都不回写正文行。
- 状态键与排序秩分离：固定词表内的状态以 `resolve_proofreading_status_sort_rank` 作稳定身份键，运行时扩展状态按首次出现分配身份键；提交时只按 `compare_proofreading_status_order` 更新 `query_status.sort_rank`，不重编号行。
- 派生索引：`query_row_natural(generation_key, file_order, position, kind_rank, row_key)`、`query_row_path_sort(generation_key, path_rank, …)`、`query_row_status_sort(generation_key, status_key, …)`、`query_row_file(generation_key, file_key, …)`；状态列按码表秩分组读取，组内由 `query_row_status_sort` 保持自然序。
- `path_rank` 按 `compare_proofreading_text` 的比较结果分配；比较器相等的路径共享同一秩，避免在相等键上引入额外顺序。

**验证：** 适配器测试由 `6` 项增至 `8` 项，修复轮再增至 `12` 项；本轮新增「文件对分键与排序前定」「`row_key` 与公开身份映射」，修复轮新增「扩展状态身份键稳定」「失败事务回滚后重试」「比较器相等路径共享秩」「全扩展状态提交不重写正文行」。修复后相关 `4` 文件 `45` 项定向回归、`typecheck`/`lint`/`check`/格式化检查通过。代表性 `EXPLAIN QUERY PLAN` 断言随索引改名同步：自然序 `query_row_natural`、文件列 `query_row_path_sort`、状态列按分组读取仍命中 `query_row_status_sort`、警告摘要 `query_warning_code_key`。

**重新校准读数（两代，每代 `46` 批）：**

|边界|主库|WAL|SHM|
|---|---:|---:|---:|
|单代提交|`159,641,600`|`8,240,032`|`32,768`|
|两代提交|`332,275,712`|`8,343,032`|`32,768`|
|`checkpoint(TRUNCATE)` 后（主库高水位）|`335,638,528`|`0`|`32,768`|
|`close()` 后|`335,638,528`|`0`|`0`|

- **提交写入形态已验证（固定状态样本）：** 两代 `commit` 各只改动 `1` 行（`query_generation` 的完整标记），WAL 在提交前后完全不变（`8,240,032` → `8,240,032`、`8,343,032` → `8,343,032`）；旧结构对应为 `11,470,112 → 309,667,472`。该 `1` 行结论只对固定状态样本成立；修复后的全扩展状态样本由适配器测试证明 `query_row` 更新为 `0`，提交只更新 `query_status.sort_rank`。
- 各表两代计数：`query_row = 917,793`、`query_row_outcome = 917,976`、`query_warning = 8,104`、`query_glossary = 7,302`、`query_file = 1`；码表 `query_status = 4`、`query_outcome = 8`、`query_warning_code = 4`、`query_glossary_entry = 58`。
- 全量自然序：以该代全部结果码筛选，`read_row_ids` 的 `917,793` 个公开身份逐项等于源导出 `entries.jsonl` 顺序。
- 抽查 `item_id 1/6/289/643` 逐字段一致；`PRAGMA integrity_check = ok`。

**磁盘对比：** 两代主库高水位由 `994,344,960` 降到 `335,638,528`（`-66.2%`），WAL 高水位由 `309,902,312` 降到 `8,343,032`（`-97.3%`）。按冻结公式 `335,638,528 + 67,108,864 + 32,768 = 402,780,160` 字节 ≈ `384.12 MiB`，取整 **`448 MiB`**；按实测 WAL 口径 `343,014,328` 字节 ≈ `327.12 MiB`，取整 `384 MiB`。两者只差一档，不再是 `256 MiB` 级分歧；本轮仍不冻结最终上限。

**结构观察：** 行级结构（主表 + 主要索引）由每代约 `469.4 MiB` 降到约 `157.4 MiB`（`-66.5%`）；`dbstat` 其余约 `2.7 MiB`/代为 `query_glossary`、`query_warning` 与码表。当前最大单项是 `query_row` 表本身（每代 `22.0 MiB`），其后是四个排序索引（`status`、`path`、`natural`、`file`，各 `19–21 MiB`/代）。若还需压缩，可评估把 `file_order`/`path_rank` 从行里挪回 `query_file`（代价是排序多一次关联），或让 `Q4b` 的 `view_member` 复用这些排序索引；本轮不做。

**证据：** `C:\Users\bennyli\AppData\Local\Temp\opencode\lg-memory-query-q4a-schema-v2-calibration-20261114-integer-keys`（`summary.json`、`readings.jsonl`、`calibration.test.ts.txt`、`console.txt`、`README.md`）。`summary.json` SHA-256 `11470D5E578BF7B9BD60603AD5559262B48F688A7F88DCF295F60A95765FEEAF`，`readings.jsonl` `B8C318F6E2D88018D30466F0A8E21DC96B632302A5300DB1B4D87FB9882C1CA3`。校准测试运行后已从仓库移除。

#### Q4a 审查缺陷修复（2026-11-14，已授权并执行）

**范围：** 只读审查复现的四类缺陷，修复仍限测试自有 SQLite 的 `proofreading-query-adapter.ts` 与其测试；不接生产 reader、不改 `ItemCache`、不构建/启动应用、不跑性能或真实模型。修复后按同一 Q0d 输入复测两代磁盘。

**缺陷与修复：**

- **扩展状态部分重编号：** 旧实现把扩展状态行先取负，再按最终键逐条更新；当某状态的目标键恰好是另一状态搬走后的源键时，第二次更新会再次命中已映射行，留下负键并使 `read_items_by_row_ids` 返回空状态。现改为身份键稳定、`query_status.sort_rank` 只决定排序，提交不再改 `query_row.status_key`；状态列按排序秩分组读取，组内保持自然序。
- **失败事务后的内存键：** 重复 `row_key` 导致整批回滚后，内存中的文件/状态/结果/证据键仍指向已撤销的 SQL 行，重试会写出引用空码表的行，`integrity_check` 仍为 `ok`。现在事务开始前快照全部键分配与计数器，失败回滚后恢复；成功提交后内存状态与 SQL 一致。
- **比较器相等路径：** `Intl.Collator` 判定相等的路径原先各得一个 `path_rank`，文件列排序因此引入不存在的顺序。现按比较器相等分组共享同一秩，文件列升降序均由自然序兜底。
- **全扩展状态提交写入：** 旧实现会对整代 `query_row.status_key` 取负再重写，`total_changes()=1` 只是固定状态样本的观测，不是一般不变式。现提交最多更新每个不同扩展状态的一行 `query_status`，任何输入都不更新正文行。

**验证：** 新增四项回归覆盖上述缺陷；适配器测试 `8` → `12` 项，相关 `4` 文件 `41` → `45` 项定向回归通过，`typecheck`/`lint`/`check`/格式化检查通过。全扩展状态测试在 `query_row` 上建立 `AFTER UPDATE` 探针，提交后计数为 `0`。

**修复后复测：** 两代各 `46` 批，Q0d `917,793` 行输入哈希不变。单代主库 `159,645,696` 字节 / WAL `8,240,032`；两代主库 `332,279,808` 字节 / WAL `8,343,032`；`checkpoint(TRUNCATE)` 后主库 `335,642,624` 字节 / WAL `0`；`close()` 后主库 `335,642,624` 字节 / SHM `0`。两代 `commit` 的总改动各 `1` 行，`query_row` 更新探针各 `0`，提交前后 WAL 不变。冻结公式 `335,642,624 + 67,108,864 + 32,768 = 402,784,256` 字节 ≈ `384.13 MiB`，候选仍为 `448 MiB`；实测 WAL 口径 `343,018,424` 字节 ≈ `327.13 MiB`，取整 `384 MiB`。上限仍未冻结，`Q4b` 已纳入 `view_member` 重算，见下一节。相较修复前，主库各项恰增 `4,096` 字节：校准测试的 `query_row` 更新探针占一页，`query_status.sort_rank` 新列落在既有码表页内。

**证据：** `C:\Users\bennyli\AppData\Local\Temp\opencode\lg-memory-query-q4a-schema-v2-calibration-20261114-query-fixes`（`summary.json`、`readings.jsonl`、`calibration.test.ts.txt`、`console.txt`、`README.md`）。`summary.json` SHA-256 `0C290147D0A884BF809FDFE2F43C1686BE25597778A97049E5BB747E48DF3E0E`，`readings.jsonl` `57FFE1DC164DA0307F13AD0D26AD338AD8122E3F70151824DE8046070E649B07`。校准测试运行后已从仓库移除。

#### Q4b 视图成员实现与磁盘校准（2026-11-14，已授权并执行）

**范围与结构：** 只改测试自有 SQLite 的 `proofreading-query-adapter.ts` 与其测试；不接生产 reader、不改 `ItemCache`、不构建/启动应用、不跑性能/真实模型/远端。schema 版本仍为 `2`，新增 `query_view`、`query_view_member`、`query_view_state` 与 `query_view_id`、`query_view_member_row` 两个唯一索引；适配器 schema 现为 `13` 张自有表、`13` 个显式索引。

- `query_view` 保存 `view_key`、`view_id`、`generation_key`、`row_count`、查询 JSON 和状态；状态只允许 `candidate`、`active`、`retired`、`discarded`。
- `query_view_member` 保存 `view_key`、`ordinal`、`row_key`；主键 `(view_key, ordinal)` 负责窗口和行范围，唯一索引 `(view_key, row_key)` 负责行索引与锚点反查。窗口始终按 `ordinal >= start` 加 `LIMIT` 读取，不使用滚动 `OFFSET`；锚点反查后减去 offset，锚点不存在时回退 `window_start`。页面行身份仍由文件路径与页码重建。
- `query_view_state` 单例行保存活动视图、候选视图和递增序号，保证最多一个活动视图与一个未发布候选。
- schema 校验要求三张视图表、列集合、两个唯一索引和单例状态行齐全；缺失或版本不符按 `file.invalid_structure` 拒绝。

**生命周期与行为：**

- `begin_list_view` 先归一化筛选、计算预期行数并建立键集游标，再创建候选；`append_batch` 按批写入成员并在短事务内推进候选行数。候选未发布时窗口、行范围和行索引一律返回空身份，旧活动视图继续服务。
- 发布前在事务外校验成员总数、`0…N-1` 连续序号、行身份唯一性和当前筛选行数；短事务只退役旧活动视图、激活候选并切换状态指针；发布后旧 `view_id` 立即返回空身份。首个视图发布改动 `2` 行，替换视图改动 `3` 行，成员表没有 UPDATE/DELETE。
- 内容与评估增量只更新行事实、结果、警告/术语证据和筛选计数，保留活动视图成员与顺序；页面内容更新同样保留成员。页面删除在活动视图内剪除成员、重排 ordinal、更新 `row_count`，并删除行事实及其结果/警告/术语证据，不暴露中间缺口。
- 文件结构变化或完整代切换由 `invalidate_active_view` 处理：退役活动视图并丢弃同一代未发布候选；迟到的追加和发布按 `proofreading_query_adapter_view_candidate_not_current` 失败。候选必须属于当前代且仍是当前候选。
- `collect_view` 只回收 `retired`/`discarded` 视图，按批删除成员，最后一批后移除视图元数据；活动视图和候选视图拒绝回收，未知视图返回空结果。
- 适配器测试 `12` → `15` 项；新增覆盖窗口/行范围/行索引/锚点、候选分批不可见与短事务发布、取消/迟到、内容与页面增量、页面删除重编号、结构失效、分批回收和 schema 生命周期守卫。`4` 文件 `48` 项定向回归、`typecheck`/`lint`/`check`/格式化检查通过；窗口查询计划不出现 `SCAN query_view_member` 或 `TEMP B-TREE`。

**两代磁盘校准（Q0d `917,793` 行，测试自有 SQLite）：**

两代各 `46` 批（`45 × 20,000 + 17,793`），每代提交后构建并发布一个覆盖全部行的自然序视图；每个视图同样 `46` 批。输入哈希与 Q4a 一致。

|边界|主库|WAL|SHM|
|---|---:|---:|---:|
|单代提交（尚无视图）|`159,670,272`|`8,240,032`|`32,768`|
|两代行提交（第一代视图已发布）|`374,222,848`|`8,240,032`|`32,768`|
|两代视图发布后（未 checkpoint）|`421,675,008`|`8,240,032`|`32,768`|
|`checkpoint(TRUNCATE)` 后（两代视图高水位）|`422,555,648`|`0`|`32,768`|
|回收第一代旧视图后|`422,555,648`|`4,437,272`|`32,768`|
|再次 `checkpoint(TRUNCATE)` 后|`422,555,648`|`0`|`32,768`|
|`close()` 后|`422,555,648`|`0`|`0`|

- **上限候选（未冻结）：** 冻结公式 `422,555,648 + 67,108,864 + 32,768 = 489,697,280` 字节 ≈ `467.01 MiB`，`ceil_to_64MiB` 后为 **`512 MiB`**；实测 WAL 口径 `422,555,648 + 8,240,032 + 32,768 = 430,828,448` 字节 ≈ `410.87 MiB`，取整 **`448 MiB`**。WAL 高水位 `8,240,032` 出现在第一代第 `30` 批，SHM 高水位 `32,768`。
- **提交写入形态：** 两代 `commit` 各只改动 `1` 行（`query_generation` 完整标记），`query_row` 更新为 `0`，提交前后 WAL 均为 `8,240,032`。
- **视图磁盘：** 两代视图对象合计 `86,908,928` 字节 ≈ `82.88 MiB`；`query_view_member` 表加两个索引 `86,896,640` 字节，单代约 `41.44 MiB`，约占两代主库高水位 `20.6%`。相较 Q4a 两代主库高水位 `335,642,624` 字节，本轮增量 `86,913,024` 字节 ≈ `82.89 MiB`，与 `dbstat` 视图对象合计基本一致。
- **发布成本：** 首个视图发布耗时 `3,881 ms`，替换视图 `1,702 ms`；耗时包含发布前的 `O(N)` 成员与行数校验，只证明短事务写入形态，不作为性能结论。
- **回收：** 第一代旧视图 `917,793` 个成员按 `20,000` 一批删除，主库仍为 `422,555,648` 字节；`freelist_count = 10,232` 页（约 `39.97 MiB`），`auto_vacuum` 未启用，回收不缩小文件。磁盘预算必须按两代行 + 两代视图的文件高水位计算。
- `PRAGMA integrity_check = ok`；全部 `917,793` 个公开身份的自然序与源导出顺序一致；抽查 `item_id 1/6/289/643` 与源一致。

**证据：** `C:\Users\bennyli\AppData\Local\Temp\opencode\lg-memory-query-q4b-view-calibration-20261114-01`（`summary.json`、`readings.jsonl`、`calibration.test.ts.txt`、`console.txt`、`README.md`）。`summary.json` SHA-256 `FC88B0EF97D2107B8A88B0310AD51869C1842086AA6F828F85415729010C43E3`，`readings.jsonl` `828DB6801DFDA0C0C087423CA8DAE2F8661E5AC175FB50506D9F4F21D11B3EFA`，`calibration.test.ts.txt` `96C0B17A6870DFA47FF19797C3175FD57F71EED44EEF9D5CEA8F3D731341A561`，`console.txt` `2C5DB69C971350B2E9F45B2A2B4C6E1324B149BB477146014307E3D96303B5ED`。校准测试运行后已从仓库移除；`console.txt` 只保留运行器状态，逐批读数以 `readings.jsonl` 为准。

**边界：** schema v2 最终列/索引集合仍未冻结；磁盘上限已于 2026-11-14 冻结为 `768 MiB`，`Q3` v1 `448 MiB` 保留为历史基准，本轮 `512 MiB`（冻结公式）与 `448 MiB`（实测 WAL）只是 Q4b 中间候选。校准早于最后的候选失效与代身份守卫，但后者不改变表结构、成员写入或发布事务改动行数，并由上述 `15` 项测试覆盖。`Q4c` 文字搜索/正文排序已在测试自有 SQLite 实现并完成 TEMP/大样本校准，随后又以两代 + 两视图 + TEMP 组合校准确认含 TEMP 的上限候选，见「Q4c 文本搜索与正文排序实现」「Q4c 大样本 TEMP 校准」与「Q4c 两代 + 两视图 + 全量正文排序组合校准」；`Q4d` 生产接线已实现，生产查询路径不再引用 reader，见「Q4d 生产接线实现」。

#### Q4c 文本搜索与正文排序实现（2026-11-14，已授权并执行）

**范围：** 只改测试自有 SQLite 的 `proofreading-query-adapter.ts` 与其测试；不接生产 reader、不改 `ItemCache`、不构建/启动应用、不跑性能/真实模型/远端。schema 版本仍为 `2`，没有新增持久表或索引；排序运行表只存在于 SQLite TEMP，连接设置 `PRAGMA temp_store=FILE`，每个候选使用独立的 `query_text_sort_run_<view_key>` 表。

**语义与结构：**

- 列表/视图查询新增可选 `search`（`keywords`、`scope`、`is_regex`、`case_sensitive`）和可选 `abort_signal`；正文搜索/排序由可选的 `text_source` + `text_identity` 读取条目正文，页面搜索由可选的 `page_text_source` 读取已翻译页面 markdown。缺条目正文源时活动搜索或 `src`/`dst` 排序在开始候选前失败；页面搜索在遇到页面行时要求页面正文源。正文源对当前身份返回 `null`（修订不一致）时拒绝续读；非法正则保持非过滤，并通过窗口的 `invalid_regex_message` 返回诊断。
- 搜索复用 `create_text_keywords_matcher` 与 `read_item_source_text_parts`/`read_item_translation_text_parts`：原文范围匹配 `src` 与 `name_src`，译文范围匹配 `dst` 与 `name_dst`，全部范围取并集；页面仅在非 `src` 范围匹配已翻译正文。`src`/`dst` 排序复用 `compare_proofreading_text`（`Intl.Collator("zh-Hans-CN")`），同值继续按工程文件顺序、行号/页码、行类型和稳定键兜底；页面原文排序文本为补零页码，页面译文为空串。
- 搜索与文件/状态/自然序排序组合时沿用 Q4b 的键集游标逐批缩小候选，只把命中行写入成员；批次返回已扫描行数，零命中批次不会提前结束。正文排序先把筛选后的行按有界块写入 TEMP 运行表，每块不超过 `chunk_rows`、每轮扫描不超过 `scan_budget_rows`，再按 `merge_fan_in` 多轮归并，最后把有序行写入视图成员；运行表与成员写入均为短事务，滚动窗口仍只按 `view_id + ordinal` 读取。
- 机制候选上限为 `chunk_rows = 256`、`merge_fan_in = 8`、`scan_budget_rows = 1024`、`max_workspace_rows = 250,000`、`max_workspace_chars = 64 Mi` 字符；行数和字符数只统计本次排序工作区，不是 SQLite 文件字节数。归并写入前按“现有工作区 + 源运行行/字符”校验重叠峰值；超限丢弃候选并清理缓冲、运行表和临时表。默认行上限小于 Q0d `917,793` 行，因此大样本必须另行授权并校准，不能直接套用默认值。
- 候选持有开始时的 `data_version`；条目增量、页面增量或页面删除推进版本后，后续扫描/归并和发布都会拒绝混修订。内容变化、取消、非法状态或超限都会丢弃候选且不替换活动视图；取消可在开始、构建中和发布前生效。发布、取消、失效和回收都会删除对应 TEMP 表，新候选开始前清理遗留运行表。

**验证：**

- 适配器测试 `15` → `23` 项，新增覆盖普通文本/正则/大小写、原文/译文/姓名/页面范围、非法正则、`src`/`dst` 升降序与自然序兜底、搜索与正文排序组合、分块运行表多轮归并（含扫描批大于 `chunk_rows` 时仍按块截断）、单条超长输入、工作区行峰值、取消（开始时、构建中、发布前）、内容变化、正文缺源（修订不一致）、迟到发布和缺正文端口。
- `4` 文件 `56` 项定向回归、`typecheck`/`lint`/`check`/格式化检查通过。测试同时断言独立预期和 reader 对照；文本排序固定预期不依赖被测 SQL 生成或适配器自身输出。

**未决与边界：**

- TEMP 文件峰值已在 Q0d 全量校准中实测，组合校准进一步测得两代 + 两完整视图 + 全量排序 TEMP 的同点合计 `690,705,872` 字节，见「Q4c 大样本 TEMP 校准」与「Q4c 两代 + 两视图 + 全量正文排序组合校准」；工作区上限仍是机制候选，不代表生产预算。把 TEMP 峰值计入后，`Q4b` 的 `512 MiB`/`448 MiB` 候选升为 `768 MiB`（冻结公式含 TEMP）与 `704 MiB`（实测 WAL 含 TEMP），组合校准确认两者均未低估该结构，schema v2 上限已于 2026-11-14 冻结为 `768 MiB`。
- 本轮未使用 worker，正文通过进程内窄源端口读取；`Q4d` 若改为 worker 传输，必须重新验证输入/输出拷贝峰值、取消和并发，不能沿用本轮内存结论。
- 条目正文源、页面正文源与 `text_identity` 由调用方拥有；适配器的 `data_version` 只覆盖自身条目/页面增量入口。`Q4d` 必须在源修订前进时同步身份或重建适配器，并保证正文可见性与增量通知次序，否则只能依赖源端口按身份返回 `null`，页面正文没有等价身份守卫。
- `Q4d` 生产接线已实现并通过定向验证；共享 reader 仅保留为测试 oracle，生产查询路径不再持有常驻评估 Map、`item_by_id`、`natural_row_ids` 或视图数组。性能、正式验收、构建/应用运行仍未开始。schema v2 上限已冻结为 `768 MiB`；`Q3` v1 `448 MiB` 保留为机制阶段历史基准。

#### Q4c 大样本 TEMP 校准（2026-11-14，已授权并执行）

**范围：** 在测试自有 SQLite 上把 Q0d 冷 T2 的 `917,793` 行导出写成一代 schema v2。输入 `items/entries.jsonl` SHA-256 `299F4F53F3F2B2EA2E51A95ADCE9A897170EDAB119C38F8D316453244D00874C`、`project_meta.json` `BCFC8F1563448AD99F6F0789AFD58DD72CB9322F975B10E38DC7E8751049FE0F`，与 Q4a/Q4b 一致。只读 Q0d 导出，不读写 `.lg`、不接生产 reader、不改 `ItemCache`、不构建/启动应用、不跑性能/真实模型/远端。为把 TEMP 文件纳入磁盘证据，连接显式设置 `PRAGMA temp_store_directory` 指向证据目录下的 `temp/`；测试生成的 `temp-monitor.mjs` 在 worker 中每 `10ms` 统计目录文件总字节，持久高水位另在每次发布后与关闭前直接读取目录。

**输入与配置：**

- 输入统计：`917,793` 行，`item_id`/`row_number` 顺序错误 `0`；`src` 字符 `20,009,395`、`dst` 字符 `15,926,060`、最长 `src` `542`、最长 `dst` `411`、空原文 `458,984`；状态 `PROCESSED = 454,337`、`RULE_SKIPPED = 459,645`、`DUPLICATED = 3,809`、`LANGUAGE_SKIPPED = 2`；`魔女` 原文/姓名命中 `14,724` 行。
- 默认筛选只选常用结果组，首次运行只得到 `454,337` 行；失败读数保留在 `attempt-01-filtered-454337/`。正式运行显式传入本代全部 `outcome` 码（`NO_WARNING`、`RULE_SKIPPED`、`DUPLICATED`、`LANGUAGE_SKIPPED`），覆盖全部 `917,793` 行。
- 机制配置：`chunk_rows = 256`、`merge_fan_in = 8`、`scan_budget_rows = 1024`、默认 `max_workspace_chars = 67,108,864`；`max_workspace_rows` 显式提高到 `2,000,000`。`1,000,000` 行上限在归并时失败，失败读数保留在 `attempt-02-all-outcomes-1m/`。

**结果：**

|操作|行数|耗时|TEMP 目录高水位|峰值来源|
|---|---:|---:|---:|---|
|导入并提交|`917,793`|`23,519 ms`（提交 `1,039 ms`）|—|—|
|全量 `src` 升序|`917,793`|`623,181 ms`|`267,981,932` 字节（`255.57 MiB`）|`10ms` 采样瞬时|
|全量 `dst` 降序|`917,793`|`408,494 ms`|`261,784,888` 字节（`249.66 MiB`）|`10ms` 采样瞬时|
|原文搜索 `魔女`|`14,724`|`5,675 ms`|`189,919,232` 字节（`181.12 MiB`）|前序排序持久高水位|
|搜索 + `src` 升序|`14,724`|`4,965 ms`|`192,238,504` 字节（`183.33 MiB`）|`10ms` 采样瞬时|
|合计|—|`1,100,656 ms`|—|—|

- **验证：** 两个全量视图、搜索视图与组合视图的全部成员都逐项对照独立预期，`0` 不匹配；每个视图校验首/中/末 `20` 行窗口与 `resolve_row_index` 的首、次、中、末样本；`PRAGMA integrity_check = ok`。
- **TEMP 持久高水位：** 四次发布全部完成后、关闭前目录仍有 `189,919,232` 字节（`181.12 MiB`），主要文件来自 `src` 排序。`DROP TABLE` 与 `VACUUM temp` 不缩小已分配的 `etilqs_*` 文件，必须按连接生命周期内的高水位计入磁盘预算；`close()` 后 TEMP 文件全部删除。
- **归并分析：** `917,793` 行按 `chunk_rows = 256` 生成 `3,586` 个运行文件；三级归并 `3,586 → 449 → 57 → 8`，最终 `7 × 131,072 + 289` 行，单组最大 `131,072` 行。第三级归并时“输出工作区 + 8 个源运行”同时存在，所需最低行上限为 `917,793 + 131,072 = 1,048,865`；因此 `1,000,000` 不足，`2,000,000` 可接受。默认 `250,000` 行不能覆盖该样本，工作区行预算必须按归并重叠而不是输入行数计算。**该三级归并是均衡层级估算，已由组合校准更正：适配器实际按 FIFO 队列归并，`512` 次归并组的最大组为 `786,721` 行，最低工作区行数为 `1,704,514`；`1,000,000` 仍不足、`2,000,000` 仍可通过。** 更正依据见「Q4c 两代 + 两视图 + 全量正文排序组合校准」与证据根 `...lg-memory-query-q4c-two-generation-calibration-20261114-01` 的 `merge-analysis.json`。
- **磁盘：** 校准库 checkpoint 后主库 `247,644,160` 字节、`freelist_count = 0`；结构是一代行 + 四个视图（两个 `917,793` 行、两个 `14,724` 行），不能直接与 Q4b 的“两代行 + 两代完整视图”高水位配对。
- **上限候选（未冻结）：** 沿用 Q4b 冻结公式 `422,555,648 + 67,108,864 + 32,768 + 267,981,932 = 757,679,212` 字节 ≈ `722.58 MiB`，`ceil_to_64MiB` 后为 **`768 MiB`**；实测 WAL 口径 `422,555,648 + 8,240,032 + 32,768 + 267,981,932 = 698,810,380` 字节 ≈ `666.44 MiB`，取整 **`704 MiB`**。这是把 Q4c TEMP 峰值复合到 Q4b 两代主库高水位上的候选；随后的组合校准已在同一次运行中同时达到该结构并确认两个候选均未低估，见下一小节。Q4b 未含 TEMP 的 `512 MiB`/`448 MiB` 不变。

**证据：** `C:\Users\bennyli\AppData\Local\Temp\opencode\lg-memory-query-q4c-text-calibration-20261114-01`（`summary.json`、`readings.jsonl`、`calibration.test.ts.txt`、`temp-monitor.mjs`、`README.md`、`attempt-01-filtered-454337/`、`attempt-02-all-outcomes-1m/`）。`summary.json` SHA-256 `762D617332050B68A082A407E1C64D29F39B833255FBAEF953F23951FC2236A9`，`readings.jsonl` `B627A47F3E4E0F32F36B805F13457BC421317CE01126CCBBD02C8D46B9FACCB2`（`14` 行），`calibration.test.ts.txt` `4221D4A0A9693EB47B22FD5979ADABFFA9905BAD956645C1DB938CCC93B0996A`，`temp-monitor.mjs` `A217F4192030D775354B12CABB3262167AC40CD2AA4E188A32A53389515B545C`；两次失败归档的 `readings.jsonl` 分别为 `43A538B6C342DD81195162ADB7F5ABD85343FC08ACC11F030EBBF87CB5D32E27` 与 `E92B08A2D4AB979D68DE1AC12D1AEB8C745C2014A908C5050989E68DCBA823EF`。校准测试运行后已从仓库移除。

**边界：** TEMP 瞬时峰值用 worker 每 `10ms` 采样，持久高水位是精确读数；更短命的临时文件理论上可能漏采。Q4c 校准只有一代行、四个视图，不能替代两代行 + 两视图口径；后续组合校准已补测两代行 + 两完整视图 + 全量排序 TEMP 的单次同点合计，但第三个完整视图、两代同时导入、worker 正文传输、输入/输出拷贝、作业并发、生产接线与性能均未验证。schema v2 上限已冻结为 `768 MiB`；`Q3` v1 `448 MiB` 保留为机制阶段历史基准。

#### Q4c 两代 + 两视图 + 全量正文排序组合校准（2026-11-14，已授权并执行）

**范围：** 在测试自有 SQLite 的单次运行中同时建立两代 `917,793` 行、每代发布一个完整自然序视图（共 `1,835,586` 个成员），并在第二代上运行全量 `src` 升序正文排序；用 worker 每 `10ms` 同时采样主库、WAL、SHM 与专用 `PRAGMA temp_store_directory` 下的 TEMP 合计。输入 `items/entries.jsonl` SHA-256 `299F4F53F3F2B2EA2E51A95ADCE9A897170EDAB119C38F8D316453244D00874C`、`items/warnings.jsonl` `E8B2392EE6313FA34B6B03CFF85104ABFBB233F2C75B95586C1EE25BF5A5F467`、`project_meta.json` `BCFC8F1563448AD99F6F0789AFD58DD72CB9322F975B10E38DC7E8751049FE0F`，与 Q4b/Q4c 一致。只读 Q0d 导出，不接生产 reader、不改 `ItemCache`、不构建/启动应用、不跑性能/真实模型/远端。排序候选在第一次写入第三个视图成员时立即取消，避免把第三个完整视图计入“两代行 + 两完整视图”口径。

**结果：**

|项|值|
|---|---:|
|两代提交|各改动 `1` 行，WAL 前后均 `8,240,032` 字节|
|两个自然序视图|各 `917,793` 行、`46` 批|
|两代两视图 checkpoint 主库|`422,547,456` 字节（比 Q4b 少 `8,192` 字节，差值为未建探针表）|
|全量 `src` 扫描|`917,793` 行 / `897` 次 / `14,645 ms`|
|归并组|`512` 次 / `3,502,947` 行输出|
|排序到首个视图成员|`85,579 ms`|
|首个成员|`row_key = 2`，与独立预期一致|
|TEMP 峰值|`268,113,256` 字节（`255.69 MiB`）|
|TEMP 持久高水位|`189,919,232` 字节（`181.12 MiB`）|
|组合监控样本|`5,118` 个（间隔 `10ms`）|
|组合合计峰值|`690,705,872` 字节（`658.71 MiB`）|

组合峰值构成为主库 `422,547,456` + WAL `12,392` + SHM `32,768` + TEMP `268,113,256`；全采样 WAL 最大为 `37,112` 字节，上限计算仍沿用 Q4b 的观测值 `8,240,032`。这是同一采样点的实测合计，闭合了 Q4b 主库与 Q4c TEMP 只能事后复合的缺口。`85,579 ms` 只覆盖扫描、全部归并组和首个成员写入，不包含把全部行写入视图及发布，不能与 Q4c 单代全量排序耗时直接比较，本轮不作为性能结论。

**上限计算（未冻结）：**

|口径|原始值|取整候选|
|---|---:|---:|
|冻结公式含 TEMP：`422,547,456 + 67,108,864 + 32,768 + 268,113,256`|`757,802,344` 字节（`722.70 MiB`）|**`768 MiB`**|
|实测 WAL 含 TEMP：`422,547,456 + 8,240,032 + 32,768 + 268,113,256`|`698,933,512` 字节（`666.55 MiB`）|**`704 MiB`**|
|同点实测合计|`690,705,872` 字节（`658.71 MiB`）|`704 MiB`|

`768 MiB` 保留 `64 MiB` WAL 预留；`704 MiB` 依赖 WAL 不超过 `8,240,032` 字节。同点实测合计低于 `704 MiB` 约 `45.29 MiB`。schema v2 上限已于 2026-11-14 冻结为 `768 MiB`；`Q3` v1 `448 MiB` 保留为机制阶段历史基准。

**归并队列修正：** 观测到 `512` 次归并组、`3,502,947` 行输出。适配器实际按 FIFO 队列每轮取队首 `8` 个运行、合并后追加队尾，而非均衡层级。确定性复算与观测一致：初始运行 `3,586` 个（`3,585 × 256 + 33`），最大组 `786,721` 行，最终运行 `[131,072, 786,721]`，最低工作区行数 `917,793 + 786,721 = 1,704,514`。Q4c 的均衡层级估算 `1,048,865` 偏低；`1,000,000` 仍不足、`2,000,000` 仍可通过，默认 `250,000` 无法覆盖该样本。

**验证：** 两代各 `917,793` 行、`917,976` 条结果；`source_blank = 458,984`；提交改动均为 `1` 行。两个视图成员合计 `1,835,586`；第一代视图在第二代发布后为 `retired`，第二代视图为 `active`；活动视图首/中/末 `10` 行窗口与 `resolve_row_index` 样本匹配，退役视图经第一代适配器读取返回空身份。`src` 升序首个成员与独立预期一致；取消后 `collect_view` 删除 `1` 个成员并移除候选元数据，成员总数回到 `1,835,586`。`PRAGMA integrity_check = ok`；关闭后 WAL/SHM 为 `0`，TEMP 目录为空；删除校准库后主库/WAL/SHM 均为 `0`。

**证据：** `C:\Users\bennyli\AppData\Local\Temp\opencode\lg-memory-query-q4c-two-generation-calibration-20261114-01`（`summary.json`、`readings.jsonl`、`calibration.test.ts.txt`、`combined-monitor.mjs`、`merge-analysis.mjs`、`merge-analysis.json`、`README.md`、`attempt-01-summary-after-close/`）。`summary.json` SHA-256 `AA4A3B24577A750E3C08C03CFCF239C5EC9F843462F9F4E3B590E590525C06D0`，`readings.jsonl` `1319A0479A0E649C7CD386FFF7C83B469C7D32F27E25B2C9E36802A609B85E9D`（`45` 行），`calibration.test.ts.txt` `E8FDB745F5FF4E63DF40D447D265435C942F1195253BBD78B4AEF6E4D7282B05`，`combined-monitor.mjs` `7AB8F3D8E417A1E578D487FC15B0E3A8DF30910A3AC9E7482BB16967B5EC9E31`，`merge-analysis.json` `77717D6AC7EB32D745F0122E7C009D0F2A87A66FA1F5F18B7099F0605F9064A9`，`merge-analysis.mjs` `4CD7700812F311D25040B0129BEDA38D85032859FEC66F3B91D7457BE387A754`，`vitest.log` `C2BD16223AC097A54D2C6962D3D0029FA50124C3AA6BCF9E537CEABEA9E246FE`。第一次运行完成全部测量，但在 `db.close()` 后构造 `summary.json` 时读取视图状态失败；该次读数归档在 `attempt-01-summary-after-close/`（`readings.jsonl` `4A62B8A5EC91809F17D9D8D9ECC730EF77BB9E8CDECF9F044B02F88EAC001276`，`vitest.log` `D460FFF11449C77055853082FF1AEFBD53246AB91A68F7188F72197A2255EB15`），正式证据以本次 `summary.json` / `readings.jsonl` 为准。校准测试运行后已从仓库移除。

**边界：** 只覆盖“两代行 + 两完整视图 + 一个全量排序候选”的单次结构；第三个视图在首个成员处取消，因此没有“三个完整视图 + TEMP”场景。未覆盖两代同时导入、并发作业、worker 正文传输、输入/输出拷贝或多会话聚合。TEMP 采样间隔 `10ms`，更短命文件理论上可能漏采；持久高水位与关闭清理是精确读数。未接生产 reader、未改 `ItemCache`、未构建/启动应用、未跑性能/真实模型/远端；未暂存、提交或推送。

#### Q4d 生产接线实现（2026-11-14，已授权并执行）

**范围与落点：**

- 新增 `src/shared/proofreading/proofreading-query-port.ts`，定义 `ProofreadingQueryPort` 与全量候选发布句柄；`ProofreadingCache` 只依赖该端口，测试注入 reader 端口、生产注入 SQLite 会话，两条路径不并存。
- 新增 `src/backend/database/proofreading-query-session.ts`：拥有单个 `node:sqlite` 连接、活动/候选两代适配器、页面状态与正文投影、会话目录和磁盘上限；建库、同步、增量、视图、上下文、warning/面板查询均返回共享 reader 的公开形状。
- `ProofreadingCache` 改为按需创建生产端口：并发创建合并为一次、清理后迟到的会话立即关闭、`dispose()` 等待目录删除；存储致命错误按身份允许一次自动重建，再次失败保留原错误并停止自动重试，直到身份变化或显式清理。
- `CacheManager` 注入 `ProofreadingTextSource` 和 `ProofreadingQuerySession.create` 工厂；无会话根时使用 `:memory:`，测试不写盘。`BackendServices` 传入 `AppPathService.get_query_cache_root_dir()` 并在关闭阶段等待 `cache_manager.dispose()`。
- `AppPathService` 新增 `<data_root>/query-cache` 会话父目录。会话目录为独占的 `session-<pid>-<uuid>`；创建前回收已退出进程的残留目录，不删除存活进程、其他实例或非会话目录。
- 适配器新增文件/页面独立同步、上下文读取、页面复制/删除、代读取/删除、正文身份更新和退役视图身份读取；全量重建候选沿用当前文件列表，并补齐旧代仍有行的条目和页面路径，避免同一工程重建时因已移除文件抛出未声明路径。
- 新视图发布后旧活动视图立即退役，会话按批回收其成员；文件结构变化撤销活动视图并回收，页面同步只剪除删除页并重排成员序号。生产查询路径不再引用 `createProofreadingReader`；`item_by_id`、`natural_row_ids` 和视图数组仅保留在共享 reader 中作为测试 oracle，不在生产会话内持有。

**生命周期、错误与资源回收：**

- 生产磁盘上限为冻结的 `768 MiB`（`805,306,368` 字节），计入主库、WAL、SHM 和会话 TEMP；每次全量提交、批次追加、文件/页面同步、增量、列表发布后检查。超限先 checkpoint 复读，仍超限则关闭连接、删除本会话目录并报 `file.io_failed`，由上层标记不可用。
- 错误映射沿用 Q3 冻结口径：IO/FULL/CANTOPEN/READONLY/PERM → `file.io_failed`；NOTADB/CORRUPT → `file.invalid_structure`；BUSY/LOCKED → `database.busy`；其余保留 `database_error` 上下文。会话在存储致命错误后 `is_available()` 返回 `false`。
- 全量候选在 `commit` 前不可见；提交失败或取消只丢弃候选代，不撤销仍可服务的活动代。文件结构变化和完整代切换使旧视图失效；页面内容更新保留视图，页面删除剪除成员。同步、增量或视图查询等待期间源修订前进时，`ProofreadingCache` 以 `stale_proofreading_sync` 拒绝旧结果。
- `clearProject()`、会话创建失败、查询失败后清理、组合根关闭均释放生产端口并等待目录删除；固定测试 reader 不随生产故障回收。

**验证：**

- `npm run typecheck`、`npm run lint`、`npm run check` 通过；本任务文件格式化检查通过。
- `6` 文件 `86` 项定向回归通过：`proofreading-query-adapter` `25` 项、`proofreading-query-session` `6` 项、`proofreading-cache` `31` 项，以及 `cache-manager`、`app-path-service`、`backend-services` 覆盖生产组合与关闭清理。
- 会话测试覆盖独占目录创建/删除、内存模式、全量发布后文件/页面独立同步、条目增量保留视图、页面删除剪除、磁盘超限关闭删库、已退出进程残留回收、同一工程重建补齐已移除文件路径、连续列表查询回收退役视图成员。
- 缓存测试覆盖固定 reader 行为门、生产工厂一次性恢复尝试、并发创建合并、清理后迟到会话、查询身份复核和现有列表/警告/上下文/面板语义；`cache-manager` 使用真实 `ComputeWorkerClient` 与 `:memory:` 会话串联组合根。

**边界：**

- 未构建或启动应用，未跑性能、真实模型或远端；未暂存、提交或推送。
- 大选择、warning 导出和 `items_by_row_ids` 的完整数组响应峰值、PDF 页面 Map/正文预算、worker 正文传输与并发会话聚合仍未实测；这些属于 `Q4d` 验证矩阵和后续性能/验收工作，不因接线通过而视为已满足。
- `Q4d` 不改 `Q3` v1 `448 MiB` 校准证据，不撤 `ItemCache`；schema v2 具体列/索引集合仍为候选。共享 reader 保留为 oracle 是行为门需要，不是生产双路径。

### Q5 — 迁移其余消费者，最后撤掉全量正文缓存

此阶段按依赖拆分审阅，不能为了快点删除 `ItemCache` 跳过消费者。

|子步骤|范围与正确性责任|
|---|---|
|Q5a 统计与工作台|SQL 聚合替代完整条目分组；复用当前完成率、跳过与 PDF 计数口径，包含零条目资产|
|Q5b 写入范围|事务内按真实重复身份读取目标及同组成员，替代 `readItemWriteScope`；哈希只作候选，必须精确比较防碰撞；不因缓存撤除而全表回读|
|Q5c 工作区|流式读取既定顺序、写入 entries/extra/warnings；快照指纹、预演冲突、计数和失败清理不变。处理完整条目和宽警告出口是新设计，不自动恢复旧 P2 实现|
|Q5d 质量统计|分批准备文本组、累计计数与样例，保证原 `reference_mappings`、规则父项及增量失效语义；不再生成完整 worker 输入|
|Q5e 批量规划|迁移任务目标准备、进度、token 计数、上下文和 planning worker 输入。目标与配置仍按任务启动快照固定，不能改为读到一半采用新译文或漏掉跨批上下文；用本地确定性桩验证，无真实模型|
|Q5f 加载与提交|改写 `ProjectDataSnapshot.items`、完整提交载荷、打开期预过滤与重复协调；安装会话和公开通知只能发生在事实提交及必要运行态准备成功后|
|Q5g 远端按资产读取|按 `file_path` 读取单个资产的条目，替代两个远端服务的全量读取后过滤；只缩小 JS 返回集合，不承诺固定行数或字节上限|

所有读口明确为窗口、按身份、按资产范围、有界扫描或聚合；`Q5g` 的资产范围只缩小单个文件的返回集合，不是固定内存预算。同步调用转异步时检查 API、bootstrap、任务与前端直接消费者的迟到响应和错误恢复。大范围导入/导出本身可处理 `O(N)` 数据，但必须披露是否仍有全量瞬态对象，不能把加载期问题藏到任务启动。

**交付/门：** 对照 `Q0a` 清单重查所有 `readItems` / `get_all_items` / 提交事件和任务规划路径，逐项解释剩余全量读取，尤其区分工作区导出、译文生成、远程资产处理及一次性迁移。确认不会因查询、保存或统计重新建立完整正文 `Map`；保留的全量瞬态路径须说明触发条件、峰值风险和是否影响本次目标，不自动扩大为远端实测或迁移重写。只有对应替代路径通过行为与产品验证，才删除原全量缓存与失效抽象。只撤正文条目缓存，不顺手删除小型文件/规则/提示词缓存或尚未评估的独立组件。

#### Q5a 统计与工作台实现（2026-11-15）

**范围与落点：**

- `ProjectDatabaseAccess` 新增 `read_item_status_counts()`，以 `GROUP BY file_path, status` 返回每文件状态计数，不解析或复制完整条目；`ProjectDatabase` 暴露同名只读入口。
- `shared/project-translation-stats.ts` 抽出 `ProjectTranslationStatusCounts`、状态分类、计数并入/合并和 `build_project_translation_stats_from_counts()`；逐条统计与 SQL 分组共用同一分类，完成率、跳过、失败和待处理口径不变。
- `ProjectSummaryService` 改为依赖 `ProjectDatabase`；工作台在一次 `database.read` 内读取资产顺序、PDF 摘要、状态计数和 section revisions，按资产左连接生成 entries，零条目资产保留；工程统计汇总全部文件桶（含空 `file_path`）。
- `read()` / `read_translation_stats()` 改为异步；API、CLI 与测试调用点均已等待。`QualityRuleStatisticsCache` 归 `Q5d`，`ItemCache` 保留至 `Q5f`。

**验证：**

- `npm run typecheck`、`npm run lint`、`npm run check`、本任务文件格式化检查通过。
- `6` 文件 `173` 项定向测试通过：`project-translation-stats`、`project-database-access`、`project-summary-service`、`project-content-service`、Agent workspace service 与 `api-routes`。
- 覆盖每文件状态聚合、空路径与未匹配资产、零条目文本资产、PDF 原页计数、工程统计与工作台口径分离，以及提交后 summary 从数据库读取新事实。

**边界：**

- 未构建或启动应用，未跑性能、真实模型或远端；未暂存、提交或推送。
- 工作台刷新改为 SQL 聚合，`read_item_status_counts()` 会扫描 `items.data` 的 `file_path`/`status`；大样本延迟与并发会话影响未实测，属于后续性能验证。
- 不撤 `ItemCache`，不迁移质量统计、写入范围、工作区、批量规划或加载提交路径。

#### Q5b 写入范围实现（2026-11-15）

**存储裁决与依据：**

- 采用协调状态范围表 `item_duplicate_scope(item_id INTEGER PRIMARY KEY, hash BLOB NOT NULL)` 和 `idx_item_duplicate_scope_hash`，只保存 `NONE`、`DUPLICATED`、`PROCESSED`、`ERROR` 成员。三者对比证据见 `lg-memory-query-q5b-backfill-calibration-20261115-01`：C 回填约 `17.6 s`、WAL 高水位 `38,303,672` 字节、主库增量 `38,027,264` 字节；B 为 `27.3 s` / `76,644,392` 字节 / `76,144,640` 字节；A 为 `75.6 s` / `418,979,312` 字节 / `88,166,400` 字节。
- C 表内 `458,146` 行、`418,172` 个不同哈希、最大协调组 `1,874` 行；Q0d 的 `458,898` 行空正文 `RULE_SKIPPED` 组不进入范围表，候选查询不再读取该组。基线为 `347,926,528` 字节、`917,793` 行、`SHA-256 65B613AF15F7AE8246877DD47E0EA418170D3AA2D392B481124E46029C6C5769`。
- 哈希固定为 SHA-256；SQLite 3.50.4 无 `sha3`。哈希只用于候选索引，命中后始终比较 `build_project_item_duplicate_key()` 的完整键。

**实现落点：**

- `project-schema-migration` 幂等创建范围表和哈希索引；写回迁移 `project-item-duplicate-scope` 追加在 `renpy-rpy-file-type` 之后，在同一事务内删除索引、清空范围表、按最终 item 事实插入协调成员并重建索引。损坏 JSON 跳过并保留原文，非协调状态不进入范围表。
- `ProjectDatabaseAccess.read_item_write_scope()` 在事务快照内先按主键读取显式目标，再按哈希读取候选，最后按完整重复身份和协调状态过滤；显式目标无论状态都保留，结果按持久 id 升序，`file_type` 继续由 assets 补齐。`read_items_by_ids()` 与全量读取共享同一资产格式映射。
- 写入维护集中在 `create_item_duplicate_scope_writer()`：`set_items` 重建范围成员；`patch_item_translation_fields` 在状态进入或离开协调集合时增删成员；`write_item_migration` 只在数据实际写回后维护，且范围写入失败不会被逐行容错吞掉。
- `ProjectWriteStore` 的写入范围改为 `read_item_write_scope()`，不再按 items revision 选择缓存或全表回退；`ItemCache` 与构造参数保留到 `Q5f`，当前构造参数只维持调用方契约。

**验证：**

- `npm run typecheck`、`npm run lint`、`npm run check`、本任务文件格式化检查通过。
- `5` 文件 `71` 项定向测试通过：`project-database-access`、`project-write-store`、`database-migrations`、`item-migration`、`item-cache`。
- 覆盖范围表 schema 与迁移顺序、损坏 JSON 跳过、状态进入/离开协调集合、身份变化后的哈希更新、显式非协调目标、同组非协调成员排除、哈希碰撞与过期范围行的读取侧过滤、升序与去重，以及局部范围规划与全量重复协调的等价矩阵。

**边界：**

- 未构建或启动应用，未跑性能、真实模型或远端；未暂存、提交或推送。
- 首次打开旧工程的迁移耗时、`set_items` 重建范围表和单条状态写入的额外主键操作只在测试自有 SQLite 副本上量过，未接产品进程或真实磁盘并发。
- 范围表是数据库派生事实，依赖应用内所有身份/状态写入口维护；直接执行 SQL 改写 items 的测试或外部工具不会自动同步。
- 不撤 `ItemCache`，不迁移工作区、质量统计、批量规划或加载提交路径；`Q3` v1 `448 MiB` 与 schema v2 上限均未改写。

#### Q5c 工作区快照实现（2026-11-16）

**范围与落点：**

- `ProjectDatabaseAccess.iterate_items_in_asset_order()` 按 `assets.sort_order, assets.id` 生成文件序，未知 `file_path` 归入文件序 `0`；同文件按 `row`（兼容 `row_number`）与持久 `id` 升序流式返回。`ProjectDatabase.read_items_in_asset_order()` 在连接作用域内消费，回调结束才关闭连接。
- `AgentWorkspaceService.create_snapshot_locked()` 不再读取完整 `ItemCache`。warning 以 `1000` 条为页写入暂存文件，先于条目流完成，避免 warning 补读 PDF 页面与条目连接互等；条目与 `extra_field` 由同一次数据库流同时写入 `items/entries.jsonl` 和 `items/extra.jsonl`，计数取自实际流出行数。
- 快照先写入 `.snapshot-staging`，全部写入和最终 freshness 复核通过后才替换固定发布目标。条目顺序、指纹、`project_meta` 计数、quality/prompt/pages/warnings 投影和空 change 文件保持不变；`sources`、`work`、`source_issues` 不参与替换。
- 替换开始前的失败保留旧快照并清理暂存目录；替换中途失败清空快照，避免发布新旧混合结果。`normalize_workspace_rejections()` 在漂移时仍按原逻辑瞬态读取 `items/entries.jsonl`。
- 预演条目事实改用 `ProjectDatabase.read_item_write_scope()`，只读取显式目标及同组协调成员；没有条目意图时跳过数据库读取。工作区缓存依赖收窄为 files/quality/prompts/languages/snapshot，`ItemCache`、构造参数与公开写入口保留到 `Q5f`。

**验证：**

- `npm run typecheck`、`npm run lint`、`npm run check`、本任务文件格式化检查通过。
- `2` 文件 `89` 项定向测试通过：Agent workspace service 与 `project-database-access`。
- 覆盖 warning 分页顺序与总计数、分页总数漂移、warning 分页先于条目流、预演重复组范围、写盘失败保留旧快照、替换中途失败清空、资产同级与未知路径排序、行号兼容和 id 稳定次序。

**边界：**

- 未构建或启动应用，未跑性能、真实模型或远端；未暂存、提交或推送。
- 完整快照导出仍会扫描一次 `items.data`，warning 每页查询会重新统计总数；大样本延迟、暂存目录额外磁盘占用与并发会话影响未实测。
- 不撤 `ItemCache`、`CacheManager.readItemWriteScope`、`ItemCache.readWriteScope` 或 `ProjectWriteStore` 缓存构造参数；`Q3` v1 `448 MiB` 与 schema v2 上限均未改写。

#### Q5d 质量统计分批实现（2026-11-16）

**范围与落点：**

- `ProjectDatabaseAccess.read_items_window()` 按 `WHERE id > ? ORDER BY id LIMIT ?` 读取有界窗口；`max_items` 与保守 `data` 字符字节预算共同截断，单条超预算仍独占一批，`next_item_id` 不跳过条目。`ProjectDatabase` 同名入口在连接作用域内关闭，`CacheManager.readItemWindow()` 只向统计缓存暴露游标窗口。
- `quality-statistics-input` 拆为 `prepare_quality_statistics_rules()` 与 `prepare_quality_statistics_text_groups()`；规则归一和真实正则校验每次任务执行一次，文本组按窗口准备，行/字段拆分、`matching_texts` 与 `reference_mappings` 保持原样。
- `run_quality_statistics_task_sync()` 新增 `item_index_offset`，example 评分与索引使用全量 item 位置；worker 增加 `example_item_indexes_by_entry_id`，与原 `examples_by_entry_id` 一一对应，并只格式化当前窗口。
- `QualityRuleStatisticsCache` 不再读取 `ItemCache` 或构造完整 worker 输入；每个窗口单独调用无状态 worker，hits 相加，example 候选按共享固定二槽规则合并后按全量 item 顺序输出。父项缺失时随首批计算，零条目工程执行一次纯规则任务，已有父项跨 item 变更复用。
- 每次尝试在窗口读取前后和 worker 结果吸收后核对 `projectPath`、`items`、`quality` 修订；漂移丢弃整次尝试并从新修订重算，最多 `3` 次，超限返回 `runtime.cancelled` 与 `quality_statistics_source_changed` 诊断。缓存命中仍不读取规则或条目；`applyChange()` 的全清与单域失效语义不变。

**验证：**

- `npm run typecheck`、`npm run lint`、`npm run check`、本任务文件格式化检查通过。
- `5` 文件 `51` 项定向测试通过：`quality-rule-statistics-cache`、`project-database-access`、`quality-statistics`、`quality-statistics-input`、`quality-rule-statistics-worker-task`；另有 `5` 文件 `26` 项相邻回归通过：`cache-manager`、`quality-statistics-service`、compute worker client/entry/integration。
- 覆盖 DB 窗口的条目数与字节预算、游标连续和超长单条，多窗口与单批在 hits、examples、父项上的等价，偏移评分与候选合并顺序，`text_preserve` 引用映射，零条目父项，items/quality 漂移重算，worker 结果漂移，三次上限取消，以及缓存命中零读取。

**边界：**

- 未构建或启动应用，未跑性能、真实模型或远端；提交按本轮授权执行，未推送。
- 每批仍按无状态 worker 任务重新编译规则；若大规则集成为瓶颈，再评估 `begin/batch/end` 作业协议，本轮不引入。
- `read_items_window()` 每窗口沿用条目回读补齐 `file_type`，大资产表的重复扫描未实测。
- 不撤 `ItemCache`、`CacheManager.readItemWriteScope`、`ItemCache.readWriteScope` 或 `ProjectWriteStore` 缓存构造参数；不改 `.lg` schema，`Q3` v1 `448 MiB` 与 schema v2 上限均未改写。

#### Q5e 批量规划快照实现（2026-11-16）

**范围与落点：**

- `ProjectDataReader.read_items_snapshot()` 在同一数据库读取作用域内按持久 `id` 游标循环调用 `read_items_window()`，逐窗口规范化后返回完整条目数组；调用方必须在该读取作用域内消费。
- `CacheManager.readTranslationItems()` 通过 `database.read()` 固定一次任务启动快照，预算沿用 `20_000` 条 / `16 MiB`，不读取也不克隆常驻 `ItemCache`。
- `BatchTranslationProjectStore` 收窄为 `BatchTranslationProjectReadPort`（`files`/`quality`/`prompts` 与 `readTranslationItems()`），`get_translation_items()` 改为异步；`BatchTranslationRunner` 发布运行状态后等待快照，再执行目标筛选、进度、token 与上下文规划。
- `prepare_translation_targets`、`TranslationPlanner` 和进度构建继续使用同一份冻结数组；快照读取完成后不再回读数据库或缓存。

**验证：**

- `npm run typecheck`、`npm run lint`、`npm run check`、本任务文件格式化检查通过。
- `5` 文件 `64` 项定向测试通过：`project-data-reader`、`cache-manager`、`batch-translation-project-store`、`batch-translation-runner`、`batch-translation-service`。
- 覆盖窗口游标循环与 DTO 规范化、任务快照读取已提交事实而非热缓存、任务结果隔离、异步启动等待及既有翻译流程。

**边界：**

- 未构建或启动应用，未跑性能、真实模型或远端。
- 任务启动仍持有一次性完整条目数组和规划上下文；窗口只限制单次解析批次，不降低整体瞬态峰值，大工程延迟与峰值未实测。
- 不撤 `ItemCache`、`CacheManager.readItemWriteScope`、`ItemCache.readWriteScope` 或 `ProjectWriteStore` 缓存构造参数；不改 `.lg` schema，`Q3` v1 `448 MiB` 与 schema v2 上限均未改写。

#### Q5f 条目缓存迁移实现（2026-11-16）

**范围与落点：**

- 删除 `ItemCache`、`CacheManager.readItemWriteScope`、`ItemCache.readWriteScope` 和 `ProjectWriteStore` 已失效的缓存构造参数；`ProjectWriteStore` 完整替换不再构造 `itemRecords`，`build_project_committed_change()` 在事务内用 `get_item_count()` 生成 `{ mode: "full", itemCount }`。
- `ProjectDataSnapshot` 以 `item_count` 取代 `items`；`read_snapshot()` 只统计条目数量，新增 `read_item_window()` 归一窗口记录，`read_items_snapshot()` 复用它完成任务启动快照。
- `CacheReadPort.items` 改为异步：`readItem()` 按需回读单条，`readBatches()` 每个窗口单独进入数据库读取作用域，批次间允许提交推进，跨工程游标用工程身份拒绝混读。
- `ProofreadingCache.rawItem()` 改为异步，读取前后核对工程身份、缓存世代和 `items` 修订；`build_full()` 消费异步窗口，`read_sync_batches()` 在每批前复核评估身份；`ProofreadingWorkerJob.batches` 接受异步迭代器，`ProofreadingQueryService.rawItem` 等待结果。
- 新增 `database/project-item-text-reader.ts`：惰性只读 `.lg` 连接，按持久 `id` 分块缓存 `ProofreadingItemText`（默认 `512` 行、最近 `4` 块），只返回 `src`/`dst`/`name_src`/`name_dst`；条目提交后由 `CacheManager` 调用 `invalidate()`，安装、卸载和关闭时调用 `close()`。
- `CacheManager` 增加正文读取器工厂注入；生产默认使用 `ProjectItemTextReader`，测试注入内存源，避免校对查询打开真实文件。
- `ProjectLifecycleService` 打开事务仍在事务内一次性读取完整条目完成预过滤与重复协调，结果写回后即丢弃；新建工程只读取计数快照，不再把完整 `items` 安装进长期缓存。
- `ItemColumnStore` 保持独立未接线组件，测试改用本地 Map oracle，不再依赖 `ItemCache`。

**验证：**

- `npm run typecheck`、`npm run lint`、`npm run check`、本任务文件格式化检查通过。
- `20` 文件 `357` 项定向测试通过：`project-item-text-reader`、`cache-manager`、`proofreading-cache`、`item-column-store`、`quality-rule-statistics-cache`、`project-data-reader`、`project-committed-change`、`project-write-store`、`project-write-event-adapter`、`project-lifecycle-service`、`project-content-service`、`agent-workspace-write`、`proofreading-query-service`、`compute-worker-client`、`quality-rule-service`、`quality-prompt-service`、Agent workspace service、`item-contexts`、`api-stream-hub`、`batch-translation-project-store`。
- 覆盖正文读取器的惰性打开、非法 id、窄字段、分块上限与淘汰、失效和关闭重开；计数快照不扫描完整条目；异步窗口批次、校对迟到结果守卫与正文读取器生命周期。
- `bootstrap` 相邻回归 `21` 项中 `19` 项通过，`2` 项因本机 Electron 子进程 stderr 附带 crashpad 日志触发既有断言失败，与本轮缓存读口无关。
- 未构建或启动应用，未跑性能、真实模型或远端。

**边界：**

- `.lg` schema 未改写；`Q3` v1 `448 MiB` 与 schema v2 上限 `768 MiB` 均未改写。
- 每个已加载工程额外持有一个按需打开的只读 `.lg` 连接；分块大小是固定常量，大工程排序/搜索的 SQL 次数和正文读取延迟未实测。
- 打开、导入、导出、远端替换等一次性 `O(N)` 瞬态仍保留，见「Q5 剩余全量读口清点」；两个远端按资产读取已由 `Q5g` 迁移。

#### Q5g 远端按资产读取实现（2026-11-16）

**范围与落点：**

- 新增 `ProjectDatabaseAccess.get_items_by_file_path()`，以 `json_extract(data, '$.file_path') = ? ORDER BY id` 只返回目标资产的条目；`ProjectDatabase` 暴露同名异步入口。结果仍补齐 `file_type`，id 顺序与旧 `get_all_items()` 后过滤一致。
- 读取使用 `.iterate()` 逐行解析，并在 `finally` 关闭游标，避免同时保留 SQLite 原始行数组；最终结果仍是该资产全部条目的数组，不承诺固定内存上限。
- `RemoteWorkspaceSubmissionService.read_asset_items()` 改用按资产读取；EPUB 段落映射复用同一批条目，不再第二次读取。行号合法性与按 `row` 升序保持不变。
- `NovelSourceService.read_remote_context()` 改用按资产读取；TXT 仍按 id 顺序生成 `RemoteOldItem`，EPUB 仍按文档行匹配。资产缺失时先报 `remote.source_not_bound` 的 `asset_missing`，不执行条目查询。

**验证：**

- `npm run typecheck`、`npm run lint`、`npm run check`、本任务文件格式化检查通过。
- `3` 文件 `85` 项定向测试通过：`project-database-access`、`workspace-submission-service`、`novel-source-service`。
- 覆盖相同行号跨资产隔离、特殊字符路径精确匹配、缺失或空 `file_path` 不误匹配、`file_type` 补齐与 id 顺序；两个服务只读取绑定资产、忽略非法行号，并在资产缺失时先报错且不查询条目。
- 未构建或启动应用，未跑性能、真实模型或远端。

**边界：**

- `.lg` schema 与索引未改写；现有 `items` 表没有独立的 `file_path` 列或表达式索引，SQLite 仍会扫描并解析 `data`，因此只缩小返回给 JS 的集合，不消除数据库内部扫描。大工程远端准备/提交的延迟未实测。
- `.iterate()` 去掉原始行数组的同时仍保留最终数组；单资产极大的峰值、章节映射成本与内存峰值未实测，不能据此声称固定内存上限。

#### Q5 剩余全量读口清点（2026-11-16）

> 本节记录 `Q5f` 实施前的只读清点；其中加载/提交、校对读口与两个远端按资产读取已分别按 `Q5f`/`Q5g` 迁移，见对应实现小节。

**范围与结论：**

- 本轮只读盘点 `Q5` 交付门要求的剩余全量读取，不修改产品代码，不运行构建、应用、性能或真实模型。
- `Q5a`–`Q5e` 的目标消费者已收口：工作台统计、写入范围、工作区快照、质量统计与批量规划不再新增常驻全文镜像；`ItemCache` 仍由加载/提交和校对读口持有。
- 剩余读取分两类：必须迁移的常驻或重复全量读取，以及允许保留但须披露的一次性或按请求 `O(N)` 瞬态。

**常驻或重复全量读取（迁移目标）：**

|入口|当前行为|频率与风险|归宿|
|---|---|---|---|
|`ProjectDataReader.read_snapshot()` 的默认 `read_items()`|`get_all_items()` 全量转公开记录|打开、恢复与缓存重建；结果进入 `CacheManager.installProject()`|`Q5f`|
|`CacheManager.installProject()` / `ItemCache.replace()`|接收并常驻完整 `snapshot.items`|长期正文镜像的根|`Q5f`|
|`build_project_committed_change()` 的 `mode: "full"`|未提供 `replacementItems` 时用 `read_items()` 回读全部条目|完整导入/替换后重建缓存|`Q5f`|
|`CacheManager.readItemText()`|`ItemCache.readItem()` 逐条读取正文|校对查询与正文读取仍依赖常驻镜像|`Q5f`|
|`ProofreadingCache.rawItem()`|`ItemCache.readItem()`|单条校对查看|`Q5f`|
|`ProofreadingCache.build_full()`|`ItemCache.readBatches()`|校对全量同步的源仍是常驻镜像|`Q5f`|
|`WorkspaceSubmissionService.read_asset_items()`|`get_all_items()` 后按 `file_path` 过滤|每次远端章节上传、EPUB 章节段落读取均扫描全项目|`Q5g`（已实现）|
|`NovelSourceService.read_remote_context()`|`get_all_items()` 后按 `file_path` 过滤|远端准备、同步、应用各读取一次全项目|`Q5g`（已实现）|

**一次性或按请求 `O(N)` 瞬态（允许保留但须披露）：**

- `ProjectContentService.read_project_write_snapshot()` 与 `reset_translation("failed")`：导入、远端替换、重置/删除/重排文件、设置/预过滤变更及失败重试读取完整条目并整体回写；属于用户触发的写操作，提交后不得继续常驻。
- `ProjectLifecycleService` 的打开事务：`read_snapshot()`、`align_open_project_settings()`、`coordinate_open_project_duplicates()` 需要完整集合完成预过滤与重复协调；`Q5f` 应保留一次性计算，但不得把完整 `items` 继续安装为常驻缓存。
- `ProjectTranslationTransferService.apply()`：迁出与迁入两侧完整条目用于翻译继承；一次性文件操作。
- `build_project_open_writes()` 与 MD/EPUB 迁移：仅在存在对应资产时全量读取，事务内再读最新集合后整体 `set_items()`；打开期一次。
- `TranslationFileGenerationService.read_project_items()`：译文与双语文件生成按工程全量读取并保留完整 `Item[]`；导出本身可为 `O(N)`，但须披露全量瞬态峰值，暂不视为常驻。
- `ProjectDatabaseAccess.set_items()` 及完整回写路径：写入本身为 `O(N)`，不得成为查询或保存后的常驻结构。

**已收口与测试边界：**

- `Q5a`–`Q5e` 已分别以 SQL 聚合、事务内写入范围、资产序流式读取、有界 item 窗口和任务启动窗口快照替代对应常驻或全量读取；`get_items_by_ids()`、`read_item_write_scope()`、`iterate_items_in_asset_order()`、`read_items_window()` 已覆盖有界或流式读口。
- `Q5e` 的任务启动快照仍是一次性完整数组，但改为同一读取作用域内的 id 窗口读取，不再克隆 `ItemCache`；后续规划不再回读。
- `ItemCache` 与 `get_all_items` 仍出现在 `cache-manager`、`bootstrap`、`project-write-store` 等测试 oracle 中；不进入生产清点，删除 `ItemCache` 时同步迁移断言。

**未决与后续：**

- `Q5f` 的 `CacheManager.readItemText()`、`ProofreadingCache.rawItem()` 与 `ProofreadingCache.build_full()` 已随 `ItemCache` 撤除一并迁移；加载/提交与校对读口见对应实现小节。
- 打开期预过滤与重复协调在 `Q5f` 中保留为一次性完整条目瞬态；峰值与替代路径仍待后续评估。
- 两个远端按资产读取已由 `Q5g` 迁移为单资产读取；SQLite 仍扫描 `items.data`，单资产结果仍是完整数组，性能与峰值未验收。
- 导出生成、翻译迁移、远端快照和完整回写的瞬态峰值尚未实测；是否窗口化需按行为门另评估。

### Q6 — 真实产品集成、正式 A/B 与交付决定

- 每个保留候选既对比上一通过阶段，也最终对比固定 `U0`。禁止逐步移动基线来掩盖累积回退。
- 没有生产双路径/按规模开关来维持两个 reader；实验 oracle 和旧构建保存在测试或隔离目录。最终候选不携带临时诊断 API、强制 GC 或探针。
- 完成第 6、7 节，交付收益、代价、失败与未验证范围。只有全部冻结门槛通过才建议交付；不由“代码已合并到工作区”自动获得安装替换授权。

#### Q6-0 验收协议冻结（2026-11-17）

**授权与范围：** 本轮只修改本计划，冻结 Q6 正式 A/B 的验收协议；不构建、不启动应用、不采集性能、不访问真实远端或模型，不安装替换。`Q6-1` 与 `Q6-2` 仍分别需要单独授权。

**角色与身份：**

- 固定基线 `U0`：沿用 `Q0a` 冻结的完整脏工作区，`HEAD` 为 `6210aee0ff07f35a35e43ccd27ad82bbf94c4d0c`；不从当前工作区重新定义，构建时使用 `Q0a` 快照。
- 候选：`Q5g` 加固后的产品源码树为提交 `0a5d5528`；本协议记录提交只改计划文档，不改变产品源码。`Q6-1` 若修改产品代码，生成新的候选身份并重跑适用正确性检查，不移动 `U0`。
- 上一已通过候选：无。`Q5` 不是性能已通过阶段，不占用该角色；正式判断只相对 `U0`，并保留 `Q5f`/`Q5g` 候选差异清单。
- `U0` 与候选使用相同依赖、Electron/Node/V8、构建参数和资源；隔离应用根、工程副本、用户数据、查询缓存、日志和端口。两侧只允许冻结候选差异，不携带临时探针、诊断 API 或强制 GC。

**场景与样本：**

|层级|样本|用途与门槛|
|---|---|---|
|正确性|小型语义夹具：空工程、稀疏/大主键、多文件、同名内部路径、嵌套姓名、非空 `extra_field`、长单条、无/全警告、多警告与术语同时命中、TXT/PDF 混排|`Q6-1` 必须通过；不计性能收益|
|规模趋势|中等合成样本 `100,000` 行，使用小型自有源文件创建|检查规模增长、连续操作和缓存预算；不单独放行收益门|
|正式门|大样本冻结副本 `917,793` 行、`347,926,528` 字节、`SHA-256 65B613AF15F7AE8246877DD47E0EA418170D3AA2D392B481124E46029C6C5769`|T1 冷校对、T2 冷工作区、T2 已有 reader 后导出各 `3` 对有效运行；收益与回退门只在此层判定|

- 正式场景沿用 §6.1 的 T0 打开、T1 冷/热校对、T2 工作区与导出、T3 连续 `5` 轮局部变更、T4 重建/失效与切工程、T5 本地确定性任务消费者。T1、T2 冷工作区、T2 已有 reader 后导出进入配对门；其余场景做一对风险检查，不据此宣称统计性收益。
- 冷定义为新进程且无查询缓存；热定义为同一进程完成 T1 后的固定查询序列。记录 OS 文件页缓存状态，不清 OS 缓存、不修剪工作集制造收益。
- 历史 `lg-p3-p1-20261106-01/fixtures/m1-2000.lg` 的 `183 MiB` 资产不能当作小资产基线；大样本无 PDF、姓名和复杂元数据，只代表规模，不代表全部真实工程。大样本副本在正式采集前按 Q0d 清单核对存在性、行数、字节数和 SHA-256。

**采集与稳定性：**

- 主进程私有提交目标间隔 `50 ms`；进程树按同一 tick 汇总 root 与全部后代，目标间隔 `100 ms`。正式进程树峰值门只在测试自有短宿主验证发现、绑定、退出、时间对齐、去重和采样成本后使用；未验证时只报观测峰值并记未决。
- 每个规定终态在 `t_done` 后保留基础稳态窗口 `t_done + 40 s` 至 `t_done + 60 s`，按同 tick 私有提交取中位数，并报告斜率与极差。有效 tick 至少 `95%`，最大采样缺口不超过 `500 ms`。
- 稳定性要求窗口极差不超过中位数 `5%`，且 `10 s` 斜率绝对值不超过中位数 `1%`。不满足时保留基础窗口并延长一次至 `t_done + 120 s`；仍不满足则记未决，不挑选窗口。
- 每个受验收动作每轮至少 `30` 次，固定参数、命中规模、顺序、预热与计时边界，报告中位数、p95 和最大值。主指标同时报告完整区间峰值、工作集、负载耗时、CPU、读写字节、SQLite/WAL/TEMP 峰值与最终残留。

**配对、噪声与判定：**

- T1、T2 冷工作区、T2 已有 reader 后导出各计划 `3` 对有效运行，按 `AB/BA` 交错串行；以每对候选相对 `U0` 的变化取中位数汇总，同时报告全部单对读数和 `U0` 三轮极差。
- 不因结果方向追加对数；仅当某对因驱动或资源预检失败无效时保留原尝试并最多重试 `1` 次，仍须维持每场景 `3` 对有效。`3` 对仍不满足噪声门时结论为未决，不自动加对或改阈值。
- 门槛值见 §6.3，采集前固定，采集后不得放宽。正确性不等价、崩溃、OOM、取消失效是产品失败，不作无效样本；仅覆盖不足或测量无效时记未决，不以阶段改善或代码合并替代通过。

**后续阶段边界：** `Q6-1` 只做构建、启动与隔离工程走查，包括打开、校对、远端绑定/读取的本地确定性桩、工作区提交、错误恢复与资源释放，不产出性能结论；真实远端与模型请求另行授权。`Q6-2` 只按本协议采集，不新增探针。任一冻结门槛未通过不得建议交付，安装替换仍须单独授权。

**未验证范围（不得据此宣称通过）：** PDF 页面预算、worker 正文传输、并发会话聚合、大选择/警告导出、单资产极端规模、真实远端站点、真实模型、用户现存工程兼容与崩溃恢复演练。进程树峰值门在短宿主验证前保持未决；小/中样本只用于正确性和趋势，不能替代大样本正式门。

#### Q6-1 应用集成走查（2026-11-17）

**授权与范围：** 用户授权构建并启动隔离应用，走查工程打开、校对查询、远端预览/绑定/读取、工作区提交、取消与恢复、错误提示和退出清理。本轮不访问真实远端站点或真实模型，不做性能、内存或回归结论，不修改产品代码，不停止用户正在运行的实例。`Q6-2` 仍须单独授权。

**构建与隔离：** 从 `HEAD`（`01d33296`）用 `git archive` 生成干净源码副本，产品源码树与候选 `0a5d5528` 一致，`diffFromCandidateToHead` 为空；完整复制依赖后构建成功。产物 `app.exe` `249,928,704` 字节、SHA-256 `c29f57a2e71d05e1648641c1214493b5d34522ace412f90650e675beb8e0e00c`，`app.asar` `43,173,471` 字节、SHA-256 `39d11034a74f6ed954a67f07f631a82f59ec974fa0fba72c841213c6dde62c43`，zip `188,683,697` 字节、SHA-256 `7a6cb043c44235d824f56dc95093d869936a8cd7623608f3dcdf4d181e2796ea`。应用使用独立应用根、用户数据、Chromium 配置、工程副本和端口；模型改为回环 OpenAI 兼容桩，远端通过产品设置 `network_proxy_mode: "proxy"`（`network_proxy_address` 为 `127.0.0.1:<stubPort>`）和同一 `LG_PROXY` 指向本地确定性桩。桩日志共 `20` 个请求，全部为 `n.novelia.cc:<stubPort>`；没有真实 DNS 或 TLS。

**走查结果：** `93` 项检查全部通过，`0` 失败。

- 启动：应用版本 `0.132.1`，CDP、后端桥接和隔离实例记录就绪；正常退出码 `0`。
- 打开与保存：`2000` 行冻结工程有 `3` 个资产、`5` 类警告、`8` 个术语；一次保存后旧列表视图保持 `view_id` 和首窗成员，旧视图读到新译文；旧关键词 `0` 命中，标记关键词唯一命中，新默认视图仍 `2000` 行，条目回读含标记。
- 校对语义：无/全警告工程的 `3` 行均保持 `dst=src` 并报告 `FOREIGN_CHAR_RESIDUE` 和 `SIMILARITY`，汇总 `3`/`6`；Markdown 的非空 `extra_field.markdown` 在编辑和退出后保留。
- 边界工程：空工程 `0` 行（显式空 `source_paths`）、多文件 `8`、嵌套 `7`、TXT/PDF 混排 `5`、超长单条 `2`；工作台文件与总数逐项一致，均无警告。
- 远端预览/新建：非白名单主机返回 `remote.invalid_url`；预检返回中文标题、`2` 章和中文资产名。新建下载的资产为 `14` 行（校对列表可见 `9` 行），应用 `6` 条站点译文；绑定保存规范化 URL、`2` 章、资产 `Q6 作品中文.txt` 和快照。
- 工作区：首轮 `2` 章均上传，`uploaded=2`、`skipped=0`、`failed=0`；两章请求体分别恰好是桩提供的 `c1`/`c2` 译文，携带 `glossary-q6` 和 Bearer。延迟桩下取消 `269 ms` 收敛为 `cancelled` 且 `0` 上传；随后恢复上传 `2` 章。
- 绑定：已绑定工程拒绝为 `remote.source_already_bound` 且绑定仍可读；文本一致时成功绑定并读回同一 URL；文本不一致时返回 `remote.source_mismatch` / `text_changed` 且保持未绑定。
- 资源释放：退出后无残留进程；无 `.lg` WAL/SHM/journal；远端暂存目录和查询缓存为空；实例记录删除；生成的 agent 工作区快照为 `0`。保留的 `11` 个会话目录仅含 `node_modules`、`work`、`package.json`，无 `items/entries.jsonl`、`sources` 或 `uploads`，符合产品按 `AGENT_WORKSPACE_LIMIT` 保留会话材料的生命周期。
- 驱动边界：本轮通过已启动应用的现有 HTTP 契约驱动，并用 CDP 确认应用外壳与截图；未做渲染层点击、路由或视觉验收，截图不代表校对页渲染结果。

**证据：** `C:\Users\bennyli\AppData\Local\Temp\opencode\lg-memory-query-q6-1-20261117-01`；主证据 `run-q61-01\evidence.json`，另含 `phases.json`、`remote-stub.jsonl`、`mock-model.jsonl`、`driver-requests.json` 与截图。

**未覆盖（不得据此宣称通过）：** 稀疏/超大主键和同名内部路径无法通过正常应用来源导入产生，分别由 `project-write-store.test.ts` 和 `proofreading-query-adapter.test.ts` 的定向用例覆盖；PDF 页面预算、worker 正文传输、并发会话聚合、真实远端/模型、用户既有工程兼容与崩溃恢复演练、安装替换和完整进程树峰值门不在本轮范围。`100,000` 行中样本未执行；本轮不产出性能结论。

#### Q6-2 性能/A-B（2026-11-17）

**授权与范围：** 用户授权按 `Q6-0` 冻结协议对候选与 `U0` 采集 T1 冷校对、T2 冷工作区和 T2 已有 reader 后导出三种负载的正式 A/B。本轮不访问真实远端站点或模型，只用回环确定性桩；不修改产品代码，不安装替换，不停止用户正在运行的实例。采集后未调整门槛、采样窗口或样本，也未因结果方向追加配对。

**身份与隔离：** `U0` 沿用 `Q0b` 冻结构建，`app.exe` SHA-256 `80ee0dc77900d3bfdd52ff75d49fc8f90c4fabf7e4b41e5a292cff92537acc6d`、`app.asar` SHA-256 `18585306abb6ba830dc0cd03730c24769b1c5964747ba22fb3458fc097b3a7d0`；候选沿用 `Q6-1` 构建，`app.exe` SHA-256 `c29f57a2e71d05e1648641c1214493b5d34522ace412f90650e675beb8e0e00c`、`app.asar` SHA-256 `39d11034a74f6ed954a67f07f631a82f59ec974fa0fba72c841213c6dde62c43`，产品源码树 `0a5d5528`。两侧依赖、Electron `45.0.0` 与构建参数一致；每轮使用独立应用根、用户数据、Chromium 配置、工程副本、查询缓存和端口。正式运行 `18` 个（`3` 场景 × `3` 对 × `2` 角色），全部有效；用户安装实例未启动、停止或操作。

**预检修正：** `Q0b` 的 `frozen-app` 在准备时缺少 `resources/builtin`、`resources/fonts`、`resources/workspace` 和 `version.txt`，只剩 `38` 个文件；按 `Q0b` 的 `identity/build.json` 从仓库 `build/release/0.0.0/win-unpacked` 恢复同源文件。恢复后 `2,939` 个文件、`434,029,977` 字节与 `Q0b` 记录一致，`app.exe`/`app.asar` 哈希保持不变。恢复前的 `U0` 第一次 pair 1 预检因此失败，原始目录保留在 `runs/_preflight-q62-t1-p1`，不计入正式配对；正式 pair 1 按 `U0 -> 候选` 重跑。

**方法：** 每个场景按 `AB/BA` 交错串行执行 `3` 对：pair 1 `U0 -> 候选`、pair 2 `候选 -> U0`、pair 3 `U0 -> 候选`。进程树采样目标 `100 ms`、主进程 `50 ms`；稳态取 `t_done + 40..60 s` 的同一 tick 私有提交中位数，基础窗口不稳定时按冻结规则延长到 `t_done + 100..120 s`，并保留基础窗口。交互门动作每轮 `30` 次采样、`2` 次预热；全文与正则只在 T1 pair 1 记录 `3` 次采样、`1` 次预热的诊断值，正文排序未采集。T2 冷工作区的警告总数绑定本轮同根同构建 T1 基线；未改任何门槛。

**稳态内存：**

|场景|`U0` 三轮（MiB）|候选三轮（MiB）|逐对降幅|中位降幅|`U0` 极差|冻结收益门|
|---|---|---|---|---|---|---|
|T1 冷校对|`1165.54` / `1065.54` / `1069.13`|`709.70` / `707.23` / `576.89`|`39.11%` / `33.63%` / `46.04%`|`39.11%`|`100.00 MiB`（`9.35%`）|通过|
|T2 冷工作区|`1405.95` / `1467.79` / `1189.44`|`827.64` / `852.28` / `769.44`|`41.13%` / `41.93%` / `35.31%`|`41.13%`|`278.35 MiB`（`19.80%`）|通过|
|T2 reader 后导出|`1122.06` / `1133.35` / `1150.55`|`765.11` / `615.77` / `646.01`|`31.81%` / `45.67%` / `43.85%`|`43.85%`|`28.50 MiB`（`2.51%`）|不设收益门，仅报告|

T1 与 T2 冷工作区的中位降幅均超过 `20%`，且大于 `U0` 同场景三轮极差；主进程私有提交也同步下降。稳态 tick 覆盖率至少 `99.5%`，最大缺口低于 `500 ms`；基础窗口不稳定的两轮按冻结规则使用延长窗口，延长窗口稳定。

**耗时门（中位）：**

|场景|动作|`U0`|候选|变化|结果|
|---|---|---|---|---|---|
|T1|打开|`14,992 ms`|`25,072 ms`|`+83.72%`|不通过|
|T1|评估|`79,744 ms`|`151,147 ms`|`+89.54%`|不通过|
|T1|正常提交|`7,528 ms`|`2,608 ms`|`-64.70%`|通过|
|T2 冷工作区|打开|`12,585 ms`|`25,723 ms`|`+90.35%`|不通过|
|T2 冷工作区|工作区导出|`137,727 ms`|`392,909 ms`|`+184.79%`|不通过|
|T2 reader 后导出|打开|`14,039 ms`|`26,185 ms`|`+75.60%`|不通过|
|T2 reader 后导出|工作区导出|`31,654 ms`|`214,817 ms`|`+655.13%`|不通过|

不单独计门但同向恶化的读数：T1 首窗口 `558 ms` → `13,415 ms`，保存后重建列表 `169 ms` → `16,303 ms`；T2 reader 后读取路径（同步、列表、首窗、汇总与筛选面板）合计 `100,969 ms` → `184,783 ms`。这些读数不替代冻结中位门，但说明读取路径的回退不限于单个入口。

**交互门：** T1 窗口 p95 候选中位 `28 ms`、`U0` 中位 `10 ms`，各对变化中位数 `+86.67%`；绝对上限 `≤100 ms` 通过，但相对回退超过 `20%`。常见筛选 p95 候选中位 `4,696 ms`、`U0` 中位 `157 ms`，各对变化中位数 `+2,508.12%`，既超过 `300 ms` 绝对上限，也超过 `20%` 相对上限。T2 场景没有交互热动作门；全文/正则/正文排序单列，不并入该门。

**峰值（仅观察）：** 完整运行进程树私有提交峰值的候选中位数相对 `U0` 分别为 T1 `1,658.32` 对 `2,833.57 MiB`、T2 冷 `1,658.06` 对 `1,743.35 MiB`、T2 reader 后 `1,659.99` 对 `1,723.22 MiB`；观察值均未回退。`100 ms` 树采样只完成短时宿主校准，不足以证明 `<100 ms` 的瞬态峰值不会被漏采，因此正式峰值门仍为未决，不能用该观察值放行。

**正确性与恢复：** `18` 个正式运行全部有效、`0` 检查失败。T1 每轮警告总数 `8104`（`FOREIGN_CHAR_RESIDUE` `176`、`SIMILARITY` `118`、`GLOSSARY` `3217`、`PUNCTUATION_MISMATCH` `4593`），`3` 行标记修改在退出后持久化，旧视图保持 `view_id` 与首窗成员并读到新译文，新视图成员与完整 ID 集一致。T2 两种入口均只留下一个工作区根，工作区 `917,793` 个条目、警告总数与代码分布和同构建 T1 基线一致，工作台元数据通过比对。所有运行正常退出码 `0`，无 watchdog、崩溃或 OOM，退出后无本轮残留进程。

**未验证：** 正文排序未进入正式采集；试点中 `917,793` 行排序在约 `7.5` 分钟内未完成 `2` 个样本，不能记作通过。T3 连续 `5` 轮局部变更、T4 重建/失效与切工程、T5 任务消费者未执行，资源与恢复门中的缓存/排队量/临时磁盘预算、磁盘满和坏缓存恢复也未验证；小/中样本趋势、真实远端/模型和安装替换不在本轮范围。

**判定：** `Q6-2` 总判定为未通过。正确性与稳态内存收益通过，正常提交改善；打开、评估和工作区导出耗时明显回退，T1 窗口相对回退与筛选绝对/相对回退均未通过，T2 reader 后导出也因耗时未通过。峰值门未决，T3/T4/T5 与资源恢复未验证。任一未通过项不得用内存收益抵消，本轮不建议交付或安装替换；需先修复候选读取路径的耗时回退，重新生成候选身份并按冻结协议重新采集，是否重跑另获授权。

**证据：** `C:\Users\bennyli\AppData\Local\Temp\opencode\lg-memory-query-q6-2-20261117-01`；汇总 `analysis/q62-analysis.json`，配对计划 `pair-plan-t1.json`、`pair-plan-t2-cold.json`、`pair-plan-t2-after.json`，身份 `identity/manifest.json` 与 `identity/frozen-app-restore.json`，采样器校准 `sampler-validation/validation.json`，以及各运行目录和 `run-logs/`。本轮证据共 `779` 个文件、约 `2,209 MB`。

### Q6-2 后修正：R1–R4 实现与局部诊断（2026-11-17）

**范围与状态：** 用户批准修正计划并要求继续，本轮完成 `R1` 流安全、`R2` 有界批量写入、`R3` 面板聚合/复用及 warning 连续分页、`R4` 本地确定性归因与回归。起点为分支 `feat/agent-proofreading-auto-resume` 的 `6acfbb67`，本轮改动保持未暂存、未提交、未推送。未构建新的发行候选、未执行正式 A/B、未操作用户运行中的 `C:\software\keywordgacha\LinguaGacha\app.exe`，未访问真实远端或模型；真实 Electron 仅由已有隔离集成测试启动。

**实现：**

- `R1`：将 `create_jsonl_line_writer()` 收口到 `src/backend/agent/workspace/jsonl-writer.ts`，创建后立即监听 `error` 并消费 `finished(..., { cleanup: true })` 的拒绝；保存首次错误，独立等待 `close` 后才允许清理 Windows 文件句柄。每批临时监听及时移除，提前关闭也解除在途背压。双流创建纳入同一 `try`，第二流同步创建失败仍回收第一流；关闭 Promise 共同观察，任一失败销毁并等待两侧释放。
- `R2`：每 writer 最多保留一批和一个在途写入，批次预算为 `256 KiB` UTF-8 / `1024` 条；超大单条独立写入且不截断。普通追加同步完成，只在批次刷新时返回 Promise，所有调用方等待该背压；不靠调高 `highWaterMark`、全量 entries 或命中 ID 数组换速度。entries/extra/warnings 的公开形状、顺序、身份/修订检查、旧快照保留和发布/失败清理语义不变。
- `R3`：面板缓存归 `ProofreadingQueryAdapter`，outcome 分面依赖文件选择，glossary 分面依赖文件与 outcome；集合键规范化并正确处理 JSON1 大集合，返回值隔离。共享 LRU 上限为 `16` 分面 / 保守估算 `2 MiB`，超大结果完整返回但不驻留。成功事实事务后统一 `advance_data_version()` 清除面板与 warning 续读缓存，回滚不失效，自身代删除释放缓存。
- 面板无文件筛选时直接按整数 `outcome_key` 聚合；选中文件时由既有 `query_row_file` 索引驱动 `CROSS JOIN`，不扫描整代 outcome。术语按整数 `entry_key` 聚合，显式使用既有 `query_glossary_row` 保持回表局部性，不新增 `file_path` 索引。
- warning 保持公开 offset/limit API，内部只保存最近一页的总数、筛选键与完整自然序 `(file_order, position, kind_rank, row_key)` 游标；连续页复用一次计数，随机页或不同筛选重新计数，搜索保留原有界扫描路径。键最多保留 `32 * 1024` 字符；保留 `EXISTS`，没有用 `IN (SELECT 全部命中 ID)` 物化集合。
- `.lg` schema、查询 schema 版本、Q3 v1 `448 MiB` 与 schema v2 `768 MiB` 上限均未改。

**验证：** 最终 `npm run typecheck`、`npm run lint`、`npm run check`、本轮 `8` 个源码/测试文件的格式检查和 `git diff --check` 通过。扩展回归为 `43` 文件 `348` 项通过；此前在相同最终产品源码上的 `src/backend/agent/workspace/runtime` 独立回归 `6` 文件 `54` 项通过，合计 `49` 文件 `402` 项，未将单项复跑重复计入。扩展命令选择 workspace 根目录测试、tools、query adapter/session、project item text reader、production cache、query service、Backend Runtime/服务/资源和 NativeFs；精确命令及最终日志见独立证据根的 `final-validation-20261117-02.log`。

- writer 测试覆盖真实文件/空文件/Unicode/跨批顺序/尾换行、按字节刷新、超大单条、慢写背压、首次写入前真实打开失败、注入 ENOSPC 写入/收尾失败、提前关闭、监听器不累积及严格序列化失败。快照调用者覆盖 entries/extra/warnings 失败后旧快照保留与重建、第二流创建失败、迭代器 `finally`、extra 序列化失败不发布半套文件。
- adapter 测试覆盖分面依赖复用、OR outcome 不重复计数、返回值隔离、失败事务回滚、条目/页面/文件/新代失效、`1100` 文件选择、超大结果不驻留与 LRU 淘汰；warning 覆盖连续计数复用、随机页/筛选/增量/文件同步失效、同行稀疏 ID 与变更 limit 的自然序。
- 最后补充真实 SQLite 生产链回归：`ProofreadingCache.filterPanel()` 经工厂创建会话，验证条目修订后术语缺失消除且不重做全量评估、质量修订发布新代后术语变化，以及 `clearProject()` 后新会话重建；文件会话测试补页面删除后的面板计数断言。
- 初轮并发扩展测试为 `396/397`，`bootstrap.test.ts` 的「user 原目录技能直接导入相对模块、npm 与应用模板，并通过 IPC 调用宿主」在 `5000 ms` 超时；同阈值单项复跑与随后 runtime 全目录 `54` 项均通过。仅记录负载相关的不稳定候选信号，不认定根因，不提高阈值。新增跨层断言初次将剩余无警告数误写为 `4` 而非 `3`，随后类型检查指出面板参数缺完整筛选字段，均仅修正新增测试；失败尝试和 `final-validation-20261117-01.log` 保留，最终结果不掩盖这些尝试。

**R4 局部诊断（不是 Q6）：** 证据根 `C:\Users\bennyli\AppData\Local\Temp\opencode\lg-query-fixes-local-20261117-01`，使用 `Node v24.12.0` / `SQLite 3.50.4`、`100000` 行合成数据。参考是当前 `HEAD` 修正前的 helper/面板逻辑，**不是正式 `U0`**；只测局部操作，不是完整应用或整个工作区导出，不作正式配对、进程树峰值或门槛判定。以下仅为一次局部观察，原始值见 `results.json`。

|局部动作|修正前/参考|修正后观察|证据边界|
|---|---|---|---|
|JSONL 写入|`3581.309 ms` / `100000` 次等待|`236.846 ms` / `97` 次等待|两侧均 `9,077,790` 字节，SHA-256 同为 `b22d26aa1e6b5e5571811732c34cff268d8504a1f2e779b2958f4b1b8b73628f`|
|default 面板首次查询|`241.716 ms`|`167.611 ms`|结构比较一致，非物理冷盘保证|
|单文件面板首次查询|`115.062 ms`|`44.744 ms`|结构比较一致|
|重叠 outcome 面板首次查询|`258.329 ms`|`210.825 ms`|结构比较一致，不能用热缓存替代首次成本|
|面板后续命中|不作正式对比|`0.072–0.341 ms`|每类仅 `10` 次局部命中，不是正式 p95|
|条目增量及失效后首查|与旧逻辑结构一致|增量 `158.921 ms`，面板 `201.897 ms`|成功变更后仍须重新扫描聚合|
|warning 连续页|初轮旧分页观察约 `6351.337 ms`|`20,879` 行 / `21` 页，`1060.994 ms`；计数 `1` 次、游标 `20` 次|不同尝试，非严格配对收益|
|实际条目读取 SQL|本轮未改该 SQL|首行 `184.335 ms`；迭代含解析 `566.429 ms`，其中解析 `116.114 ms`|`100000` 行，资产与全条目排序仍有 TEMP B-tree|

整数术语聚合初版选择 `query_glossary_entry_miss`，首次查询曾约 `699–797 ms`、反而更慢；候选计划比较确认使用 row 索引虽保留临时分组树，却恢复回表局部性，因此没有把“去掉临时分组树”作为优化成立依据。`results-before-locality.json`、`results-before-file-driver.json`、`sql-candidates.json`、`initial-diagnostic-record.json` 与对应脚本均保留；首次诊断以 `JSON.stringify()` 比较字典插入顺序误报不等，改结构比较后通过，后续 SQL 提取转义错误也仅属诊断脚本问题。合成 JSONL/SQLite/WAL/SHM 已删除，保留脚本、结果和证据记录，不混入既有 Q6-2 正式证据。

**判定与 R5 授权门：** `R1–R4` 作为实现和局部归因收口，不宣布全部读取回退解决。首次面板和增量后首查仍有扫描，实际条目读取仍有全局排序；打开、全量评估、窗口、完整导出及大样本冷查询的正式延迟没有重测。`Q6-2` 总判定继续为 **fail**，完整峰值门仍未决，`<100 ms` 瞬态覆盖、T3/T4/T5、缓存/排队/TEMP 预算、真实磁盘满和坏缓存恢复均不得记通过。`R5` 的新发行候选身份、构建、集成准入和正式复测需单独授权；沿用冻结 `Q6-0` 的每场景 `3` 对有效 `AB/BA` 串行运行，不因结果追加配对、不改阈值、不移动 `U0`。本轮源码身份与差异归档只作修正证据，不冒充新发行候选。

**记录去向：** 本节保留在任务计划，不新增长期工程专题；修正实现、测试和文档的最终文件快照、逐文件 SHA-256、基点与差异归档于上述独立证据根的 `final-source-20261117-02/manifest.json`。文档相对路径目标已核对；原历史快照中指向 Q5f 已删除 `ItemCache` 文件的链接改为历史标记，不重写历史实现描述。首次源码归档因该既有失效链接而中止，`final-source-20261117-01` 保留为未完成尝试，不能作为最终身份。

### R5 新候选构建与正式复测（2026-11-17）

**范围与状态：** 用户授权按 `R1–R4` 修正构建新候选、完成集成准入并按冻结 `Q6-0` 正式复测。本轮未暂存、未提交、未推送，未安装替换，未启动或停止用户 `C:\software\keywordgacha\LinguaGacha\app.exe`，未访问真实远端或模型。`Q6-0` 的门槛、样本、场景、配对和 `U0` 均未改变；`Q6-2` 历史 fail 保持原样。

**候选身份与准入：** 以 `6acfbb6790e3189e6edd32551cf6725465232b09` 的 `git archive HEAD` 加当前 `9` 个工作树文件构建；`1929` 个 tracked 文件中 `1922` 个与 `HEAD` blob 逐字节一致，`7` 个差异均为任务文件，另有新增 `src/backend/agent/workspace/jsonl-writer.ts` 与 `.test.ts`，无额外残留。成功构建 `app.exe` SHA-256 `b880d204604565e87963d737d5edb95f1da6f7c926fc385adee2e38690a47ce3`、`app.asar` `9b1d1c84158482d8be7cf2f1843f05ccb2d449706928a953fc0dcb019709fd17`、zip `e2c9325d79874a679307ff96f0990e5f380397b972b0423279d37c97ed6be1d0`。首次构建因复制 `node_modules` 时递归排除了包内 `build` 目录、使 `typebox` 不完整而在 `typecheck` 失败；完整复制后重建成功，失败日志保留但不作为候选身份。集成准入 `93/93`、`0` 失败、正常退出；首次走查亦为 `93/93`，仅因证据范围仍写 `Q6-1` 而重跑为 `R5` 表述，最终证据采用后者。

**正式结果：** 正式样本 `917,793` 行 / `347,926,528` 字节 / SHA-256 `65b613af15f7ae8246877dd47e0ea418170d3aa2d392b481124e46029c6c5769`；T1、T2-cold、T2-after 各 `3` 对 `AB/BA` 串行，共 `18` 次，全部有效、`0` 检查失败、警告一致、工作区/成员/退出检查通过。

- T1：稳态内存中位降幅 `37.29%`（`U0` 极差 `9.04%`），收益门通过；打开 `+77.21%`、评估 `+78.77%`、提交更新 `-64.30%`；交互窗口中位 `+33.33%`（`14` vs `11 ms`，绝对 p95 `<100 ms` 但相对门未过），筛选 p95 `4,037 ms`（`U0` `216 ms`）未过。
- T2-cold：稳态降幅 `39.06%`（`U0` 极差 `2.57%`），收益门通过；打开 `+89.10%`、工作区导出 `+76.12%`，延迟门未过。
- T2-after：稳态降幅 `59.10%`（信息项，`U0` 极差 `37.65%`）；打开 `+98.66%`、工作区导出 `+63.28%`；reader 就绪 `+98.88%` 为信息项；`t2AfterReaderExport` 未过。
- 峰值：100 ms 进程树观察值 T1 `2,862.70 → 1,676.20 MiB`、T2-cold `1,882.14 → 1,667.37 MiB`、T2-after `2,015.66 → 1,677.17 MiB`；`<100 ms` 瞬态未覆盖，峰值门仍未决。

**判定：** `R5` 总判定为 **fail**。正确性、T1/T2-cold 稳态内存收益和正常提交通过；T1 打开/评估/窗口/筛选、T2-cold 打开/工作区导出、T2-after 打开/导出均未通过；峰值门未决，T3/T4/T5、缓存/排队/TEMP 预算、真实磁盘满和坏缓存恢复未验证。不得以内存收益或相对 `Q6-2` 的局部改善替代冻结门槛，本轮不建议交付或安装替换。

**与 Q6-2 的描述性对照（非正式门槛）：** T1 稳态降幅 `39.11% → 37.29%`、评估 `+89.54% → +78.77%`；T2-cold 工作区导出 `+184.79% → +76.12%`；T2-after 工作区导出 `+655.13% → +63.28%`，但打开仍为 `+75.60% → +98.66%`。说明导出路径改善明显，打开、评估和交互回退仍未解决。

**证据：** `C:\Users\bennyli\AppData\Local\Temp\opencode\lg-memory-query-r5-20261117-01` 下的 `identity/manifest.json`、`identity/candidate-source.json`、`identity/candidate-build.json`、`runs/`、`analysis/r5-analysis.json` 与 `analysis/r5-analysis-summary.txt`；旧 `q6-1`/`q6-2` 根只读未改。

### R6 打开路径修正与局部诊断（2026-11-17）

**范围与状态：** `R5` 判 fail 后按「继续推进」授权，本轮只做打开路径的隔离诊断与最小修复，并顺带修复回填的逐行容错边界。未重建发行候选、未执行正式 A/B、未暂存/提交/推送，未安装替换、未操作运行中的用户实例，未访问真实远端或模型。`Q6-0` 门槛、样本、配对与 `U0` 均未改变，`Q6-2`/`R5` 证据根只读未改。

**实现：**

- `prepare` 把 `project-item-duplicate-scope` 回填延迟到打开事务，并返回 `duplicate_scope_migration_pending`；打开方用本次已解析的条目补建，避免「打开前全量解析一次 + 事务内再解析一次」。
- 范围表改为批量重建：回填期间移除哈希索引、完成后立即重建；SHA-256 改用一次性 `crypto.hash`。
- 打开分支拆为 `plan_open_project_settings_alignment` 与 `apply_open_project_settings`：设置无需对齐且无内容迁移时完全不读条目；只有内容迁移时只读协调状态成员。
- 回填在有已解析条目时复用；否则走窄读取 `get_item_duplicate_scope_entries`，只取重复身份与状态，跳过公开条目校验与正文转换。
- 状态预过滤下推到 SQLite：排除三个已知非协调状态即可满足归一语义，缺失或未知状态与 `normalize_item_status` 一致按 `NONE` 参与协调；损坏 JSON 跳过，保持回填原有的逐行容错边界。

**验证：** `npm run typecheck`、`npm run check`、`npm run format` 与 `git diff --check` 通过；打开/迁移/读取定向回归 `4` 文件 `74` 项通过，含「无迁移重开不读条目」「旧工程事务内补建范围表并补记完成标记」「缺失与未知状态参与协调、损坏 JSON 跳过」「窄读取字段」。扩展回归 `src/backend/{database,project,cache,migration}` 共 `62` 文件 `502` 项通过；首次同命令为 `501/502`，失败项是真实 Electron 预览用例，单目录复跑 `236/236` 与整组复跑均通过，仅记负载相关不稳定候选信号，不认定根因、不提高超时。

**局部诊断（不是 Q6）：** 隔离证据根 `C:\Users\bennyli\AppData\Local\Temp\opencode\lg-r6-diag-startup-20261117-01`，冻结样本副本，`diag-startup.mjs manual` 与 `--u0-first` 交替串行，每次重新复制样本。最终源码六对打开耗时（候选 / `U0`）：`12.60/14.64`（`-13.9%`）、`14.05/12.84`（`+9.4%`）、`14.59/14.21`（`+2.7%`）、`13.98/13.90`（`+0.6%`）、`18.50/13.50`（`+37.0%`）、`17.58/13.60`（`+29.3%`）。候选中位 `14.29 s`、`U0` 中位 `13.75 s`，按中位为 `+3.9%`；两对超出 `+10%` 的样本都出现在样本副本被挤出页缓存之后。更早的同设计观察为 `15.36/19.41`、`15.23/15.93`、`16.75/14.00`、`16.62/12.89`、`13.47/13.43`、`17.22/14.91`、`14.96/13.37`。全部为单对局部读数，不作正式配对或门槛判定。

**归因：** 最终打开约 `13–18 s`，其中一次性范围回填约 `8.3 s`、事务提交与 checkpoint 约 `2.7 s`；回填要全量扫描 `917,793` 行的 `data`（`348 MB` 级读取），页缓存冷时该扫描单项就从 `1.7 s` 升到 `7.7 s`，`prepare` 与第二次打开也会被回填产生的 WAL checkpoint 拖到 `2–10 s`。`U0` 不建范围表，因此冻结门槛把一次性升级成本记在候选侧。已比较但未采用：SQL 内 JS 哈希回填（`10.85 s` vs `11.79 s`）、`cache_size` `8/32/64 MiB`、批量 `INSERT` 与关闭 `wal_autocheckpoint`，均无稳定收益。

**判定与后续：** 打开相对 `U0` 已从 `R5` 的 `+77.21%`/`+89.10%`/`+98.66%` 收敛到中位 `+3.9%`，但仍有 `+29%`–`+37%` 的冷缓存配对，且没有正式 `3` 对 `AB/BA`，不记通过。评估、导出、筛选与窗口未在本轮处理，`R5` 的 `+78.77%`/`+76.12%`/`+63.28%`、筛选 p95 `4,037 ms` 与窗口 `+33.33%` 仍为未解决项。峰值门仍为未决。当前打开差距主要由一次性迁移的整表扫描与写入决定；是否把一次性迁移成本移出打开路径或调整冻结口径，需要用户明确授权后再动。

**记录去向：** 跨模块的打开读取与回填时序意图补入 [BACKEND](docs/BACKEND.md) 的迁移条目；其余取舍（状态预过滤的归一语义、SQL 函数与缓存参数对比）留在本计划与代码注释，不新增长期专题。

### R6 评估、导出与工作台统计修正及候选重建（2026-11-18）

**范围与状态：** 继「R6 打开路径修正」后按「继续推进」授权处理 `R5` 暴露的评估、导出与工作台统计阻塞。本轮未暂存、未提交、未推送，未安装替换，未操作用户运行中的 `C:\software\keywordgacha\LinguaGacha\app.exe`，未访问真实远端或模型；`Q6-0` 门槛、样本、配对、`U0` 与旧 `Q6-2`/`R5` 证据根均未改变，正式 A/B 仍未执行。

**实现：**

- 评估：全量候选构建期关闭自动 checkpoint，约每 `120,000` 条在等待计算回包的并行窗口做一次被动回写，提交后恢复常规设置并一次回收；`sync_files` 在排序事实未变化时只接替映射，不重建视图；页面行同步改按负整数主键范围命中；提交期默认筛选复用构建期累计的结果码与术语缺失集合，不再回扫整代行；文件状态计数按 `data_version` 复用；计算线程改为单批预读，评估下一批与当前批写库重叠；会话目录改为同步创建，避免线程池繁忙推迟。
- 导出：条目流在检测到主键顺序与资产顺序一致时走无排序快路径，乱序时重新按资产顺序消费并截断重建；warning 页正文按条目 id 分块批量读取；warning 总数与分页 SQL 改为从 `query_row_outcome` 驱动并 `JOIN`/`GROUP BY` 去重，避免逐行 `EXISTS` 扫描。
- 工作台：新增共享只读聚合 SQL 与 `ProjectStatusCountsCache`，按 `items` revision 缓存并把同 revision 在途请求合并；首次全表聚合移到独立只读 worker，worker 在自己的连接中同一事务读取 revision 与计数，不再占用后端主线程或 reset/export 路径；线程故障后重建 worker。
- 清理：移除临时计时 `[agent-reset-timing]`、`[export-timing]`/`log_export_timing`、`[eval-timing]`、`warning-page-sql`、`warning-page-session` 及 `CacheManager`/`ProofreadingCache`/查询会话/适配器的 `timing` 注入与 `performance.now()` 记账；删除诊断根下 `13` 个 `bench-*`/`probe-*` 脚本。`.lg` schema、查询 schema、Q3 v1 `448 MiB` 与 schema v2 `768 MiB` 上限均未改，未新增 `file_path` 索引。

**验证：** `npm run typecheck`、`npm run lint`、`npm run check`、`npm run format` 与 `git diff --check` 通过；清理后定向回归 `11` 文件 `211` 项通过（workspace service/JSONL writer、cache manager/proofreading cache、query adapter/session、project database access、project summary、status-counts cache、status-counts worker integration、compute worker client）。临时计时移除前同组定向测试为 `42/42`，不重复计入。最终候选打包为 `app.asar` `65,651,511` 字节、SHA-256 `9240BD7B7AFA7B3F229A0157AFD98829F0D0E5DBD0B1574EB8ABCD1D3E277F01`，共 `541` 个条目，含 `build/dist-electron/project-status-counts-worker-entry.js` 与对应 chunk；打包后单次 `open-only` 冒烟为打开 `16,276 ms`、首次工作台 `9,935 ms`、reset `344/240 ms`、二次工作台 `15 ms`，确认独立 worker 能从 asar 加载；该次只作打包冒烟，不作性能证据。

**局部诊断（不是 Q6）：** 证据根仍为 `C:\Users\bennyli\AppData\Local\Temp\opencode\lg-r6-diag-startup-20261117-01`，冻结样本副本与 `U0` 应用隔离。带临时计时的同源候选 `open-only` 两次为：打开 `15,254` / 首次工作台 `8,778` / reset `354` / 二次 reset `344` / 二次工作台 `12 ms`，以及打开 `15,647` / 首次工作台 `8,332` / reset `371` / `344` / 二次工作台 `12 ms`。首次工作台聚合约 `8.3–9.9 s`，是可复现的一次性全表聚合，已移到独立 worker，不再阻塞 reset 或导出；二次工作台稳定在 `12–15 ms`，暂不扩大范围优化首次延迟。

`t2-cold` 单次总时长 `129,249 ms`、打开 `17,453 ms`、工作区 `108,747 ms`；导出一段（自 reset 起）为评估 `88,956 ms`（worker `85,973 ms`）、warning 页 `90,546 ms`、条目 `106,427 ms`、导出总计 `106,466 ms`，总时长落在旧候选 `118,635–138,222 ms` 的负载区间内。旧候选 `t2-cold` 工作区三次为 `96,239`/`104,371`/`119,678 ms`，相邻 `U0` 为 `102,679`/`108,228 ms`。当日相邻 `U0 → 候选` 一对：`U0` 总时长 `123,652 ms` / 工作区 `108,228 ms` / 打开 `11,820 ms`，候选 `121,561 ms` / `102,919 ms` / `13,865 ms`，工作区 `-4.9%`、总时长 `-1.7%`、打开 `+17.3%`；打开差异属于已知冷缓存波动，不能据此判定打开门。旧候选 `open-only` 的 reset 为 `10,760 ms`（其中 `delete-chat` `4,926 ms`），新候选 reset 稳定在 `344–371 ms`（`delete-chat` 约 `363 ms`）。

**判定与后续：** 本轮只收口评估、导出与工作台统计阻塞，不改变 `R5` 总判定 **fail**，也不宣称打开、评估、导出或交互通过。相邻单对 `t2-cold` 的导出已与 `U0` 基本持平（`-4.9%`），但仍是单对局部读数，不能替代冻结的 `3` 对 `AB/BA`。筛选 p95 `4,037 ms` 与窗口 p95 `+33.33%` 尚未处理，交互门仍会失败；峰值门、`<100 ms` 瞬态、T3/T4/T5、缓存/排队/TEMP 预算、真实磁盘满与坏缓存恢复仍未验证。正式复测须在最终候选身份、`U0` 冻结哈希、样本哈希和证据根隔离重新确认后另行授权。

**记录去向：** 工作台统计的独立只读 worker 与按修订缓存的跨模块意图补入 [BACKEND](docs/BACKEND.md) 的计算线程条目；导出排序快路径的重放契约保留在 `read_items_in_asset_order` 代码注释，其余诊断数字与未采用取舍留在本计划，不新增长期专题。

### R6 交互筛选修正（2026-11-19）

**范围与状态：** 针对 `R5` 正式复测暴露的常见筛选回退，在查询适配器内实现选择性 outcome 预取。未改 `.lg` schema、查询 schema、Q3 v1 `448 MiB` 与 schema v2 `768 MiB` 上限，未新增 `file_path` 索引，未访问真实远端或模型；`Q6-0` 门槛、样本、配对、`U0` 与旧 `Q6-2`/`R5` 证据根均未改变。正式 A/B 仍未执行，本轮不宣称筛选或交互门通过。

**归因：** `R5` 的 `hot-filter_outcomes` 中位 `3,869 ms`、p95 `4,041 ms`，而 `hot-filter_panel` p95 仅 `7 ms`。该动作每次 `list` 都完整构建筛选视图，即使只请求 `128` 行：`begin_list_view` 先以相关 `EXISTS` 统计整代命中数，自然序页面扫描再逐行探测 outcome，`publish_view` 又重复一次整代计数。`R5` 命中仅 `4,711` 行，慢点不在结果集成员写入，而在整代计数与逐行扫描；默认筛选命中 `454,337` 行时同样路径约 `14 s`。

**局部只读诊断（不是 Q6）：** 复制旧 `Q6-2` 预检残留的 `340,000` 行查询缓存到 `lg-r6-diag-startup-20261117-01/filter-plan-db` 只读使用，未改旧证据根。`EXISTS` 计数（`2` 个 outcome + 术语条件）约 `750–855 ms`，常量 `IN` 子查询约 `29–34 ms`；页面构建 `EXISTS` 约 `940–1,049 ms`，常量 `IN` 约 `110–123 ms`。但默认 `9` 个 outcome 的页面构建 `EXISTS` 约 `838 ms`、`IN` 约 `2,237 ms`，因此排除全局改为 `IN`。最终原型从 `query_row_outcome_code` 驱动：计数约 `32–40 ms`、预取 `2,010` 行约 `38–45 ms`；未加 `INDEXED BY` 的 join 约 `760 ms`，相关 `IN` 子查询可达 `274 s`，均不采用。

**实现：** 仅自然序、无搜索且无正文/文件/状态排序时尝试预取。先用 `INDEXED BY query_row_outcome_code` 对选中 outcome 做 `SELECT DISTINCT row_key ... LIMIT 20001` 探针，达到上限即停；未超限时按自然序回表并复用文件/术语条件，得到成员和精确总数，达到上限则返回 `null`，沿用原有整代扫描。预取成员按自然序保存在候选状态中，仍按调用方批大小写入视图；发布时因 `data_version` 已校验期间无事实变更，不再重复整代计数。超过上限、非自然序、文字搜索和正文排序路径保持原语义。

**验证：** 适配器新增行为测试覆盖重叠 outcome 去重、文件/内部路径与术语 miss 条件、空结果、非自然序与文字搜索不启用预取，以及 `20,001` 行宽结果集回退整代扫描并保持成员一致。查询适配器/会话/缓存与校对服务定向回归 `6` 文件 `133` 项通过；`npm run typecheck`、`npm run lint`、`npm run check`、`npm run format --check` 与 `git diff --check` 通过。

**判定与后续：** 本轮只完成实现与局部验证，不改变 `R5` 总判定 **fail**，也不替代冻结的 `3` 对 `AB/BA`。筛选 p95 仍待新候选复测；窗口 p95 相对回退未处理，峰值门、`<100 ms` 瞬态、T3/T4/T5、缓存/排队/TEMP 预算、真实磁盘满与坏缓存恢复仍未验证。正式复测须先重建候选、重新固化候选身份与 `U0`/样本哈希、隔离全新证据根并取得授权。

**记录去向：** 选择性预取的局部取舍保留在适配器代码注释与本计划，不新增长期工程专题；查询 schema、索引和跨模块契约未变。

### R6 交互视图复用与窗口正文批量读取（2026-11-19）

**范围与状态：** 在「R6 交互筛选修正」之上继续处理重复筛选和窗口交互回退。未改 `.lg` schema、查询 schema、Q3 v1 `448 MiB` 与 schema v2 `768 MiB` 上限，未新增 `file_path` 索引，未访问真实远端或模型；`Q6-0` 门槛、样本、配对、`U0` 与旧 `Q6-2`/`R5` 证据根均未改变。正式 A/B 仍未执行，本轮不宣称筛选或交互门通过。

**实现：**

- 选择性 outcome 预取继续只在自然序、无搜索且无正文/文件/状态排序时启用；超过 `20_000` 行仍回退整代扫描，未全局把 outcome `EXISTS` 改为 `IN`。
- 新增活动视图复用：同一适配器、活动视图仍有效、规范化筛选/排序/搜索一致、`data_version` 未变化且正文身份未变化时，重复列表请求直接读取现有视图窗口；`view_id` 保持不变，窗口起点、计数与锚点仍按本次请求计算。复用记录只在 `publish_view` 成功后写入；`invalidate_active_view`、当前代 `delete_generation`、`data_version` 变化或查询身份变化时失效并重建。
- 查询身份排除窗口位置，只包含成员集合与顺序的决定因素；正文身份只在搜索激活或正文字段排序时纳入，自然序成员继续由 `data_version` 约束。
- 列表窗口与 `items_by_row_ids` 的正文改为一次批量读取：会话端口实现 `readItemTexts` 时按窗口一次取回，缺省时回退逐条 `readItemText`；缺失正文仍按内部不变量报错。warning 页复用同一批量读取入口。

**验证：** 查询适配器/会话定向回归 `2` 文件 `48` 项通过，覆盖相同查询复用同一 `view_id`、窗口位置变化、行事实变化后重建且旧视图窗口失效、只保留一个活动视图成员、窗口与 `items_by_row_ids` 批量正文读取及 `readItemTexts` 缺省时回退逐条读取；`npm run typecheck`、`npm run lint`、`npm run check`、`npm run format` 与 `git diff --check` 通过（仅 CRLF 提示）。最终候选 `app.asar` 为 `65,657,641` 字节、SHA-256 `5D2185802DA84DC1B4ED91ED7C032C0D5116832BC4ED6CF5383F457741F38036`、共 `541` 个条目，`package.json` SHA-256 为 `57D004871F1722E52E342BE54F4E92CD13C5C48E578A32AB0D4A1A5F324384BA`；已替换隔离候选应用中的 `resources/app.asar`，上一候选 `7D58C26CD593C16A48B0019784A5E2D71A1AE0E8520FC7543E7201A9D9689636` 备份为 `app.asar.r6-before-windowbatch`。解包核对 `backend-services` chunk 含 `read_reusable_list_view`、`active_view_reuse` 与 `create_item_text_lookup`。

**局部诊断（不是 Q6）：** 新隔离证据根 `C:\Users\bennyli\AppData\Local\Temp\opencode\lg-r6-windowbatch-diag-20261119-01`，样本 SHA-256 `65B613AF15F7AE8246877DD47E0EA418170D3AA2D392B481124E46029C6C5769`，候选 asar 哈希与上项一致。默认视图 `454,337` 行且首窗 `128` 个 row id 与 `R5` 冻结成员一致；筛选视图 `4,711` 行，成员摘要 SHA-256 `49E010129B7932CEDD94D70D7AEF3354324305A27FB2359742ACB0E3AA3E2713`；重复筛选请求只产生一个活动视图。在该次单实例诊断中：`filter_outcomes` 中位 `9 ms`、p95 `11 ms`；`filter_panel` p95 `7 ms`；`window_scroll` p95 `10 ms`、`window_jump` p95 `11 ms`；`open_to_loaded` `14,498 ms`、`sync` `75,905 ms`、默认列表 `9,039 ms`。同根前一次诊断在未批量读取窗口正文时为 `filter_outcomes` p95 `77 ms`、窗口 p95 `17/12 ms`；本次窗口样本均返回 `128` 行。该对比受本机负载影响，只作局部归因，不作正式配对或门槛判定。

**判定与后续：** `R5` 总判定仍为 **fail**，本轮不以局部 p95 或相邻读数替代冻结的 `3` 对 `AB/BA`。筛选与窗口的绝对 p95 已在本次诊断低于 `300 ms` / `100 ms`，但相对 `U0` 的 `≤ +20%` 变化仍需正式配对确认；打开、评估、导出亦未在本轮重新做正式配对。峰值门、`<100 ms` 瞬态、T3/T4/T5、缓存/排队/TEMP 预算、真实磁盘满与坏缓存恢复仍未验证。正式 Q6-0 复测须重新确认候选身份、`U0` 冻结哈希、样本哈希与证据根隔离后另行取得授权。

**记录去向：** 视图复用、预取回退与窗口正文批量读取的局部取舍保留在适配器/会话代码注释与本计划；查询 schema、索引与跨模块契约未变，不新增长期工程专题。

### R6 正式复测中止、修复与重跑结果：backend runtime worker 退出（2026-11-19—2026-11-20）

**范围与状态：** 按冻结 `Q6-0` 在独立证据根 `C:\Users\bennyli\AppData\Local\Temp\opencode\lg-memory-query-r6-20261119-01` 完成身份预检 `20/20` 后启动 `T1`。`T1` pair 1、pair 2 为有效 `AB/BA` 运行；pair 3 的 `U0` 有效，候选在 `evaluation-start` 后调用 `/api/proofreading/query` 的 `sync` 时出现 `TypeError: fetch failed`（仅 `4 ms`），同一时刻主进程工作集约 `707.5 → 315.3 MiB`，判定 backend runtime worker 退出，属于产品失败。`T1` 因此不能通过，正式复测已暂停，`T2-cold` 与 `T2-after` 未启动。失败尝试的重试 `r6-t1-p3-candidate-retry1` 虽然完整跑完，但不能追认为有效正式样本。

**证据与归因：** 失败尝试 `runs/r6-t1-p3-candidate/evidence.json` 记录 `checks=8`、已有 `1` 项 `product` 检查通过、`failures=[]`、`unhandledError=TypeError: fetch failed`；`sample-tree.csv` 在 `25.4–25.5 s` 出现上述工作集下降，早于有效运行中同类的缓存代释放时点。backend runtime 是 Electron main 内的 `Worker`，退出会关闭 HTTP 监听并释放主进程内存；`onUnexpectedExit` 只显示原生对话框并退出，不写业务日志，因此该次失败没有留下 worker 异常栈。应用日志无异常，Windows 事件日志无 `Application Error`，`Crashpad` 无转储，暂不归因驱动或资源预检。已发现 `run-pairs.mjs` 的 `isDriverOnlyFailure()` 只检查 `failures`，把带已通过 `product` 检查的异常误判为 driver-only 并自动重试；已改为存在 `product` 检查时不得视为 driver-only。该修正只影响后续重试分类，不改写已发生的 `T1` 证据。

**根因与修复：** 用带 `worker_exit` 追踪的隔离诊断构建复现：`diag-worker-exit-03` 在 `open-done` 后约 `5 s` 退出，`shutdown.main.20240.log` 记录 `InformationalError: socket idle timeout`，栈位于 Undici 的 `onHttp2SessionIdleTimeout`。Undici 8 在未显式设置 `allowH2` 时默认把 h2 加入 ALPN；远端协商 h2 后，空闲会话超时以未处理异常销毁底层 socket，直接终止 backend runtime worker。`ProxyHttpClient` 的直连、HTTP 代理与 SOCKS5 连接池现统一传入 `allowH2: false`，只协商 HTTP/1.1；新增连接池选项回归测试。`BackendRuntimeClient.handle_exit()` 同时把退出消息与栈写入 `shutdown.main.<pid>.log`，正常停止不写，便于后续同类故障留证。定向验证：`proxy-http-client.test.ts` 与 `backend-runtime-client.test.ts` 共 `27` 项通过，`typecheck`/`lint`/`check`/`format` 通过。修复后的新候选在隔离诊断构建中完成 `diag-worker-exit-05` 有效运行：打开 `16,106 ms`、评估 `65,682 ms`、窗口 p95 `9 ms`、筛选 p95 `15 ms`、退出码 `0`，未出现 worker 退出；修复前的 `diag-worker-exit-04` 同样完整有效，说明该问题为间歇触发，仍需正式复测确认。

**下一步：** 新候选 `app.asar` 为 `96C4043BC3DAB5027EB836C7B213A5C0B08C4BD22E588603637FBF0DE1B4652D`（`541` 条目），`app.exe` 保持 `B880D204604565E87963D737D5EDB95F1DA6F7C926FC385ADEE2E38690A47CE3`。按 `Q6-0` 重新固化候选、`U0`、样本哈希与全新证据根，取得新的正式复测授权后从 `T1` 起重跑全部配对；本轮 `T1` 已采集的两次有效配对不追认。

**正式复测重启与结果（2026-11-20）：** 用户已确认继续。新证据根 `C:\Users\bennyli\AppData\Local\Temp\opencode\lg-memory-query-r6b-20261120-01` 已完成候选 `app.asar` `96C4…`、`app.exe` `B880…`、`U0` 双哈希、样本 `65B613…` 与三份配对计划核对，身份预检 `20/20` 通过；旧 R6 根已列入隔离清单且不再使用。正式 `Q6-0` 按 `T1 → T2-cold → T2-after` 串行完成 `18` 次运行。该 `18` 次运行退出码均为 `0`，应用均正常退出，未再出现 backend runtime worker 退出或 `fetch failed`；此前 h2 空闲会话超时修复在正式样本中未复现。随后获授权的 `T2-cold` pair 2 补跑中，候选 `retry1` 有效，U0 `retry1` 出现 `fetch failed` 并退出（见下）。

`T2-cold` pair 2 候选 `r6-t2-cold-p2-candidate` 仅因 tree sampler 最大缺口 `850.7 ms`（主进程 `855.7 ms`，发生在启动后约 `23 s`，当时主机 CPU 负载 `31–34%`）被判无效；该次 `34` 项检查中产品检查均通过，工作区比较与警告总数 `8104` 一致，属于测量有效性失败，不是产品正确性失败。按冻结规则保留原证据、未改写也未自动补跑；该场景因此只有 `2` 对有效配对，正式 `3` 对条件未满足。

|场景|`U0` 稳态 MiB|候选稳态 MiB|逐对降幅|中位降幅|稳态收益门|
|---|---|---|---|---|---|
|T1|`1062.36` / `1071.95` / `1153.96`|`557.26` / `574.63` / `686.48`|`47.55%` / `46.39%` / `40.51%`|`46.39%`|通过（`U0` 极差 `8.54%`）|
|T2-cold|`1168.50` / `1434.66` / `1500.73`|`689.75` / `619.79`（`retry1`，无有效 U0 配对）/ `700.84`|`40.97%` / 未形成有效配对 / `53.30%`|`47.14%`（`2` 对）|可用配对通过；正式 `3` 对不完整|
|T2-after|`1191.67` / `1119.10` / `1391.52`|`688.00` / `671.82` / `685.67`|`42.27%` / `39.97%` / `50.73%`|`42.27%`|不设收益门，仅报告|

**耗时门（逐对变化中位数）：** `T1` 打开 `+24.35%`（`16,133 → 18,448 ms` 中位）不通过，评估 `-1.41%` 通过，保存更新 `-58.21%` 通过；`T2-cold` 打开 `+13.93%` 不通过，工作区导出 `-9.67%` 通过；`T2-after` 打开 `+16.93%` 不通过，已有 reader 后读取 `+3.52%` 通过，工作区导出 `-15.83%` 通过。未计门的读数仍显示首窗口 `+1,797.75%`、首窗成员 `+115.34%`、新视图 `+88.97%`，不能据此宣称读取路径整体回退已关闭。

**交互门：** `T1` 窗口 p95 候选 `18` / `26` / `11 ms`，`U0` 为 `12` / `9` / `9 ms`；逐对变化中位数 `+50%`，绝对上限 `≤100 ms` 通过，但相对 `≤+20%` 未通过。筛选 p95 候选 `12` / `18` / `18 ms`，`U0` 为 `202` / `262` / `226 ms`；中位变化 `-93.13%`，绝对 `≤300 ms` 与相对门均通过。筛选修复的收益明确，但窗口相对门仍未关闭。

**正确性、峰值与总判定：** 所有有效运行的警告总数均为 `8104`，工作区 `entry`/`extra` 比较、`T1` 成员一致性、编辑行存活和正常退出均通过。原 `18` 次运行中唯一无效样本为上述采样缺口；授权补跑后候选 `retry1` 有效，但 U0 `retry1` 为产品失败，故 `T2-cold` 仍只有 `2` 对有效配对，正式 `3` 对条件未满足。观测到的进程树峰值仍低于 `U0`（`T1` 中位 `2735.41` → `1181.91 MiB`，`T2-cold` `1725.10` → `1216.61 MiB`，`T2-after` `1749.33` → `1202.13 MiB`），但 `<100 ms` 瞬态未覆盖，正式峰值门保持 **未决**。`postcheck` 的身份、隔离、目录与计划检查通过；“全部 `18` 次有效”和“授权替换对完整有效”两项因 U0 `retry1` 失败为假；`analysis` 总判定仍为 **fail**。未验证项继续保留：T3/T4/T5、恢复项、`<100 ms` 峰值与真实远端/模型。若要补齐 `T2-cold` 的正式 `3` 对条件，需再次明确授权；本轮按冻结规则未自动追加第二次重试，最终收口见下。

**授权补跑结果（2026-11-20）：** 用户授权对 `T2-cold` pair 2 按原 `AB` 顺序补跑一次，运行 ID 为 `r6-t2-cold-p2-candidate-retry1` → `r6-t2-cold-p2-u0-retry1`，原证据与门槛均未改。候选 `retry1` 有效：`34` 项检查全部通过，稳态进程树私有提交 `619.79 MiB`，警告总数 `8104`，工作区比较一致。随后 U0 `retry1` 在 `workspace-start` 后 `7 ms` 出现 `TypeError: fetch failed`，应用以 `EXIT 1 null` 退出，证据记录 `unhandledError`、无检查失败；主进程线程数在启动后约 `21.4 s` 从 `60` 降到 `55`，私有提交约 `1306 → 1161 MiB`，`10:23:05` 进程树降到 `2` 个进程。未发现 Windows `Application Error` 或 Crashpad 转储；U0 构建没有 `worker_exit` 追踪，无法取得异常栈。该曲线与已定位的 backend runtime worker 退出特征相符，但只能记为 U0 侧产品失败，不能据此断言具体根因。由于替换对必须两侧同时有效，候选 `retry1` 不进入正式配对；`T2-cold` 仍只有 `2` 对有效配对，正式 `3` 对条件未补齐。按冻结规则未自动进行第二次重试。

**收口（2026-11-20）：** 用户确认接受当前结果，`T2-cold` 以 pair 1 与 pair 3 的 `2` 对有效证据收口，正式 `3` 对条件不再补齐，放弃第二次完整替换对。总判定保持 **fail**，不因补跑候选单侧有效而改变；候选 `retry1` 的读数仅作为诊断证据保留，不进入正式配对，也不计入收益或延迟门槛。本次证据根、原 `18` 次运行、补跑两侧证据与 `analysis`/`postcheck` 结果均按现状保留，不改写、不删除。若后续重新启动 `Q6-0` 复测，须使用新证据根、重新确认候选与 `U0` 身份并单独授权，不复用本轮补跑。

## 6. 性能评估协议（Q6-0 已冻结，Q6-2 与 R5 已执行）

本节是后续协议，不追认既有 Q1 为正式验收。已有运行的实际配置和缺口见 §1.1；增加采样、环境记录或驱动门须在新证据根进行，不能补写旧轮数据。冻结记录见「Q6-0 验收协议冻结」；冻结后若改变门槛、样本或方法，须生成新的协议身份并重新授权。

### 6.1 场景与样本

|场景|观察区间与目标|
|---|---|
|T0 打开工程|打开事务、预过滤/重复协调、安装后空闲；不能只计 reader 同步|
|T1 冷校对与热查询|首次完整评估、首窗口；固定筛选/排序/搜索序列、连续滚动、远处跳转、锚点和上下文；随后空闲|
|T2 工作区快照与 JSONL 导出|冷状态直接准备完整快照、已有 reader 后导出分别测；包含实际格式投影、写盘、原稿准备和清理，不等于译文生成|
|T3 连续局部变更|同进程至少 5 轮正常提交、查询与快照刷新；观察单次保存是否全表化、缓存预算与平台趋势|
|T4 重建与失效|规则/语言/格式上下文变化、文件重排、完整条目替换、PDF 增量、切工程；观察两代重叠与取消|
|T5 任务消费者|本地确定性批量规划/提交、质量统计；覆盖目标、上下文、token 边界和任务结束后回落|

- 小型语义夹具覆盖空工程、稀疏/大主键、多文件、同名内部路径、嵌套姓名、非空 `extra_field`、长单条、无警告/全警告、多个警告/术语同时命中、TXT/PDF 混合。
- 真实小工程从小型自有源文件创建；超长单条等压力夹具单独标识，不与普通小工程合并。样本清单同时记录条目、正文与资产体积、规则规模及结果密度，不用行数推断加载/解压/原稿准备成本。
- 只读核对发现：历史 `lg-p3-p1-20261106-01/fixtures/m1-2000.lg` 为 `192,303,104` 字节，约 `183 MiB`；`make-fixture.mjs` 复制母本后只裁剪 `items`，保留原 `assets`。依据为该归档的 `S0-manifest.md`「附加夹具」与生成脚本；其旧 A/B 身份仍成立，但不能当作真正的小资产基线，也不能悄悄改写旧样本来修正这个限制。
- 中等合成样本建议 `100,000` 行验证规模增长、连续操作与缓存预算；大样本复用已冻结的 `917,793` 行工程的独立副本，先验证哈希和合法使用范围。样本无 PDF/姓名/复杂元数据的限制必须保留，另用自有夹具补覆盖。
- 同行数另设不同文本长度、较多证据和较多文件分组，防止只对短 TXT 的容器开销优化。
- 冷分为新进程/无查询缓存、会话热命中和 OS 文件页缓存状态；不把新进程宣称成磁盘物理冷启动。不清用户 OS 缓存、不修剪工作集制造收益。

### 6.2 指标与采样

- **主指标建议：** 完成规定操作后固定空闲窗口末段的进程树私有提交；同时单列 main PID。目标是长期总占用，不以 `heapUsed` 下降或另一个进程增大代替。
- 每个规定终态在操作完成标记 `t_done` 后观察至少 `60 s`，基础稳态窗口明确为 `t_done + 40 s` 至 `t_done + 60 s`，按同一 tick 汇总进程树私有提交后取中位数，并报告斜率和极差；不以采样器启动零点代替操作完成时间。稳定性判定和延长上限在采集前冻结，延长时仍保留基础窗口及延长结果，不挑最好端点。
- 同时报完整区间峰值私有提交、主进程和进程树工作集、负载耗时、单动作延迟分布、CPU、读写字节、数据库/临时文件/WAL 峰值与最终残留。工作集合计可能重复共享页，不能直接当独占物理内存。
- 主进程采样优先复用已验证的独立采样器，目标间隔 `50 ms`，绑定本轮独立可执行路径与 PID，记录实际间隔和缺口。进程树按同一 tick 的 root 与所有后代逐 PID 合计，不能只合计名为 `app.exe` 的进程，也不能叠加各 PID 在不同时间的最大值；线程不另加 RSS，采样器、mock 和比较器不计入产品树。
- 历史 `sample-tree.ps1` 的目标间隔为 `1 s`，另有枚举耗时；可用于稳态和粗粒度趋势，不能据此排除短寿命子进程或短峰值。`Q0b` 只验证历史 `1 s` 覆盖和采样成本；正式峰值门若依赖更密的树采样，先验证短寿命进程补充采样，再以同一方法配对。覆盖不足时峰值结论为未决，不能用约 `50 ms` 的主进程峰值替代完整进程树峰值放行。
- 热窗口和常见查询按动作分别统计，每个受验收动作每轮至少 `30` 次，固定参数、命中规模、顺序、预热及计时边界，记录样本数、中位数、p95 和最大值。`window`、`row_ids_range`、`row_index`、`items_by_row_ids`、`context`、`filter_panel` 分开；筛选、全文/正则、正文排序另列。混合动作总数/分位数只作附录，不能替代动作门。
- 冷同步、完整导出和规则重建分别计时；首次保存与后续同类保存分开。主指标终态也须绑定实际完成的操作（例如本轮 T1 是保存及旧/新视图检查之后），不能改称纯评估后稳态。不得通过提前预热重复组、换保存对象或大量热命中掩盖冷成本。
- 若另获可选诊断授权，再记录实际线程身份与各 isolate 的 `heapUsed`、`heapTotal`、`external`、`arrayBuffers`；后两者有包含关系，不相加。长循环在工作量检查点取样，不能只靠被阻塞的 timer。相邻阶段的进程读数不直接证明容器成本，诊断结果不混入无探针正式 A/B。
- SQL 记录代表查询的 `EXPLAIN QUERY PLAN` 与实际耗时/扫描范围，不能把“用了索引”当作最终内存和速度证据。连接页缓存预算、排序 spill 与缓存命中率同时记录。
- 正式比较使用无探针、无强制 GC 的相同发行构建条件。GUI 的 main/Backend Runtime/compute 和工作区脚本进程都纳入拓扑清单；孤立 Node 原型仅用于机制诊断。

### 6.3 验收门槛（Q6-0 已冻结）

以下门槛适用于 Q6 正式 A/B，冻结时已见到 Q1/Q5 既有结果，仅适用于新轮次，不追认旧运行。未通过任一项不得建议交付；单项未验证只能记未决，不能用其他收益抵消。

|项目|冻结门槛|
|---|---|
|正确性|第 3、7 节全部通过；数据、证据、顺序、修订与失败语义不变；工作区 T1 同根同构建绑定及 reset 检查可靠|
|最终稳态收益|大工程 T1 冷校对、T2 冷工作区的进程树私有提交中位数相对 `U0` 至少下降 `20%`，且大于 `U0` 同场景三轮读数的极差；两项取严格者|
|其他内存|完整运行峰值私有提交回退不得超过 `max(10%, U0 同场景峰值极差)`；小工程、任务收尾和连续轮次不得持续增长或转移占用|
|负载耗时与保存|打开、评估、导出、规则重建、规划和正常提交的中位耗时相对 `U0` 回退不超过 `10%`；中位低于 `50 ms` 的动作使用 `+10 ms` 绝对容差；p95 另报，不替代中位门|
|交互延迟|热窗口 p95 `≤100 ms`；常见无正文扫描筛选 p95 `≤300 ms`；相对 `U0` 回退不超过 `20%`；全文、正则和正文排序单列，不混入此口径|
|资源与恢复|缓存、排队量和临时磁盘遵守冻结预算；取消或关闭从请求到完成最大 `10 s`，无挂起；磁盘满和坏缓存不损害 `.lg`、不返回错误修订；无崩溃、OOM 或退出残留|

Q6-0 同时冻结了配对、样本、采样窗口、噪声和失败语义，见「Q6-0 验收协议冻结」。采集后不得因结果方向临时放宽门槛；若产品代码变化，须重新核对候选身份和适用正确性检查。

### 6.4 配对、环境与证据

- `Q0` 的单轮摸底按 §5 的子阶段门执行，不强制提前重跑完整矩阵。`Q1` 起先小样本正确性，再视必要性和授权至多一对代表性大样本机制检查；最终候选对 T1、T2 冷工作区、T2 已有 reader 后导出三种负载分别执行 `3` 对有效正式运行，按 `AB/BA` 交错顺序串行执行，不合并冷/热结果。其他高成本场景先一对风险检查，不据一对宣称统计性收益；是否扩展由冻结协议决定。
- A/B 使用相同输入、资源、依赖、Electron/Node/V8、构建参数和驱动；隔离应用根、工程副本、用户数据、Chromium 目录、日志、端口与查询缓存目录。无关现有工作区改动在两侧一致。
- 运行清单显式记录角色、源码快照、精确产品差异、构建/资源哈希、驱动版本、样本及协议版本，不只写 A/B 或版本号。固定 `U0`、上一已通过候选、本阶段候选分开；本阶段无上一已通过候选，Q1/Q5 均不能自动占用该角色。复用旧构建须引用其构建对应证据，不能因当前源码/计划变化就重标旧构建身份。
- 冷 T2 必须绑定同证据根、同构建、同未编辑输入修订的已完成 T1 相应警告基准，并核验绑定文件哈希；不得跨根、跨候选或回退历史预期。Q1 本轮的 B 绑定仅证明 B；未来要验证候选，须为候选另列 T1/T2 与 reset 身份，不改旧轮应用根或偷换预期。
- 不停止用户实例。每次新运行在启动前、主要阶段边界和退出后实际保存环境记录：时间、OS/CPU/内存与运行时版本、可用内存/提交压力、相关磁盘余量及并行负载概况，同时记录采样缺口；不读取无关进程的敏感命令行或用户配置。汇总应引用真实文件和哈希，缺失须列缺失，不能留下不存在的 `environment-*.json` 声明。受当前并行负载严重干扰时按预定规则暂停或报告阻塞，不事后把坏结果挑作无效样本。
- 原始采样、构建身份、输入哈希、阶段标记、正确性 canonical、SQL 计划、取消和清理日志写入批准临时根 `C:\Users\bennyli\AppData\Local\Temp\opencode` 下新的 `lg-memory-query-<阶段>-<运行标识>` 目录。复用旧驱动前先验证契约，不修改旧证据目录。输出比较使用应用退出后的独立比较器，优先流式计算哈希与首个差异，不在测量时同时物化 A/B 大结果。
- 正确性不等价、崩溃、OOM、取消失效是产品失败，不作无效样本。驱动或资源预检故障最多修正重试一次，保留原尝试；性能噪声复测按 Q6-0 冻结规则处理，不自动补跑。

### 6.5 下一次运行前的准入与冻结结果

以下不是本次运行授权，也不要求为 Q1 收口立刻补跑。小型机制测试与正式 A/B 分层准入，避免为了核对一个单点先建设整套性能平台。`Q6-0` 已冻结正式门槛与参数，执行时引用「Q6-0 验收协议冻结」，不得另立口头阈值。

|范围|开始前必须满足|
|---|---|
|任何新的应用运行|明确目的、候选/参考角色、场景与运行次数；授权应用/样本/新证据根；锁定身份；驱动反例与小样本正确性通过；端口、路径和资源预检通过；环境记录及退出清理可核对|
|声称工作区正确性|除上述项外，entry/extra ID 完整性与内容、姓名/元数据比较、短 `fp` 语义、同根同构建 T1 绑定及 reset 检查可靠；只测 T1 不因此被强迫补 T2|
|使用完整进程树峰值门|先用测试自有短宿主验证发现/绑定/退出采样，以及与树 tick 的时间对齐、去重和采样成本；不能直接把子进程单独最大值加到树峰值。未覆盖则只报观测峰值，完整峰值门保持未决|
|正式收益/回归验收|使用 §6.3 已冻结门槛；按 Q6-0 的 `3` 对有效运行、`AB/BA` 顺序、噪声判据和失败语义执行；达到上限仍不清楚则记未决，不自动加对或重试成本失控|

Q6-0 已填成可执行规则的参数：

- **配对与噪声：** 每个场景计划 `3` 对有效运行，按候选/参考角色计算相对变化，以各对变化的中位数汇总，同时报告参考侧三轮极差和全部单对读数；不因结果方向追加对数，仅对无效预检保留原尝试并最多重试一次。
- **稳态与采样：** 保留 `t_done + 40…60 s` 基础窗口，有效 tick 至少 `95%`、最大缺口不超过 `500 ms`；极差或斜率不满足时延长一次至 `t_done + 120 s`，仍不满足记未决，不挑选窗口。
- **阶段预算与覆盖：** 正式收益门只在大样本 T1/T2 入口判定；小/中样本用于正确性和趋势，其他高成本场景只做一对风险检查。业务代码变化生成新候选身份，`U0` 不移动；Q6-1/Q6-2 分别授权。

若只申请新的机制检查，应明确豁免了哪些正式项、能回答什么以及不能作何种验收结论；不能把尚未解决的测量限制包装成通过。

## 7. 测试与验证入口

遵循 [WORKFLOW](docs/WORKFLOW.md)、[project-test](.codex/skills/project-test/SKILL.md) 与[跨边界测试](.codex/skills/project-test/references/cross-stack-boundaries.md)。本节列后续验证安排，不将以下命令记为本次已执行；历史驱动测试、产品测试源码覆盖和已核对的产品运行日志须分栏记录。Q1 收口先核记录，再决定是否另行授权补测。

### 7.1 复用与补齐

|变化|已有入口及新增覆盖重点|
|---|---|
|批次和边界隔离|`item-cache.test.ts`、`compute-worker-client.test.ts`、`compute-worker-entry.test.ts`、`compute-worker-task.test.ts`、`compute-worker-integration.test.ts`；真实线程单批背压、FIFO、取消、退出重建|
|正文/评估拆分与查询|`proofreading-reader.test.ts`、`proofreading-cache.test.ts`、`proofreading-query-service.test.ts`；独立预期与冻结旧构建结果，不只比较共用实现输出；补源先提交时的修订错配、旧计数扣减、源/响应嵌套隔离及失败代清理|
|SQLite 语义|`project-database-access.test.ts`、`database-operations.test.ts` 及新查询缓存的同名测试；真实文件、事务、锁、磁盘失败、连接作用域、未发布代不可见|
|列表契约|完整有序 ID、总数、空窗口、旧 `view_id`、普通编辑后成员不变但内容更新、结构变化失效、锚点、反查、上下文、PDF 混排|
|文本语义|`list.ts`、`text-pattern.ts`、`literal-matcher.ts` 的测试及调用者；全半角、组合字符、`ß/ẞ`、希腊词尾、姓名、空白、正则和同值排序兜底|
|事实提交与统计|`project-write-store.test.ts`、`project-committed-change.test.ts`、`project-lifecycle-service.test.ts`、`project-summary-service.test.ts`；重复协调、统计、提交后失败和事件回流|
|工作区与预演|`workspace/service.test.ts`、`agent-workspace-write.test.ts`、`workspace/runtime/bootstrap.test.ts` 及工具消费者；字节/指纹/计数一致、修订漂移中止、文件清理|
|批量规划与质量统计|`batch-translation-project-store.test.ts`、`core/batch-translation-runner.test.ts`、规划与统计直接调用者；目标固定、跨批上下文、合并结果及失效|
|真实产品边界|`GuiBackendBootstrap`、Backend Runtime、Gateway、生命周期与 native 清理相关测试；区分 `in_process` 业务测试、真实 compute 线程测试和完整 GUI 拓扑证据，隔离 Electron 中验证资源、句柄和关闭|

不新增依赖内置技能具体名称、数量或正文的测试；使用测试自有资源。可调缓存预算测试断言边界和行为，不用内部字段名或当前常量值代替业务证据。

### 7.2 按阶段执行

```powershell
npm test -- --project node <本阶段测试文件及直接调用者...>
npm test -- --project renderer <若异步交互契约受影响的测试文件...>
npm run typecheck
npm run lint
npm run check
npm run format -- --check <本阶段支持格式化的文件...>
```

- 源码阶段执行适用静态检查和目标测试；影响无法可靠界定时才扩大到完整项目。包含真实线程与 SQLite 的测试不得全部替换成 mock。
- `Q4`/`Q5` 涉及列表、异步与查询寿命，低层测试之外，追加隔离真实 GUI 走查：打开、筛选、排序、搜索、滚动/跳转、选区、编辑、上下文、PDF、切换与关闭。记录窗口/缩放和原界面作为视觉依据；本计划不主动改视觉。
- 正式产品 A/B 在另获构建/运行授权后执行，并复用既有资源准备入口；不等于运行安装版，不修改用户安装。
- 文档阶段只做路径、链接、范围和差异检查；Markdown 不在项目格式化脚本处理范围，不为本文件运行无关全仓测试。

## 8. 继续、停止和回退

|结果|决定|
|---|---|
|行为不等价或源/缓存修订错配|立即停阶段；定位拥有者与发布边界，不用性能收益抵消|
|小样本正确，正式收益未超过噪声|列为未决；按既定复测上限处理，不自动扩大样本或改阈值|
|JS 堆下降但进程树私有提交不降|只记录堆改善，调查原生/进程转移；不宣称长期占用目标达成|
|稳态降低但保存、全文查询或取消明显退化|停在上一个已通过候选，评估能否修复；需要放宽产品要求时请用户决定|
|只有峰值降低，稳态更高|不满足本次主要目标；不重复用旧 P1 峰值收益代替验收|
|收益成立且正确性、预算、延迟均通过|交付证据与候选清单，等待下一阶段或安装授权|

每阶段保留可重现的上一通过候选和本阶段差异。回退只处理本任务自己在隔离候选中的改动及明确拥有的缓存材料，不 `reset`/覆盖当前用户工作区，不回退 P1、不删除无关改动、不修改冻结报告。任何用户工程格式迁移方案均须先另获授权和验证恢复路径。

“上一通过候选”必须有对应审阅结论，不包含尚未确认保留的 Q1。后续允许以未证实收益的 Q1 为研究起点时，明确标注，不能用阶段累积便利替代正式相对 `U0` 的判断。

## 9. 当前交付与下一步

- [x] 阅读当前缓存、reader、数据库、事实写入口、消费者、相邻测试及工作流，形成风险与依赖清单。
- [x] `Q0a` 冻结 `U0`、消费者清单、契约矩阵与驱动规格；`Q0b` 小样本预检、`Q0c` 中样本及另获授权的 `Q0d` 大样本摸底已完成。
- [x] Q1 “先投影、后深克隆”单点实现与隔离候选构建完成；不是所有 Q1 动作均完成，也不等于候选已通过保留决定。
- [x] 新证据根的 preflight、一对 T1 及参考 B 冷 T2、分析/汇总/清理完成；旧失败证据保留。本轮没有 Q1 候选冷 T2 对照、热工作区配对或正式多轮验收。
- [x] 上一轮仅更新本计划，纠正状态、复制链、证据边界与后续门；不改产品、驱动、夹具、原始 JSON、构建或失败归档，不启动测试、构建、应用和性能运行。本轮 Q2b 定向验证见下项。
- [x] 按 Q1 收口清单只读核对产品测试运行记录与七文件差异，用户选择决定 C：作为未证实收益的研究起点保留，不作为通过基线；未追加运行或撤出代码。
- [x] 完成 `Q2a` 只读设计审查并获接受，确认源端口、修订一致性、旧计数贡献、完整代发布、隔离和预算边界。
- [x] 执行 `Q2b` 最小责任分离与针对性测试；修正 `src`/`dst` 排序瞬态后，`typecheck`、`lint`、`check`、本任务文件格式化检查与 `6` 文件 `75` 项定向测试通过。`Q2c` 评估后暂缓，收益未决。
- [x] 只读盘点 `node:sqlite` / `ProjectDatabase` 连接、PRAGMA、事务、取消、会话身份、临时文件原语、错误码与测试夹具，交付 `Q3` 只读设计门；未创建 SQLite 文件、未改产品代码、未运行测试或应用。
- [x] 用户裁决 `D3` 为 `A`：`Q3` 只验证磁盘机制、不接生产 reader，生产内存收益由 `Q4` 迁移查询后兑现；已同步修正 §4.1/§4.2/动作 4 措辞。
- [x] 冻结 `D1` 存放根、`D2` 连接/WAL、`D4` schema 版本、`D5` 错误码、`D6` 预算数值（连接数 1 写 0 读、`page_size=4096`/`cache_size=-16384`、`wal_autocheckpoint=1000`/WAL 64 MiB、单批 20,000 条/16 MiB、最多 2 代、磁盘空间按校准方法回填），定为 Q3 实现与适用对照的固定基准；**冻结不等于实现授权**。
- [x] 用户单独授权并完成 `Q3` 小样本机制实现与审查修复：新增 `src/backend/database/proofreading-query-cache.ts` 与 `.test.ts`（落在 `database/` 是因 `npm run check` 禁止 `cache/` 直连 `node:sqlite`）；修复清理边界、事务收尾、会话/代身份、代预算、WAL 观察与关闭重试缺口后，`23` 项新测试 + `7` 文件 `98` 项定向回归通过，`typecheck`/`lint`/`check`/格式化检查通过。不接生产 reader、不改 `ItemCache`/现有缓存链路、不构建/不启动应用/不跑性能，验证结果见「Q3 小样本实现」。
- [x] `D6` 磁盘空间绝对上限已按冻结方法校准并回填：用 Q0d `917,793` 行导出写两代真实磁盘投影，两代主库高水位 `355,450,880` 字节，上限 `448 MiB`；新增每批/发布/增量/回收边界的绝对上限检查与超限关闭/删库/`file.io_failed` 回归（`23` 项测试）。`Q3` 机制阶段收口；生产接线、迁移 reader、撤除常驻评估 Map 属 Q4 之后，须另行授权。
- [x] 完成 `Q4` 只读设计门（2026-11-13）：盘点生产查询入口、Q3 schema 差距、自然序/视图失效/搜索排序语义与热缓存边界；推荐共享语义核心 + SQL 适配器、schema v2、仅保留最新视图、Q4a—c 测试自有 SQLite、Q4d 生产接线。未改产品代码、未创建 SQLite、未运行应用/测试/性能；设计内容见「Q4 只读设计门」。
- [x] 按审阅后的授权补齐 `Q4` 契约：跨批身份复核、单候选与短事务发布、默认值/预算区分、完整输出边界、面板精确语义、独立预期及持续超限停止重建；只改本计划，schema/索引与未测预算仍为候选，该轮未冻结任何 `Q4` 决策或执行 `Q4a`；`Q4a` 随后单独授权并执行。
- [x] 用户单独授权并完成 `Q4a` 小样本实现：新增共享语义核心、测试自有 schema v2 查询适配器与混合夹具测试，reader 与适配器共用筛选/自然序/计数/面板语义；schema 入口拒绝不兼容版本与缺表/缺列/缺索引，不覆盖既有版本号；`6` 项新增测试 + `4` 文件 `39` 项定向回归、`typecheck`/`lint`/`check`/格式化检查通过。不接生产、不删 `item_by_id`、不跑生产性能/构建/应用。
- [x] 完成 `Q4a` schema v2 文本结构磁盘校准（2026-11-13，用户授权）：Q0d `917,793` 行两代投影，主库 `994,344,960` 字节、WAL 高水位 `309,902,312` 字节、SHM `622,592` 字节；`integrity_check = ok`，抽查 `1/6/289/643` 与源一致。该读数被判定为提交期整代重写导致的失败方向，`1,024 MiB`/`1,280 MiB` 未冻结；证据根 `...lg-memory-query-q4a-schema-v2-calibration-20261113-01`，校准测试已移除。
- [x] 裁决 `Q4-D2a`/`Q4-D2b`/`Q4-D2c`（2026-11-13）：WAL 配额沿用冻结公式 `64 MiB` 预留，并要求候选提交不整代重写；文本列统一改整数代理键（含 `generation_id`、`file_path`、`internal_file_path`、`row_id`、`status`、`outcome_code`）；结果不内联，只改整数 `outcome_key`。
- [x] 用户单独授权并完成 schema v2 整数键重构与重新校准（2026-11-14）：`proofreading-query-adapter` 改为 `10` 表 `11` 索引的整数代理键结构，提交只校验计数、落默认筛选并写 `complete` 标记；适配器测试 `6` → `8` 项，`4` 文件 `41` 项定向回归、`typecheck`/`lint`/`check`/格式化检查通过。两代校准主库 `335,638,528` 字节、WAL 高水位 `8,343,032` 字节，固定状态样本提交各只改 `1` 行且 WAL 不变；`917,793` 行全量自然序与源顺序一致。证据根 `...lg-memory-query-q4a-schema-v2-calibration-20261114-integer-keys`，校准测试已移除。
- [x] 用户批准并完成 `Q4a` 审查缺陷修复与复测（2026-11-14）：状态身份键/`sort_rank` 分离、事务快照回滚、比较器相等路径共享 `path_rank`、全扩展状态提交只改码表；适配器测试 `8` → `12` 项，`4` 文件 `45` 项定向回归、`typecheck`/`lint`/`check`/格式化检查通过。两代复测主库高水位 `335,642,624` 字节、WAL `8,343,032` 字节，提交 `query_row` 更新为 `0`；证据根 `...lg-memory-query-q4a-schema-v2-calibration-20261114-query-fixes`，校准测试已移除。
- [x] 用户单独授权并完成 `Q4b` 测试自有 SQLite 视图成员实现与磁盘校准（2026-11-14）：新增 `query_view`/`query_view_member`/`query_view_state`，验证窗口、行范围、行索引、锚点、候选分批不可见、短事务发布、取消/迟到、内容/页面增量、页面删除重编号、文件结构失效和分批回收；适配器测试 `12` → `15` 项，`4` 文件 `48` 项定向回归、`typecheck`/`lint`/`check`/格式化检查通过。两代 `917,793` 行 + 每代完整视图校准：主库高水位 `422,555,648` 字节、WAL `8,240,032` 字节、SHM `32,768` 字节；冻结公式候选 `512 MiB`、实测 WAL 口径 `448 MiB`，上限未冻结。证据根 `...lg-memory-query-q4b-view-calibration-20261114-01`，校准测试已移除。
- [x] 用户单独授权并完成 `Q4c` 测试自有 SQLite 文字搜索与正文排序（2026-11-14）：共享 matcher/`Intl.Collator`、原文/译文/姓名/页面范围、非法正则诊断、`src`/`dst` 升降序与自然序兜底、按视图隔离的 TEMP 运行表、多轮归并、工作区行/字符上限、取消、内容变化与正文缺源守卫；适配器测试 `15` → `23` 项，`4` 文件 `56` 项定向回归、`typecheck`/`lint`/`check`/格式化检查通过。见「Q4c 文本搜索与正文排序实现」。
- [x] 用户继续单独授权并完成 `Q4c` 的 TEMP 文件峰值与 Q0d `917,793` 行大样本校准（2026-11-14）：专用 `PRAGMA temp_store_directory` 测得 TEMP 峰值 `267,981,932` 字节（`255.57 MiB`）、持久高水位 `189,919,232` 字节，关闭后 TEMP 文件删除；全量 `src` 升序、`dst` 降序、原文搜索与搜索+排序全部成员对照独立预期 `0` 不匹配，`integrity_check = ok`。多轮归并所需工作区行数为 `1,048,865`（输入 + 最大归并组；该值是均衡层级估算，已由下项组合校准更正为 FIFO 口径 `1,704,514`），`1,000,000` 失败、`2,000,000` 通过。含 TEMP 的上限候选为 `768 MiB`（冻结公式）/`704 MiB`（实测 WAL），均未冻结。见「Q4c 大样本 TEMP 校准」。
- [x] 用户再单独授权并完成 `Q4c` 两代行 + 两完整视图 + 全量 `src` 排序 TEMP 的组合校准（2026-11-14）：单次运行合计峰值 `690,705,872` 字节（`658.71 MiB`），峰值时点为主库 `422,547,456`、WAL `12,392`、SHM `32,768`、TEMP `268,113,256`（全采样 WAL 最大 `37,112`）；两个视图成员共 `1,835,586`，排序候选在首个视图成员处取消，`integrity_check = ok`，关闭后 TEMP 清空、校准库删除。冻结公式含 TEMP 为 `757,802,344` 字节（`722.70 MiB`）→ `768 MiB`，实测 WAL 口径为 `698,933,512` 字节（`666.55 MiB`）→ `704 MiB`，均未冻结。确定性复算确认适配器按 FIFO 队列归并：`512` 次归并组、`3,502,947` 行输出、最大组 `786,721` 行、最低工作区行数 `1,704,514`。见「Q4c 两代 + 两视图 + 全量正文排序组合校准」。
- [x] 用户裁决 schema v2 绝对磁盘上限为 `768 MiB`（2026-11-14）：采用冻结公式含 TEMP 的 `757,802,344` 字节（`722.70 MiB`）取整值 `805,306,368` 字节，未采用依赖实测 WAL 的 `704 MiB`。组合峰值 `690,705,872` 字节（`658.71 MiB`）保留约 `109.29 MiB` 余量。
- [x] 用户已授权并完成 `Q4d` 生产接线实现与定向验证（2026-11-14）：`ProofreadingCache`/`CacheManager`、`AppPathService` 会话根、独占目录与崩溃残留回收、`state = unavailable`、错误映射和资源清理；生产查询路径不再引用 `createProofreadingReader`，`item_by_id`、`natural_row_ids` 和视图数组仅保留在共享 reader 测试 oracle。`6` 文件 `86` 项定向回归、`typecheck`/`lint`/`check`/格式化检查通过。大选择/警告导出/`items_by_row_ids` 响应峰值、PDF 页面预算、worker 正文传输与并发聚合仍未实测；`Q5`—`Q6`、构建/应用/性能/真实模型/远端仍未授权。
- [x] `Q5a`–`Q5e` 已实现并提交（2026-11-15—2026-11-16）：统计与工作台 SQL 聚合、事务内写入范围、有界工作区快照、有界质量统计窗口、任务启动窗口快照；`Q5d` 提交为 `c41b152c`，`Q5e` 提交为 `0a6e9c4c`。
- [x] 完成 `Q5` 剩余全量读口只读清点（2026-11-16）：区分常驻/重复全量读取与一次性 `O(N)` 瞬态，纳入 `CacheManager.readItemText()`、`ProofreadingCache.rawItem()`/`build_full()`，并建议新增 `Q5g` 处理两个远端按资产读取；见「Q5 剩余全量读口清点」。
- [x] 完成 `Q5f` 加载/提交迁移与撤 `ItemCache`（2026-11-16）：提交 `7d649d80`；计数快照与完整提交载荷、异步窗口条目读口、校对正文惰性只读分块读取、打开期一次性预过滤与重复协调；`20` 文件 `357` 项定向回归及 `typecheck`/`lint`/`check`/格式化检查通过。见「Q5f 条目缓存迁移实现」。
- [x] 完成 `Q5g` 远端按资产读取（2026-11-16）：提交 `2b9266ae`；新增 `get_items_by_file_path()`，`RemoteWorkspaceSubmissionService` 与 `NovelSourceService` 不再全量读取后过滤，EPUB 段落映射复用同一批条目；`3` 文件 `80` 项定向回归及 `typecheck`/`lint`/`check`/格式化检查通过。见「Q5g 远端按资产读取实现」。
- [x] 完成 `Q5g` 加固（2026-11-17）：提交 `fdb5ea1f` 将数据库读取改为 `.iterate()` 逐行解析，提交 `0a5d5528` 补齐跨资产同号、特殊路径、缺失/空 `file_path`、非法行号与缺失资产不查询条目的定向测试；`3` 文件 `85` 项定向回归及 `typecheck`/`lint`/`check`/格式化检查通过。见「Q5g 远端按资产读取实现」。
- [x] 冻结 `Q6-0` 验收协议（2026-11-17）：固定 `U0`/候选身份、场景与样本、`3` 对 `AB/BA` 配对、采样与稳态窗口、噪声/收益/回退/延迟门槛、失败语义和未验证范围；只修改本计划，未构建、启动应用、采集性能、访问真实远端或模型。见「Q6-0 验收协议冻结」。
- [x] 完成 `Q6-1` 应用集成走查（2026-11-17）：从 `HEAD` 构建隔离候选，经应用现有 HTTP 契约完成打开、校对、远端桩预览/新建/绑定/读取、工作区提交/取消/恢复、错误提示与退出清理；`93` 项检查全部通过，未访问真实远端或模型，未修改产品代码，不产出性能结论。见「Q6-1 应用集成走查」。
- [x] 完成 `Q6-2` 性能/A-B（2026-11-17）：按 `Q6-0` 冻结参数完成 T1、T2 冷工作区、T2 已有 reader 后导出各 `3` 对有效正式运行；正确性与稳态内存收益通过，打开/评估/导出耗时和 T1 交互门未通过，峰值门未决，T3/T4/T5 未执行。未改门槛、未追加对数、未修改产品代码、未安装替换。见「Q6-2 性能/A-B」。
- [x] 完成用户批准的 `R1–R4` 修正与局部归因（2026-11-17）：JSONL 即时错误观察与有界批量写入、面板整数聚合与预算分面缓存、warning 连续游标、跨修订/生命周期回归；`49` 文件 `402` 项通过，静态检查与格式检查通过。局部诊断独立留证，不改 `Q6-2` fail 与未验证范围；改动未暂存/未提交/未推送。见「Q6-2 后修正：R1–R4 实现与局部诊断」。
- [x] 完成 `R5` 新候选构建、集成准入与正式复测（2026-11-17）：新候选 `app.exe`/`app.asar` 身份已固化，源码全量校验与集成走查 `93/93` 通过；按冻结 `Q6-0` 完成 T1、T2-cold、T2-after 各 `3` 对共 `18` 次有效运行。正确性和 T1/T2-cold 稳态内存收益通过，打开/评估/工作区导出和 T1 交互门仍未通过，峰值门未决；总判定 **fail**，不建议交付或安装替换。见「R5 新候选构建与正式复测」。
- [x] 完成 `R6` 评估、导出与工作台统计修正及候选重建（2026-11-18）：移除临时探针后定向回归 `11` 文件 `211` 项通过，静态检查与格式检查通过；最终 `app.asar` 身份已固化，打包后独立统计 worker 冒烟可加载。评估与导出阻塞收口，相邻单对 `t2-cold` 工作区与 `U0` 基本持平；筛选、窗口与正式复测的后续结论见下。见「R6 评估、导出与工作台统计修正及候选重建」。
- [x] 完成 `R6` 交互筛选、视图复用与窗口正文批量读取（2026-11-19）：选择性 outcome 预取、按 `data_version` 复用活动视图和窗口批量正文读取落地；查询适配器/会话定向回归 `2` 文件 `48` 项通过，静态检查与格式检查通过；最终候选 `app.asar` SHA-256 `5D2185802DA84DC1B4ED91ED7C032C0D5116832BC4ED6CF5383F457741F38036`。新证据根局部诊断中筛选 p95 `11 ms`、窗口 p95 `10/11 ms`；该构建为 h2 修复前身份，后续候选重建为 `96C4…` 并完成正式复测，结论见下。见「R6 交互筛选修正」与「R6 交互视图复用与窗口正文批量读取」。

**建议顺序：** `Q3` 机制阶段、`D6` 校准、`Q4` 设计/契约补充、`Q4a` 小样本实现、schema v2 文本结构校准、`Q4-D2a`—`Q4-D2c` 裁决与整数键重构/重新校准、`Q4a` 审查缺陷修复与复测、`Q4b` 视图成员实现与两代校准、`Q4c` 文字搜索与正文排序机制、TEMP/大样本校准及两代 + 两视图 + TEMP 组合校准均已交付，不再重复申请这些阶段。`Q4d` 生产接线已实现并完成定向验证；`Q5a`–`Q5g` 已完成并提交，`Q5` 的常驻缓存与重复全量读口迁移完成，但性能、峰值和单资产极端规模尚未验收；`Q6-0` 验收协议已冻结，`Q6-1` 应用集成已完成，`Q6-2` 正式 A/B 已按冻结协议采集并判定未通过（收益与正确性通过，延迟与交互未通过，峰值未决）。其后 `R1–R4` 修正与局部归因已完成，`R5` 新候选也已按同一冻结协议完成构建、集成准入和 `18` 次正式复测，总判定仍为 **fail**：正确性与 T1/T2-cold 稳态内存收益通过，打开、评估、工作区导出、T1 窗口和筛选仍未通过，峰值门未决。`R6` 已修复打开、评估、导出与工作台统计阻塞，并实现筛选预取、活动视图复用与窗口正文批量读取；正式 `Q6-0` 复测已完成，总判定仍为 **fail**：筛选 p95 与稳态内存收益通过，打开延迟和 T1 窗口相对门未通过，峰值门未决；获授权的 `T2-cold` pair 2 补跑因 U0 侧 `fetch failed` 仍未能补齐 `3` 对有效配对，用户已接受以 `2` 对有效证据收口、不再重试；T3/T4/T5、真实磁盘满/坏缓存恢复和真实远端/模型仍未验证；大样本响应、PDF 页面预算、worker 正文传输与并发聚合验证仍待单独授权；schema v2 上限已冻结为 `768 MiB`（`805,306,368` 字节），组合峰值已测、无须再补。`Q4-D2` 具体列/索引集合与 `Q4-D6` 未测预算仍为候选；`Q3` v1 `448 MiB` 保留为机制阶段历史基准。大样本内存/性能校准、迁移 reader、构建/应用运行与正式 A/B 分别另获授权。不先补跑完整大样本矩阵，不把首次保存诊断、真实模型、远端操作或用户安装替换并入下一步。

本文件属于任务计划，不加入长期工程文档专题。将来某阶段真正落地后，只把不能从代码直接明确的跨层设计意图归入 [BACKEND](docs/BACKEND.md)；资源拥有权等共用原则仍引用 [ARCHITECTURE](docs/ARCHITECTURE.md)，验证入口按需要维护 [WORKFLOW](docs/WORKFLOW.md)。失败实验和数字留在独立证据中，不把待验证架构提前写成现行设计。
