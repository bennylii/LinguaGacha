# 计划：大工程内存优化——先削全量同步峰值，再处理脚本与常驻基线

> 本文是任务计划与实验记录，不是长期工程文档。更新日期：2026-11-07。
> 生命周期与功能边界见 [AGENT_RUNTIME](docs/AGENT_RUNTIME.md#常驻内存与瞬时峰值的边界)，验证入口见 [WORKFLOW](docs/WORKFLOW.md)。
> P0 已完成；P1 已接入，当前样本 / 平台的产品功能、完整运行峰值与耗时验证有证据。2026-11-08 第 3 步第 4 项诊断收口：+135 MiB 稳态增量未在产品 isolate 内定量归因，停止补证，转入稳态取舍决策门（§8）。2026-11-07 收尾审计发现：冻结协议的稳态门槛与历史「验收通过」结论存在冲突，完整验收仍需澄清，不能宣称 P3 全部通过。PDF 视觉、实际线程身份和 isolate 级归因仍缺证据。P2 N3 已覆盖含 P1 的「已有 reader 后导出」行为，但不能补作 P1 有无之间的收益对照。P2 产品收益未证实、N2 峰值无回退未决，运行时与配套测试已回退，证据保留。当前证据矩阵和后续计划见 §8。
> 后续若重启 P2，先基于验收结果重新设计并取得授权；P4 / P5、提交、推送及替换安装仍需各自授权。

## 1. 目标与执行边界

三个目标分别测量，不相互代替：

1. **首要目标：削减校对全量同步及警告导出的主进程峰值。** 优先限制中间数据的同时存活量，不先改变最终 reader 的表示。
2. **第二目标：降低 Agent 脚本子进程的工作集。** 避免每次处理少量条目却解析整个工程快照。
3. **后续可选目标：降低空闲常驻基线。** 只有单独证明收益后才改正文与校对索引的组织。

P0 原型与测量在批准的临时目录完成，当时未修改产品源码或启动路径。P1 源码接入经用户单独授权；P1 验收轮不混入 P2，不操作真实安装、不发送真实模型请求，也不提交或推送。P2 曾经另行授权接入并完成 N1—N4 验证，随后按决策回退；本次仅执行 §8 的差异盘点、证据审计和文档校正，不启动补证运行。

### 必须保留

- 完整 `items/entries.jsonl`、`items/warnings.jsonl`、`project_meta.json` 及准确的 `items_with_warnings`；警告类型、字段证据、术语结果和自然顺序不变。
- GUI 列表、搜索、筛选、排序、窗口、上下文、警告摘要及 PDF 页面行为。
- 同身份并发同步合并、热查询复用、普通条目提交的增量评估；不能为省内存让每轮处理后重新评估全工程。
- 旧 `.lg` 可读，不改工程数据库结构、公开工具名称、用户审批或工程唯一写入口。
- 时间线每页 40 条内容、轮次头不计预算、首屏最多自动补一页、工具预览及按 `id` 读完整详情。
- 自动继续建立可见新轮次；手动失败继续的隐藏、同轮次与计数语义不变。
- 校对范围、进度、邻近上下文、失败重试与断点续跑不丢失；不截断正文或用不完整结果冒充完整快照。

### 本轮不选的手段

- 不换语言、引入 Arrow 或共享内存，不以调整 GC 参数或显式 GC 作为产品收益来源。
- 不恢复列式双表示，不把 `ItemColumnStore` 接入作为本方案前提，也不新增按工程大小分流的第二套运行时路径。
- 不直接取消警告文件，不先取消完整 GUI reader，不新增持久化评估缓存；这些会扩大一致性与重算成本问题。
- 不顺带迁移批量翻译、工程摘要等无关消费者。端到端有界处理不足以覆盖的加载峰值，另记为独立目标。

## 2. 已确认事实与未决归因

|事实|证据与适用范围|
|---|---|
|冷缓存查询先完成全工程评估，再筛选与分页|[`query_current` / `build_full` / `read_sync_batches`](src/backend/cache/proofreading-cache.ts) 与 [`read_warning_page`](src/shared/proofreading/proofreading-reader.ts)；P1 改为限批执行，但 `limit: 0`、单文件、空结果仍不缩小完整评估范围|
|`scope` 是原文 / 译文搜索范围|[`ProofreadingWarningQuery`](src/shared/proofreading/proofreading-reader.ts)；不是评估范围开关|
|工作区不是唯一触发入口|校对页的 `sync`、译文生成预检的 `warning_summary` 也会启动冷同步；`rawItem` 不启动评估|
|热查询和正常条目增量已有复用|[`ProofreadingCache`](src/backend/cache/proofreading-cache.ts)；工作区快照重建不等于再次全量评估|
|P1 之前的全量中间结构是基线对照对象|P1 前通过 `ItemCache.readItems` 生成全量克隆与投影，worker 返回全部 `evaluations`，reader 再建全量结果 `Map`；当前 P1 已改为 `readBatches`、`runProofreading` 和 `begin_evaluated_full`。工作区自身的全量条目快照仍保留；P2 回退后，工作区与 GUI 仍消费宽警告查询|
|当前警告导出仍经过展示投影|工作区复用 `create_proofreading_client_item`（[`list.ts`](src/shared/proofreading/list.ts) 深克隆正文并生成压缩文本），随后只保留身份、警告和术语结果；P2 曾改为窄导出，但未证明产品收益，现已回退|
|标准校对流程存在全量脚本装载|[`procedure.md`](builtin/skills/proofreading/references/procedure.md) 整文件读取、切行与解析；[`nextReviewUnit`](builtin/skills/proofreading/scripts/review-progress.mjs) 为全部条目建 `Map`，不是只为当前单元建索引|

查询范围已用 6 条合成数据、真实 query service / cache / evaluator / reader 验证；仅替换线程调度。9 种查询全部通过，热查询未追加同步，质量修订变化重新提交全部条目。这证明调度行为，不是性能测量。记录位于本机 `C:\Users\bennyli\AppData\Local\Temp\opencode\lg-proofreading-query-verification.json`；此前相关 4 个测试文件共 116 项通过。

**仍未确认：** 评估区间内的具体分配来源、各 isolate 的堆峰值、原生缓冲与保留页占比、各套容器的独立常驻成本。`rss` 是进程口径，`heapUsed` 是采样线程 isolate 口径；不同时间、不同线程的端点不能相加或相减归因。V8 大对象也不能一概归为 JS 堆外分配。字符串值相等不证明物理共享，多套浅拷贝也不等于多份完整正文。

## 3. 历史实验保留什么、撤回什么

以下数字保留为排查记录，不作为新方案的收益承诺。原来的阶段号已结束，本计划的 `P0`—`P5` 是新阶段。

|历史工作|保留的结果|限制与当前决定|
|---|---|---|
|工具正文 stage 0/1、A1|预览 / 按需详情契约保留；A1 运行时改动已撤销|未证明能解决本样本的工程内存问题，不等于功能无价值|
|独立列式原型|记录过 917793 行字段对照无差异、构造堆约 396 → 218 MB、全量组装约 21–56 ms|输入与存活期影响数字；17 组查询实验最终重新物化成对象交给同一 reader，未验证列式 reader、PDF 或完整增量集成；有限样本不证明 `Uint32Array` 数值边界安全|
|列式双表示接入及回滚|`ItemColumnStore`：`23a415ec`、去重修复 `f0c6b7c2`；接入 `3c6b5ce7`，由 `df1c3c7c` 回滚|历史 idle MAIN 588 / 595 MB，任务峰值 3115 / 2751 / 3033 MB 未建立可归因收益；任务窗口不相同，不是严格 A/B。独立组件保留，不接运行时|
|加载原型|全量原始 JSON 行与解析对象并存时 heap 约 917 MB，显式 GC 后约 292 MB|只说明该实验有可回收的临时数据；流式加载是加载峰值候选，不据此预测产品常驻收益|
|分阶段同步埋点|进程 RSS 约 727 → 874 → 1089 → 1135 → 2800 → 3051 → 1856 MB；评估约 66 秒，compute isolate 端点 heap 219 → 307 MB|大幅增长发生在评估区间，但缺少区间内各 isolate 采样，不能据此认定 structured clone / 外部内存是主因。诊断源码已撤销；原始记录为本机 `C:\Users\bennyli\AppData\Local\Temp\lg-ab-syncprobe.log`|
|同步函数内分片原型|2 万 / 30 万条的若干片大小结果相等；记录过分片 RSS 高约 39–41 MB|基线结果仍被保留时才运行分片，配置不等同产品，且未连续采样基线峰值。撤回“所有分片方案已证伪”|
|JSON + Transferable / SAB 原型|20 万条日志标注 A 348–350、B 478–548、C 593 MB；917793 条 A 1051、B 1613 MB|只是若干端点的最大读数，模拟结果不是实际评估，接收端未完成等价解包；只考察 JSON 打包方案。撤回“原生 structured clone 已是最省方式”及“零拷贝整类方案已证伪”|

生产执行链路已核实为 `worker_threads`；同 PID 不代表 `in_process`。撤回“七次全部证伪”“没有局部优化空间”与确定性内存主因判断。后续失败只否定被测实现和参数范围。

## 4. 设计边界：保留最终状态，限制中间存活量

当前仅保留 P1 的有界同步；末端警告导出恢复原宽查询和工作区投影。原 P2 的窄导出方案作为 §5 的历史实验保留，不是当前运行路径。

```text
ItemCache：工程条目事实
  → 有身份校验的单批只读投影
  → compute worker：作业级规则上下文 + 单批评估
  → 后端 reader：逐批吸收进待发布状态
  → 最终校验后发布完整状态
  → 宽警告查询 + 工作区字段投影 → 完整 warnings.jsonl
```

### 状态拥有者与边界

|对象|唯一拥有者|约束|
|---|---|---|
|条目事实与批次读取游标|`ItemCache`，由 `CacheReadPort` 暴露窄读口|不向调用方交出内部 `Map` 或可变记录引用；读取不能暗中先执行全量 `readItems()`|
|同步身份、取消控制与发布资格|`ProofreadingCache`|同身份合并；一次只保留一个有效构建作业，过期作业收尾后才能占用下一作业资源|
|全量计算的规则上下文与规则缓存|compute worker 的单个作业|整次构建只编译一次，跨批复用；结束、取消或线程退出均释放|
|待发布状态及已有公开状态|后端 reader，经 `ProofreadingCache` 发布|查询不能看见半成品；最终状态仍是完整状态，保留现有增量入口及其规则上下文|
|警告导出临时文件与快照有效性|`AgentWorkspaceService`|按现有互斥和身份检查发布；失败不得留下可被脚本当成完整快照的半成品|

### 接入时必须落实的机制

1. **从读取端限批。** 接入时实现带身份检查的缓存遍历游标：每次同步执行中只复制当前批次；跨 `await` 前后核对身份，数据变化就撤销，而不是让活跃 `Map` 迭代器继续读新数据。不能长时间占工程写锁。若确需保存全量 ID 顺序，单独报告这部分 `O(N)` 成本。
2. **有背压的作业协议。** 只允许 1 批在途，上一批被 reader 吸收并释放后再发下一批。作业开始 / 批次 / 结束 / 取消携带任务身份和批次序号；具体类型在 worker 模块维护，不新增公开产品工具。不能把无限预取队列包装成流式接口。
3. **按字节与条数共同限制。** P0 以 16 MiB 估算输入预算、每批 20,000 条完成对照；接入时沿用估算字节与条数双重上限，单条超过预算时独立评估，绝不截断。最终参数由产品测量确认并集中定义。
4. **逐批吸收。** reader 不再要求完整 `evaluations` 数组和全量结果 `Map`；只在当前批次内校验输入 / 输出身份，逐批累加完整条目与统计。完成时检查总数、无缺失 / 重复 / 越界结果，再构建默认筛选和顺序索引。顺序索引及最终排序仍可能有 `O(N)` 临时成本，必须测量最终阶段。
5. **不混合修订。** 固定工程路径、加载世代、条目 / 质量 / 校对修订、语言和实际评估使用的文件上下文。纯文件排列与 PDF 更新仍独立推进，不能扩大成一律重评估文本。影响评估的依赖漂移时取消旧构建，迟到结果不能重新发布；持续变化时沿用可恢复的失效反馈，不无上限自动重启或长期阻塞工程写入。
6. **取消后先收尾。** 调用方可及时收到取消，但内部作业槽位、缓存游标和 worker 上下文必须在收尾完成后释放；迟到批次不能继续写 builder。同身份同步由缓存拥有，一个工作区调用停止不应误取消 GUI 仍在等待的共享同步；首轮不新增调用者级共享取消协议。
7. **预算包含新旧两代。** 为保证发布一致性，旧状态可能与待发布状态重叠；不能按“只有一份最终状态”宣称峰值上界。先保留安全发布，只有证明旧代已不可被合法查询使用后才考虑提前释放，禁止清空有效状态来制造收益。

这条路径只减少可控的中间存活量，不宣称全流程内存为 `O(批大小)`：`ItemCache`、最终 reader、可能的新旧两代及顺序索引仍随条目数增长，也不承诺评估时间消失。

## 5. 实施阶段与进入条件

### P0 — 独立等价原型与有效 A/B（已完成）

- [x] 冻结同一工程副本：`project.lg` 523,931,648 字节，SHA-256 `D1325243D3AC1B080D77404411C0CC9A084CFB192CA0CF36E8381E203FBD914F`；917,793 条 items、28,287 条 entries、7,921 个警告条目、单文件 TXT、无 PDF；质量规则仅 74 条 `glossary`，`text_preserve` 为空。修订号 items `2478`、quality `3`、proofreading `1944`；最长原文 542 字符、最长译文 411 字符。运行环境 Node `v24.12.0`、V8 `13.6.233.17-node.37`、Windows 10 19045、Ryzen 7 4800U / 16 GB。
- [x] 原型两侧均使用实际 `ItemCache` 和由当前完整 reader 复制、仅增加逐批吸收与窄导出的原型；复用 `evaluateProofreadingItem`。A/C 使用真实 `ComputeWorkerClient` 与独立 `worker_threads` compute worker，B/D 使用同一规则实现和单批在途协议。原型在临时目录运行，未接产品启动路径。限制：原型在 Node 主线程加载 reader 后再创建 compute worker，没有再包一层 Backend Runtime worker；进程 RSS 与线程归属不是 GUI 拓扑的完全复刻。
- [x] 建立 A 现状、B 仅端到端限批、C 仅窄警告导出、D 两者组合四个变体；在 2,000、100,000、917,793 条上完成等价检查，并用每批 20,000 / 100,000 / 300,000 / 32,000 条比较批次预算。
- [x] B 保留与 A 相同的最终 reader 和宽查询出口；C 保留 A 的完整同步过程；D 未省略最终状态、规则或少写输出。大结果落盘后在测量进程之外比较，未把两套完整数组留在同一进程。
- [x] 除警告文件外，比较列表、筛选面板、搜索、排序、窗口、上下文、警告分页、摘要与一次规范行增量。正确性运行与性能运行分开，性能运行未使用 `--expose-gc`、强制 GC 或堆快照。
- [x] 已保存原始采样、逐阶段时间、等价哈希、在途批次数、批次估算字节与收尾结果；文件位于本机 `C:\Users\bennyli\AppData\Local\Temp\opencode\lg-p0-20261106-01\`，不进入产品构建或自动化测试依赖。

#### 等价结果

|样本|警告文件 SHA-256|查询探针 SHA-256|规范行增量|
|---|---|---|---|
|2,000 条|`E2CA0150…E1B271`|`A43D5B9A…1AE992`|`9ab528d3…3125247d`，A/B 逐字节一致|
|100,000 条|`5C31871A…E0AE`|`84702C1A…86AAD`|未单独运行|
|917,793 条|`E8B2392E…5F467`|`680123BD…6E5AF`|未单独运行|

完整样本上四组变体的警告文件和查询探针均逐字节一致；2,000 条上 B/C 与 A 一致，100,000 条上 B/C/D 与 A 一致。完整样本同时覆盖列表、窗口、筛选面板、搜索、排序、上下文、警告分页与摘要。规范行增量比较了 `deltaState`、列表、上下文、摘要与警告分页，`itemId` 均为 1。

#### 完整样本测量

|变体|轮次|进程中位峰值 MB|同步区间中位峰值 MB|同步中位 ms|端到端到摘要中位 ms|警告查询中位 ms|
|---|---|---|---|---|---|---|
|A 现状|3|2,447.10|2,447.10|82,159.5|89,842|667.4|
|B 限批|3|1,609.39|1,447.91|80,314.8|86,079|521.1|
|C 窄导出|2|2,464.40|2,464.40|70,839.4|78,139|475.6|
|D 组合|2|1,663.20|1,443.03|82,463.8|83,587|386.8|

- B 相对 A：整段进程采样峰值下降 34.2%，同步区间峰值下降 40.8%，端到端中位数快 4.2%。A 的三轮峰值为 2,423.19–2,450.66 MB，B 为 1,537.07–1,739.06 MB，两者无重叠。
- D 相对 A：峰值下降 32.0%，警告查询中位数下降 42.0%，端到端中位数快 7.0%。C 单独把警告查询中位数从 667.4 ms 降到 475.6 ms（-28.7%），峰值与耗时均无实质回退。
- C 的同步耗时低于 A 的两次运行，但未做交错配对，不作为同步收益；C 的独立收益以警告查询阶段为准。
- B 的 compute worker 评估堆峰值约 90.2 MB，A 约 545.9 MB；B 的 worker 端点 RSS 峰值约 1.575 GB，A 约 2.222 GB。
- B/D 的最终 RSS 不一定低于 A（批次分配会让 V8 保留页扩张）；本结果只宣称采样峰值和同步区间峰值下降，不宣称常驻基线下降。

#### 批次预算

|每批条数|批次数|最大估算输入 MiB|完整运行峰值 MB|说明|
|---|---|---|---|---|
|20,000|46|9.77|1,609.39（3 轮中位）|符合原型 16 MiB 预算，主比较参数|
|32,000|29|15.55|1,899.40（单次）|接近预算上限，单次对照|
|100,000|10|48.10|1,516.97（单次）|超出 16 MiB 预算，仅作对照|
|300,000|4|141.41|1,844.37（单次）|明显超出预算，仅作对照|

批次预算按条数与估算字节共同限制；20,000 条的最大估算批次为 9.77 MiB。32,000 / 100,000 / 300,000 均为 B 宽导出的单次对照，不用于门槛判断；32,000 的单次峰值高于 100,000，说明单次结果受分配与 GC 时点影响，不能据此排序。

#### 门槛判定

- B、D 达到第 6 节的限批门槛：峰值中位数下降远超 15%，降幅超过 A 的跨轮波动，端到端耗时中位数未增加。
- C 的窄导出达到单独判断条件：警告查询有明确改善，完整同步与总耗时无实质回退。
- 功能硬门槛已由完整警告文件、查询探针与规范行增量证明；未覆盖的边界见 P3 / 后续 fixture。
- 当前样本为单文件 TXT、无 PDF、无姓名 / 额外字段 / 标签，最长原文 542 字符，未触发“超长单条独立批”分支；PDF、多文件、超长单条和真实 GUI / Backend Runtime 拓扑仍需在 P3 或专门 fixture 中验证。
- 测量限制：主比较使用整段进程采样，探针在 `after_summary` 之后运行，B 的峰值可能受探针查询影响而偏保守；端到端时间截到 `after_summary`。所有数值为采样峰值，不是绝对峰值。

### P1 — 接入有界全量同步（已接入；功能与峰值验证通过，稳态门槛未决）

- [x] 在 `item-cache.ts` / `cache-types.ts` 增加窄的批次读口，保持旧读口给未迁移调用者；补空工程、长单条、嵌套姓名隔离、读取中增量 / 全量替换 / 工程切换的测试。
- [x] 在 `compute-worker-client.ts`、`compute-worker-entry.ts`、`compute-worker-task.ts` 增加限批作业执行，保留 FIFO 与其它计算任务语义；`in_process` 使用相同批次状态机和收尾规则，不保留第二套质量判定。
- [x] 在 `proofreading-reader.ts` 分离待发布构建过程与已发布查询状态，复用现有统计 / 判定；在 `proofreading-cache.ts` 负责身份、同步合并、依赖失效、取消和单次发布。
- [x] 证明热查询不再读全量条目、规范行提交仍走增量、失败不会发布半状态、同身份并发只建一次、过期构建不会与新构建无限重叠。
- [x] 小工程也做耗时回归；不新增用户开关或按规模分流来长期保留原型与产品两套实现。失败时只撤销本阶段接入，已有独立组件和用户改动保留。（M1 三对：峰值 −0.61%，负载耗时 422 → 394 ms；见「S0—S7 执行结果」）

#### P1 源码接入记录

- `ItemCache.readBatches` 按插入顺序复制当前批，预算为每批 20,000 条 / 16 MiB 保守估算输入；估算包含原始记录的格式私有字段。当前使用单条 JSON 的 UTF-16 长度估算，不是实际堆或传输字节上界。嵌套字段独立复制，游标跨批校验内部修订，不建立全量 ID 清单。
- `ComputeWorkerClient.runProofreading` 在同一 FIFO 槽内执行 `proofreading_begin` / `proofreading_batch` / `proofreading_end`；批次回包吸收后才读取下一批。普通任务保留及时取消反馈，内部槽位均等待实际收尾；校对作业的返回 Promise 还承担缓存构建资源屏障。
- reader 只保留 `begin_evaluated_full` 的待发布构建入口，旧 `sync_evaluated_full` 入口已移除。批内校验结果身份，最终校验总数后发布；保留独立文件 / PDF 同步与规范行增量。旧有效状态不会为了降低峰值提前清空。
- 文件顺序不进入文本评估身份，但实际格式判定上下文进入身份，防止等待期间借旧评估结果接受新上下文。当前工作区与 GUI 仍使用宽 `read_warning_page`；P2 的窄游标已回退，不属于 P1。
- 自动化验证包含真实 `worker_threads`：背压、整作业 FIFO、批次回包前及吸收期间取消、游标收尾、线程退出重建；同时覆盖同身份合并、修订 / 工程世代变化、错误批次不发布和失败后恢复。
- 本轮相关回归为 48 个测试文件、541 项通过，范围包括缓存、共享校对、计算 worker、校对 / 质量 / 工程服务、工作区快照、真实 GUI Bootstrap 与 Gateway；真实计算线程的 7 项测试还覆盖校对与质量统计混合排队。`npm run typecheck`、`npm run lint`、`npm run check` 与本轮文件的格式检查通过；未无差别重跑全仓测试。
- 接入前状态：本轮接入前未重新测量大工程产品峰值、耗时和常驻基线；不得将 P0 原型数字标成接入后的产品收益。当时设立的下一门槛是小工程耗时回归及 P3 的隔离构建 A/B。
- 后续 P3 产品 A/B 已执行：M2 / M3 完整运行峰值中位数分别下降 31.57% / 43.92%，耗时 +3.12% / −1.31%，功能等价；M2 / M4 空闲工作集反而升高。2026-11-07 审计确认峰值与耗时统计，但发现该空闲结果与 §6 稳态门槛存在冲突，完整验收判断保留未决，详见 §8。产品数值与 P0 原型数字分属不同口径，不可混用或相减。

### P2 — 窄警告导出（已验证后回退；收益未证实）

> 本小节在 2026-11-06 按「独立接入范围」补齐，并于 2026-11-07 记录接入和 P3 实测。源码行为与产品 A/B 正确性通过；产品级性能收益未达到预设门槛，N2 完整运行峰值的无回退判断未决。随后按决策将 P2 运行时和配套测试回退到 P1 基线；以下接入细节作为已验证方案的历史记录保留。

#### 验收时的独立性结论与范围（历史记录）

P2 只削减「工作区快照准备时的警告导出投影」这一处中间存活量；它与 P1 的限批同步是相邻但不同的削减点，叠加不互相抵消（P0 的 D 变体已作原型对照；P2 产品数值见本节验收结果）。

**属于 P2：**

- 在 `ProofreadingCache` 已发布的同一 reader 状态上，新增一条只产出 `item_id` / `warnings` / `glossary_applications` 的只读导出路径，供 `AgentWorkspaceService` 写 `items/warnings.jsonl`；`total_item_count` 与身份 / 修订 token 是句柄元信息，不进入警告文件行形状。
- 收窄 `AgentWorkspaceService.create_snapshot_locked` 的警告出口、计数来源与写盘输入。

**明确不属于 P2（避免扩大范围）：**

- 不改 P1 的 `ItemCache.readBatches`、`ComputeWorkerClient.runProofreading`、`begin_evaluated_full`、`PROOFREADING_BATCH_BUDGET` 与 `compute-worker-*` 文件；P2 不碰同步批次协议。
- 不改 GUI 前端、`/api/proofreading/query` 的 action 集合与 `warning_summary`；不改 `create_proofreading_client_item`（GUI 窗口、编辑弹窗、上下文仍用它）。
- 不改 `items/entries.jsonl`、`items/extra.jsonl`、`pages/entries.jsonl`、`project_meta.json` 的其它字段、quality / prompts 投影与 `AGENT_WORKSPACE_WARNING_SCHEMA` 的字段形状；`items/warnings.jsonl` 的行形状必须与现状逐字节一致。
- 不接 P4（脚本仍按现有方式读完整 `warnings.jsonl`）、不做 P5、不宣称降低常驻基线、不新增按工程规模分流的第二套运行时路径、不为工作区另建常驻评估事实。
- 不换语言、不引入 Arrow / SAB、不调 GC、不改工程数据库结构或公开工具契约。

**独立性如何被验证：** A/B 两侧都含 P1，A 仅回退 P2 的运行时文件与配套测试，B 只增加 P2；差值只归因窄导出。`read_warning_page`、`query_warnings`、`create_proofreading_client_item` 在 B 侧保留给 GUI、A 侧与「宽 / 窄逐字节对照」测试，不删除。P2 可只回退自身文件，不影响 P1。

#### 验收时的接入前链路（宽导出的真实路径与浪费点）

> 以下为 2026-11-06 接入前的状态，保留作对照基线；P2 接入期间曾改走窄游标，回退后当前工作区重新使用本链路。

`create_snapshot_locked` 调 `ProofreadingQueryService.query_warnings`（`warning_types` 全量、`keywords: []`、`scope: "all"`、`offset: 0`、`limit: Number.MAX_SAFE_INTEGER`）→ `ProofreadingCache.warnings` → `query_current`（冷缓存先 `ensure_synced`）→ `reader.read_warning_page`：

- `resolve_proofreading_rows` 按 `read_natural_row_ids` 的自然顺序逐行判定：`create_proofreading_filter_context` 把 `warning_types` 编成 `outcome_set`，`row_matches_filter_context` 再经 `resolve_proofreading_row_outcomes` → `resolve_proofreading_outcomes` 判定「成功状态且带 ≥1 真实 warning」，配合 `create_proofreading_search_context` 的空关键字上下文；命中行 `flatMap` 丢掉 PDF 页面行，得到匹配条目数组；
- 每个条目经 `create_proofreading_client_item` 做一次 `structuredClone`，深克隆 `src` / `dst` / 姓名 / `warnings` / `glossary_applications`，并生成 `compressed_src` / `compressed_dst`；
- `service.ts` 再用 `project_agent_workspace_warning` 对同一结果做第二次 `structuredClone`，只保留 `item_id` / `warnings` / `glossary_applications`；
- `warning_result.data.items.length` 作为 `project_meta.counts.items_with_warnings`。

即：为写一份只含 3 个字段的警告证据，先物化整份 `ProofreadingClientItem[]`（含完整正文与压缩文本），再整体丢弃。这是 P2 要削的中间量。`read_warning_page` 的入选规则是「成功状态且带 ≥1 真实 warning 的条目，按自然顺序」，窄导出必须复用同一判定，不另写一套。

#### 验收时的接入范围（文件与职责；当前已回退）

|层|文件|改动|不改|
|---|---|---|---|
|共享 reader|`src/shared/proofreading/proofreading-reader.ts`|抽出宽、窄共用的 `read_warning_items` 生成器（同一 `create_proofreading_filter_context` / `row_matches_filter_context` / `resolve_proofreading_row_outcomes`）；追加 `read_warning_export()`：绑定当前发布 `state` 与 `revisions` 对象、按 `read_natural_row_ids` 顺序逐条 yield 只含 3 字段的窄记录并 `structuredClone` 嵌套数组；同回合内只判定遍历一次得到 `total_item_count`|`begin_evaluated_full`、`read_list_view`、`build_window_rows` 等 P1 既有或改动方法；`read_warning_page` 只把过滤逻辑改为复用共享生成器、语义与输出不变；不回退 P1 逻辑|
|共享类型|`src/shared/proofreading/proofreading-reader.ts`（类型区）|新增窄记录与导出句柄类型；`ProofreadingWarningQuery` / `ProofreadingWarningPage` 保留给宽出口|`ProofreadingClientItem` 及其 GUI 消费者|
|校对缓存|`src/backend/cache/proofreading-cache.ts`|追加 `exportWarnings()`：走 `ensure_synced` 绑定身份（冷缓存仍触发同一全量同步），返回 `{ projectPath, sectionRevisions, data: { total_item_count, rows } }`（`rows` 为惰性迭代器）；`next()` 逐行复核 `synced_key`、`projectPath`、`epoch`、语言与工程修订，失败即 `close()`|`build_full`、`read_sync_batches`、`warnings()`、`sync_content()`；`warnings()` 保留给 A 侧与对照|
|查询服务|`src/backend/proofreading/proofreading-query-service.ts`|追加 `export_warnings()` 端口，`session_state.require_loaded_project_path()` 守卫与 `query_warnings` 一致，返回带身份 meta 的导出句柄；不进入 renderer action|`query()` 的 action 分发、`query_warnings`|
|工作区服务|`src/backend/agent/workspace/service.ts`|`create_snapshot_locked(signal)` 改注入与调用为窄出口；`items_with_warnings` 取窄出口 `total_item_count`；警告走 `write_jsonl_file` 的 `{ signal, prefetch: 1 }` 选项直接消费窄记录并校验行数；`assert_snapshot_dependencies_fresh` 的 `warnings` 参数改用窄出口 meta（`projectPath` + `sectionRevisions`）；`finally` 中释放游标|`Promise.allSettled` 并行写盘与写句柄结算、`clear_snapshot` 回滚、`exclusive` 互斥、`work` / `sources` / `uploads` 生命周期、`AGENT_WORKSPACE_PATHS`|
|契约 / Schema|`src/backend/agent/workspace/schema.ts`、契约资源|核对 `AGENT_WORKSPACE_WARNING_SCHEMA` 与契约对 `warnings.jsonl` 的描述一致（预期不改）|字段形状与行顺序|
|测试|`proofreading-reader.test.ts`、`proofreading-cache.test.ts`、`proofreading-query-service.test.ts`、`agent/workspace/service.test.ts`，另加一份跨层对照 fixture|窄 / 宽逐字节对照、身份绑定、修订漂移中止、写盘失败回滚、计数与术语证据、旧态复用|不读取或断言内置技能正文；测试资源自有|

#### 曾接入实现的机制约束（验收检查记录）

- [x] 在 reader / cache / query service 提供工作区所需的只读导出路径，不改 GUI 的 `ProofreadingClientItem`；只生成 `item_id`、`warnings`、`glossary_applications`，不构造 client item、不生成压缩文本。（`read_warning_export` → `ProofreadingCache.exportWarnings` → `ProofreadingQueryService.export_warnings`；渲染层 action 未扩张）
- [x] 服务按批复制窄记录并流式消费；不能返回完整新数组，不能改成循环调用现有 `read_warning_page`，否则仍会反复扫描全量状态。`read_natural_row_ids` 是列表 / 上下文 / 宽查询已共用的 O(N) ID 缓存，窄导出复用它、不新增全量顺序数组；若另需排序 / ID 索引，单独核算其内存。（宽、窄共用 `read_warning_items` 生成器；缓存只加逐行身份判定，未新增数组；写盘侧 `Readable.from` 水位为 1）
- [x] 在 `service.ts` 替换宽查询出口：保留完整警告文件、自然顺序、成功状态过滤、准确计数和术语证据；`items_with_warnings` 是有警告条目的去重数，不是各警告类型计数之和。（`create_snapshot_locked` 改用 `export_warnings()`，`items_with_warnings` 取 `data.total_item_count`，并校验写盘行数一致）
- [x] 导出绑定同一工程世代和评估修订；跨 `await` 不借用可变 reader 记录。变更或写盘失败时中止并清理本次快照半成品，全部写句柄结算后才允许发布 / 清理；不移动整个会话根，不动 `work`、`uploads` 或源资产。（reader token = `state` 引用 + `revisions` 对象；cache 逐行复核 `synced_key` / `projectPath` / `epoch` / 语言 / `PROJECT_DATA_SECTIONS` 修订；`finally` 中 `rows.return()`）
- [x] 第一次接入仍复用完整 reader 与现有增量缓存，不为工作区另建一份常驻评估事实，不通过每次刷新全量重算来省驻留。（导出直接消费 P1 已发布的 reader 状态，冷缓存仍走同一 `ensure_synced`）
- [x] 窄记录每条复制 `warnings` / `glossary_applications` 的嵌套数组；`state` 被 `commit` / `dispose_project` / `apply_item_delta` 改变，或工程路径、加载世代、`items` / `quality` / `proofreading` 修订漂移时，迭代器立即中止，避免把不同世代拼成可用快照。（reader 与 cache 双层校验，五种状态漂移、11 种身份漂移均有测试）
- [x] **计数与写盘顺序（实现决策点，必须自洽）**：`project_meta.counts.items_with_warnings` 必须等于实际写入 `warnings.jsonl` 的行数，且两者来自同一冻结身份。采用了推荐案：reader 在同一同步回合内先只判定遍历一次得到 `total_item_count`，再返回绑定 state token 的惰性迭代器；`project_meta.json` 仍在并行写组，warnings 写盘结算后比对本代计数，不一致抛 `runtime.internal_invariant` + `reason: "agent_workspace_warning_count_mismatch"` 并整次快照回滚。

#### 验收时的正确性门槛（实现已回退）

- [x] 用小型自有 fixture 同时走原宽出口与窄出口，比较逐条内容、字段证据、术语结果与 `items/warnings.jsonl` 字节。（源码测试通过；P3 中 10 个 canonical A/B 比较的工作区数据也全部逐字节 identical，详见独立 `RESULTS.md`）
- [x] 必须覆盖：空工程（空 `warnings.jsonl` 仍创建）、全部条目都有警告、一个条目命中多类警告（计数按条目去重）、多文件重排、PDF 混合工程（页面行不进警告文件）、超过默认字节预算的超长单条、嵌套姓名与格式私有字段、术语 `glossary_applications` 证据。测试不读取或断言内置技能正文。
- [ ] 沿用 P1 的真实 renderer 8 步 GUI 走查（`tools/run-gui.mjs`）证明列表 / 搜索 / 排序 / 筛选 / 滚动 / 详情 / 上下文 / 警告摘要不变；`warning_summary` 仍走 `ProofreadingCache.warningSummary`，与窄导出无关。（源码层已由 reader 测试覆盖「窄导出不改变 GUI 视图」，真机 8 步走查属 P3）
- [x] 失败注入：导出中修订变化、取消、写盘失败、旧快照复用，逐一证明不发布半状态且原入口可重新构建。验证命令沿用 §7，接入后按改动文件扩展。

#### 性能与投入产出门槛

按 §6「C 的窄导出单独判断」：**不要求 P2 独自达到全流程 15% 峰值降幅**。必须同时满足：

- 量到**导出阶段**的改善：警告查询 / 导出耗时，或从快照准备到 `warnings.jsonl` 写句柄结算区间的主进程工作集峰值 / 分配，至少一项有可复现改善且超过 A 侧跨轮波动；
- 完整运行 `t0–t5` 主峰值、端到端 `t0–t4`、小工程与重复快照重建均无明显回退（沿用 10% 耗时上限与 P1 的采样口径）；
- 正确性硬门槛全部等价。

P0 的 C 变体（警告查询 667.4 → 475.6 ms，−28.7%，峰值无实质回退）只是原型方向证据，不是产品收益承诺。P2 的产品实测见 `C:\Users\bennyli\AppData\Local\Temp\opencode\lg-p3-p2-20261107-01\RESULTS.md`：导出阶段没有可复现改善超过 A 侧波动。

#### P3 / P2 产品验收计划（已执行的历史协议）

P1 的 P3 第 1 条把「已打开 GUI reader 后的导出」留给了 P2；N3 已完成该行为场景的独立验证。两侧都含 P1，只能比较有无 P2，不能补作「无 P1 → 有 P1」的场景性能对照，也不把 P2 数值算进 P1 结论。以下「当前工作区」均指验收执行时的冻结副本，非回退后的现状。

- **A / B 同基座**：A = 当前工作区（P1 + 宽导出），仅回退 P2 的运行时文件与配套测试；B = 当前工作区 + P2 窄导出。两侧都含 P1、同一 Electron / Node / 依赖锁文件与打包形态，独立源码副本构建（`electron-vite build` + `build-workspace.mjs` + `build-pdf-print.mjs` + `electron-builder --dir`），不安装、不打 zip、不回退当前工作区。
- **运行隔离**沿用 P1：每个 run 独立 app root、`--user-data-dir`、userdata、日志、工作区、CDP 端口与进程；主进程采样按本轮独立 `app.exe` 绝对路径识别；整机内存压力照常记录、如实标注受限。
- **场景矩阵**（正式独立进程运行，交错顺序，串行执行）：

|场景|输入与固定操作|首轮数量|用途|
|---|---|---|---|
|N1 小工程冷快照|2,000 条；打开 → 直接准备完整快照|3 对|小工程无回退|
|N2 大工程冷快照|917,793 条；打开 → 直接准备完整快照|3 对|导出阶段主比较（对应 P1 的 M3，主指标细分到导出区间）|
|N3 已有 reader 后导出|917,793 条；先建立 reader（同步 + 首窗口）→ 再准备完整快照|3 对|P1 未覆盖项：热 reader 与导出重叠时的峰值 / 耗时|
|N4 重复快照重建|100,000 条；5 轮「少量修改 → 提交 → 重建快照」|1 对|热复用、增量与持续占用|

- **指标**：主指标仍是主进程 `WorkingSet64` 的 `t0–t5` 完整运行采样峰值（MiB），另报导出区间峰值、`t0–t4` 端到端、负载耗时、私有提交、进程树与空闲末 20 s；不事后把主指标换成降幅更大的同步区间。
- **无效与复测**沿用 S6：不因内存或耗时不好排除轮次；无效配对整对重跑，单场景有界上限；超出阻塞报告。
- **证据**：新目录 `C:\Users\bennyli\AppData\Local\Temp\opencode\lg-p3-p2-<运行标识>\`，不写 P0 / P1 证据目录；复制 P1 的 `tools/` 工具链到该目录后按需扩展导出阶段标记，**不改动 P1 目录里已冻结的 `run-scenario.mjs` 等文件**；保存构建身份、夹具 SHA-256、逐轮采样、正确性哈希与 `RESULTS.md`。
- **授权边界**：不停止用户实例、不替换安装、不发送真实模型请求（沿用 P1 的本地确定性驱动与 `127.0.0.1` 固定桩或纯服务层驱动）、不提交 / 推送。

#### 曾接入实现与源码验证记录（2026-11-07，现已回退）

- 接入文件：`src/shared/proofreading/proofreading-reader.ts`（`ProofreadingWarningRecord` / `ProofreadingWarningExport`、`read_warning_items`、`read_warning_export`）、`src/backend/cache/proofreading-cache.ts`（`exportWarnings()` 与逐行身份复核）、`src/backend/proofreading/proofreading-query-service.ts`（`export_warnings()` 后端端口）、`src/backend/agent/workspace/service.ts`（`create_snapshot_locked(signal)` 改窄游标、行数校验、`write_jsonl_file` 选项化）。删除不再有生产调用者的 `project_agent_workspace_warning`，其字段契约改由测试直接构造 `ProofreadingWarningRecord` 并按 `AGENT_WORKSPACE_WARNING_SCHEMA` 校验。
- 行为等价：宽出口改为 `[...read_warning_items(...)]` 再切窗口，`read_warning_page` 语义与输出不变；跨层测试用独立按契约重写的期望行与窄导出逐字节比对，不复用生产投影函数。
- 新增覆盖：reader 的窄导出证据 / 计数 / 自然顺序 / 不动 GUI 视图、五种状态漂移、空态与超 16 MiB 单条不截断；cache 的冷同步与热复用、11 种身份漂移；query service 的守卫与 action 不扩张；workspace 的宽窄逐字节一致、`count` / `cursor` / `cancel` / `io` 四类失败结算与恢复、磁盘背压只拉取有界记录。
- 验证结果：`npm run typecheck`、`npm run lint`、`npm run check`（五类边界检查）与 `npm run format` 通过；`npm test -- --project node src/shared/proofreading src/backend/cache/proofreading-cache.test.ts src/backend/proofreading/proofreading-query-service.test.ts src/backend/agent/workspace/service.test.ts` 为 8 文件 / 192 项通过。`src/backend/agent/workspace/runtime/bootstrap.test.ts`（21 项）与 `src/backend/agent/agent-chat.test.ts`（23 项）单独运行通过；二者与其它重负载用例合并并发运行时出现过超时，单独复跑不复现，判为并发资源竞争而非本改动回归。
- P3（N1—N4 独立构建 A/B）已完成：20 轮、10 对 canonical 比较全部通过正确性门槛。导出区间未测得超过 A 侧波动的改善；N2 完整运行 B 峰值中位数高 7.04%（A 侧波动 4.51%），在开始可用内存未偏低的情况下仍无法判定为确定回归或噪声。结论为机制正确、产品收益未证实、N2 无回退未决；不宣称性能收益。根据该结论，P2 已回退到 P1 基线。数值与限制见临时验收目录 `RESULTS.md`。

#### 本轮状态与授权边界

- 接入只覆盖上表运行时文件与配套测试；产品 A/B 已在独立构建副本执行。验收后四个 P2 运行时文件和四个配套测试已恢复为冻结的 P1 基线，未替换安装、未停止或修改用户实例、未提交、未推送。首次失败的 N3 半轮原始证据单独保留，成功重跑计入正式 20 轮。
- P2 P3 已执行但性能门槛未达成且 N2 无回退未决；后续若重启 P2、补测、P4 / P5、提交、推送或替换安装均不由本轮自动授权。

### P3 — 产品环境验证与交付（P1 / P2 各自必经）

- [ ] 在相同发行构建环境、独立用户数据与工程副本运行 A/B；比较冷同步、热复用、连续“少量修改 → 重建工作区快照”、质量失效重建，以及已打开 GUI reader 后的导出。（**P1 部分完成**：M1—M5 已比较；P2 N3 补充了含 P1 的已有 reader 后导出行为证据，但没有无 P1 基线，不能替代该场景的 P1 性能对照；稳态门槛与历史判定的冲突仍未解决，见 §8）
- [ ] GUI 走查列表、搜索、排序、翻页、详情、上下文、PDF 与警告摘要；Agent 走查完整快照、进度读取、修改回执与继续，不用真实模型请求代替确定性验证。（**P1 部分完成**：GUI 列表 / 搜索 / 排序 / 筛选 / 滚动 / 详情 / 上下文 / 警告摘要 8 步逐字段一致；Agent 快照、进度与逐轮重建由 M3 / M5 覆盖。PDF 只有服务层快照与页数一致，未做页面渲染视觉走查）
- [ ] 报告 MAIN、各子进程和各 isolate 的观测口径，确认不是把占用挪到别的进程 / 阶段。完成后撤销临时埋点，用无埋点构建复核结果。（**P1 部分完成**：正式构建无探针；MAIN 峰值、私有提交与进程树同向下降，M2–M5 进程树降 14–35%。isolate 级归因未做，S4 对应项仍为未完成）
- [x] 若需要停止当前实例、替换用户安装或发送模型请求，先确认具体范围；保留 `userdata`、日志、工程、用户工作材料、目录联接和既有证据。（本轮未停止用户实例、未替换安装、未发送真实模型请求）
- [x] 按阶段交付差异与结果，记录未覆盖平台 / 场景；本地验证通过不等于已授权提交、推送或替换安装。（已交付，仍未提交未推送）

#### P3 / P1 产品验收执行计划（已执行，结果与未完成项见「S0—S7 执行结果」）

**适用性结论：** 此计划可以检验 P1 是否在真实产品链路中削减峰值，以及功能、耗时和重复运行是否退化；它本身不能保证降幅达到第 6 节门槛。P0 证明了候选方向值得验证，P1 的机制测试证明了实现行为，但两者均不能代替此次产品 A/B。此轮不接 P2，不宣称降低约 836 MB 的历史运行占用、空闲常驻基线或完整模型轮次峰值。

以下 A / B 是本轮产品对照，不复用 P0 的运行数据：A 不含 P1，B 只增加 P1；B 不含 P2 的窄导出。按 S0 → S7 执行，前置条件失败就停在对应阶段，不用降级环境或调整口径冒充完成。

##### S0 — 冻结构建、输入和实验协议

- [x] 保存执行时的提交身份、工作区差异清单和源码哈希；在批准的临时根创建独立 A / B 源码副本，不回退当前工作区，也不直接使用旧安装版作 A。（`S0-manifest.md`，副本 `src-A` / `src-B`）
- [x] A 保留新建工程修复及其它无关改动，只恢复 P1 前的实现和配套测试。B 保持当前 P1。核实运行时代码差异仅来自下列七个文件；恢复测试仅用于各自构建和验证，不引入第二套产品路径：（A 侧 7 个 blob 与 `HEAD:<path>` 逐字节一致）
  - `src/backend/cache/cache-types.ts`
  - `src/backend/cache/item-cache.ts`
  - `src/backend/cache/proofreading-cache.ts`
  - `src/backend/worker/compute-worker-client.ts`
  - `src/backend/worker/compute-worker-entry.ts`
  - `src/backend/worker/compute-worker-task.ts`
  - `src/shared/proofreading/proofreading-reader.ts`
- [x] 冻结同一 Electron、Node / V8、依赖锁文件、构建参数、只读资源和打包形态。生成可运行目录产物，不安装；若缺少打包或资源依赖，报告缺口，不将普通 Node 原型替代产品验收。（两侧 `electron-vite build` + `build-workspace.mjs` + `build-pdf-print.mjs` + `electron-builder --dir`，`node_modules` 共用同一目录联接）
- [x] 校验 P0 冻结大工程的字节数和 SHA-256，见 P0 样本记录。2,000 / 100,000 条样本及边界 fixture 也固定输入、语言、规则、文件顺序和哈希。每次从不修改的母本创建新副本，不复制当前 Agent 正在写入的工程。（母本 `523,931,648` / `D1325243…914F`，两份夹具哈希见 `S0-manifest.md`）
- [x] 运行前冻结负载、轮次、采样字段、阶段边界、60 秒观察窗口、请求 / 收尾超时、排除条件及复测上限；正式比较期间不改变批次预算、配置或 GC 参数，不单独给一侧延长超时。若修改候选实现，生成新构建身份，相关场景重新配对运行。（`tools/run-scenario.mjs` 冻结未改）

##### S1 — 隔离与链路预检

- [x] 每个运行使用独立的工程副本、`appRoot`、`userdata`、日志、工作区、Chromium 用户目录、端口和进程。内置资源可共用同一只读根，不复制模型密钥、登录凭据或整个真实用户目录。（22 轮各自独立；`app.exe` 复制，其余硬链接 / 目录联接指向各自构建）
- [x] `AppPathService.resolve_data_root()` 在应用根不可写时可能回退到用户主目录；必须在写入配置、日志等材料前校验实际数据根。越出本次临时根就中止，不允许静默回退到真实用户目录，也不把改变工作目录视为已完成隔离。（每轮数据根落在 `runs/<run>/app/userdata`，`--user-data-dir` 指向 `runs/<run>/chromium`）
- [ ] 确认真实 `Electron main → Backend Runtime worker → compute worker` 拓扑，记录 PID、线程身份和启动产物。不能仅在 Node 主线程中实例化 reader 便声明完成产品验证。（**部分完成**：`sample-tree.csv` 记录 app.exe 主进程与全部子进程的 PID / 父子关系 / 工作集；线程身份（`threadId`、`isMainThread`）与启动产物哈希未逐轮记录，见 S4 未完成项）
- [ ] 用确定性驱动调用真实入口与服务，不发送 Agent 消息触发模型。工作区通过真实快照准备链路及固定本地无操作脚本驱动，仍遵守工作区互斥、运行时租约和正常写入口；脚本不全量装载正文，不把 P4 的脚本处理混入 P1。模型出站在验证驱动中阻断；自动更新等无关活动在 A / B 中同样处理并记录，不新增产品开关或公开测试 API。（**部分完成且有偏离**：真实入口、工作区互斥、租约与写入口均按原链路；但 M3 / M5 确实发出了进程内 Agent 消息，只是模型端点为本地 `127.0.0.1` 固定桩，出网阻断、无费用、未改产品代码、A / B 同设置。与「不发送 Agent 消息」字面要求不同，已在 `RESULTS.md` §4 与 §8 记录）
- [x] 先做非统计预检，确认资源齐全、采样覆盖完整、驱动结束可回收进程。诊断运行确认目标负载开始前尚未发生校对同步；驱动不得先预热、再清缓存来伪造冷路径。（`runs/diag-*`、`smoke-*`；M3 未先同步校对）
- [x] 当前用户应用与 Agent 保持运行，不改变其工程或配置。记录整机可用内存和分页压力；只结束本次创建的进程，不按进程名批量结束应用。若现有负载使结果无法区分，报告验证受限，不自行停止用户任务。（用户实例 29176 / 25608 全程未动；压力见 `machine.json` 汇总）

##### S2 — 正确性与生命周期先验收

正确性运行与性能运行分开。先验证以下内容；任一业务结果不等价，停止进入正式性能比较。

|检查对象|验收方式|
|---|---|
|完整工作区输出|`items/entries.jsonl`、`items/warnings.jsonl` 逐字节比较，核对顺序、字段证据、术语结果和完整性；`project_meta.json` 按字段比较语言、计数、文件与规则信息|
|GUI 查询|对照列表、搜索、筛选面板、排序、窗口、详情、上下文、警告分页及摘要；固定相同操作序列|
|动态身份|事先列明仅用于关联的 PID、临时根和 `view_id` 等字段及比较规则；不得忽略业务行 ID、内容、计数、顺序或依赖修订|
|边界 fixture|空工程、多文件重排、PDF 混合工程、超过默认字节预算的单条、嵌套姓名及格式字段；测试自有资源，不断言内置技能正文|
|增量与恢复|正常工程写入口提交后比较实际规范行集合及结果；取消、切换和故障只允许预期失败，不发布半状态，原入口可重新构建|

- [x] 大结果先落盘，再由测量进程之外的比较器校验，避免同时持有 A / B 两份完整结果影响峰值。首次差异输出可定位的条目 / 字段 / 顺序证据。（`tools/compare-workspace.mjs` 在测量进程之外运行，逐数据集输出哈希与首个差异）
- [x] 实际 GUI 走查或等价 renderer 驱动验证消费行为，不能只用服务层 JSON 结果宣称 GUI 已覆盖；缺失的走查项目单独列为未验证。（`tools/run-gui.mjs` 真实 Electron renderer + 原生事件，8 项逐字段比较；右键菜单、拖拽重排、替换、PDF 视觉未覆盖，已列出）

##### S3 — 正式负载矩阵与顺序

「冷」只表示新进程中尚未建立校对评估状态，不声称操作系统磁盘缓存也是冷的。A / B 预检完成后，正式大样本运行串行执行，不在后台同时构建、比较大结果或运行另一大样本。

|场景|输入与固定操作|首轮数量|用途|
|---|---|---|---|
|M1 小工程首次校对|2,000 条；打开工程 → 首次同步 → 首个列表窗口|3 对，6 次独立进程运行|小工程耗时回归|
|M2 大工程首次校对|917,793 条母本副本；打开工程 → 首次同步 → 首个列表窗口|3 对，6 次独立进程运行|GUI 冷同步峰值与耗时主比较|
|M3 大工程首次准备工作区|同一大样本；打开工程 → 直接准备完整快照 → 固定本地无操作脚本完成|3 对，6 次独立进程运行|实际快照与冷评估重叠存活时的峰值主比较|
|M4 已有 reader 后重建|同一大样本；先建立 reader，再通过正常入口改变质量规则并重建|先 1 对|检查新旧两代重叠，不作统计性收益宣称|
|M5 连续增量与刷新|100,000 条；先建立 reader 和初始工作区快照，热查询 10 次，再重复 5 轮「少量修改 → 正常提交 → 重建工作区快照」|1 对，每侧同一进程完成全部轮次|热复用、增量及持续占用观察，不作统计性收益宣称|

- M1—M3 每个场景均固定为 `A → B / B → A / A → B`，合计 18 次正式独立运行；M4 / M5 初检另有 4 次，共 22 次，不含预检、正确性、诊断或条件复测。
- M3 **不得先同步校对再准备快照**。当前工作区在请求警告前已经持有自己的全量条目快照；先预热会漏掉本次要验证的结构重叠峰值。M2 / M3 分别计算结果，不混成一个中位数。
- 每次工作完成后都执行相同的 60 秒空闲观察，再统一关闭该验证实例。M5 建好 reader 和初始快照后先观察 60 秒作为第 0 轮，随后各变更轮次也观察 60 秒；最后一轮的窗口同时作为终态观察，不重复追加。不强制 GC，不把这 5 轮当成 5 次独立进程样本。
- M4 / M5 若提示回退或未稳定，P1 暂不能完整验收；按 S6 有界追加配对，不能用一次有利结果判为无回退。

##### S4 — 正式指标、阶段边界与诊断分离

**正式主指标在运行前固定为：Windows 应用主进程的 `WorkingSet64` 完整运行采样峰值。** 该 PID 包含 Electron main、Backend Runtime worker 和 compute worker。保存原始字节，报告使用 MiB（`bytes / 1024²`），不直接与 P0 的 MB 数字拼接成产品收益。

|时间点|统一含义|
|---|---|
|`t0`|验证进程启动，采样器事先就绪|
|`t1`|后端 ready|
|`t2`|工程加载完成|
|`t3`|目标负载开始；M1—M3 之前不调用会启动质量评估的探针；M4 在旧 reader 就绪后、提交规则变更前标记；M5 在第 0 轮观察结束后标记|
|`t4`|目标负载成功完成：M1 / M2 已取得首窗口，M3 快照写盘及固定脚本完成，M4 新评估发布并完成目标查询，M5 第 5 轮快照准备完成；失败另行记录|
|`t5`|`t4` 后 60 秒空闲观察结束，随后关闭实例|

- [x] 主峰值取 `t0`—`t5`；总端到端耗时取 `t0`—`t4`，另报负载耗时 `t3`—`t4`、加载耗时及观察窗口内的变化。主指标不能事后换成降幅更大的同步区间峰值。（同步区间仅作补充：M2 −35.6%、M3 −45.0%，方向一致）
- [x] M4 另报 `t3`—`t5` 的重建区间峰值，不能用此前冷同步的更高峰值掩盖重建回退。M5 分别记录第 0—5 轮窗口及占用趋势，观察等待不计入单次业务操作耗时；按各轮业务耗时检查回退，不用包含固定等待的总时长判为无回退。（M4 A 2,893.11 / B 1,612.25 MiB；M5 五轮末 20 s 中位与逐轮业务耗时均已报告）
- [x] 独立采样器目标间隔 50 ms，记录实际时间戳、间隔和缺失覆盖。同步记录主进程 `PrivateMemorySize64`（私有提交）、renderer 及相关子进程占用；采样器和比较器不计入应用进程树。（22 轮 59,348 样本，间隔中位 62.8–63.3 ms，无 >500 ms 缺口；`sample-main.csv` / `sample-tree.csv`）
- [x] 相关线程不各自相加 RSS；`PrivateMemorySize64` 不冒充物理驻留。若汇总多进程工作集，使用同一采样时刻并说明共享页重复计入，不能累加各 PID 在不同时间的最大值。脚本子进程单独报告。（`processTree` 为同一 tick 求和，报告中已标注共享页重复计入）
- [x] 空闲观察报告完整 60 秒序列及最后 20 秒的工作集 / 私有提交中位数，未稳定就标注未稳定，不承诺已测得长期常驻基线。（各场景末 20 s 中位已列；B 侧末段更高，明确不宣称常驻改善）
- [x] 正式构建不带阶段内存探针，不使用 `--expose-gc`、强制 GC、堆快照或不同堆上限。外部驱动保存操作边界；细分校对区间、各 isolate 堆和资源计数在另行诊断运行中观测，不混入主结果。（正式构建无探针；isolate 级诊断未做，已列为未验证）
- [ ] 诊断覆盖读取、发送、worker 评估与回包、reader 吸收 / 建序 / 发布、工作区排序 / 导出 / 写盘；记录 `pid`、`threadId`、`isMainThread`、`heapUsed`、`heapTotal`、`external`、`arrayBuffers`。长同步循环按固定工作量检查，不只依赖可能被阻塞的定时器；`external` 与 `arrayBuffers` 不重复相加。（**未完成**：本轮只有 PID 级与进程树口径，isolate 级诊断未执行，已作为未决项列入 S7）

##### S5 — 热复用、增量与故障收尾

此组允许在隔离验证构建中观察内部计数，但不得修改质量判定或替代正常工程写入口；带探针结果不作为正式内存收益数据。

|操作|必须观察的行为|
|---|---|
|连续查询列表、窗口、警告和摘要|不新增全量同步作业，不再次全量读取条目|
|少量译文编辑并提交|只评估实际提交的规范行变化集合，不假定业务重复协调必然只改一条；不新增全量作业|
|重复准备工作区快照|文件可重建，但校对身份有效时不重新全量评估；本轮仍保留原宽警告导出|
|质量规则失效重建|同身份只构建一次；旧状态与候选可安全重叠，不混合规则修订，最终完整发布|
|文件重排、PDF 内容更新|纯排列和独立页面更新不误触发全文重评估；真正影响文本判定的格式上下文变化须失效|
|批次回包前 / 吸收期间取消或切换工程|不吸收迟到结果；游标、builder、worker 上下文和作业槽位收尾后才进入下一次构建|
|计算线程退出、构建失败后重试|仅对验证实例做故障注入；不发布半状态，重建线程或通过原入口重试可恢复|

- [x] 对 B 证明最大在途批次数为 1，批次满足条数 / 估算字节限制，超长单条独立处理；返回和失败后没有残留 builder、批次、作业监听器或文件句柄。A 记录原实现机制，不要求它满足 P1 新协议；对照业务结果与恢复终态，而非要求取消时序和内部消息形状完全相同。（在途批次数与批次预算由 P1 源码测试证明：`compute-worker-integration.test.ts` 的背压 / 取消 / 线程退出用例，以及 `item-cache.test.ts` 的批次预算与超长单条用例；P3 只做业务结果对照）
- [x] 检查正常运行、取消和失败后均能结束验证进程并回收本轮材料；不清理用户安装、当前会话、`work` 或 P0 证据。（22 轮全部正常退出，`quit` 标记齐全；`m3-1-a-invalid` 的进程树已用 `taskkill /PID /T /F` 只结束该轮；P0 目录与用户实例未动）

##### S6 — 统计、复测与进入下一阶段的决定

数值门槛统一见第 6 节，本轮将其中 15% 峰值降幅及 10% 端到端耗时上限作为准入条件，不事后改阈值。

- M2 / M3 分别报告所有轮次、各自峰值与耗时中位数、范围，以及逐对差值。峰值降幅为 `(median(A) - median(B)) / median(A)`；基线波动按 `(max(A) - min(A)) / median(A)` 报告，降幅还须超过该波动，不能只挑最好的一轮。
- M1 同时报告绝对毫秒差、比例和跨轮波动，按同一 10% 耗时上限检查；超出且受噪声影响时进入有界复测，不因样本小直接放行。M2 / M3 的总耗时达标但负载区间明显恶化时也先调查，不用加载耗时掩盖同步退化。
- 若配对方向冲突、差值未超过基线波动，或 M4 / M5 不能确认无回退，该场景最多追加 3 对，初始与追加结果合并报告。仍无法区分时结论为「未决」，不无限重跑；明显不足或明确回退直接调查，不靠追加轮次改变门槛。
- 所有尝试保留日志。资源缺失、数据根越界、输入不一致、测量关键区间缺失、错误预热或已证实的独立驱动 / 环境故障才可记为无效；不得因内存或耗时不好排除轮次。候选实现导致的崩溃、OOM、超时或卡住驱动属于失败结果，不作为环境无效丢弃。无效配对排障后整对重跑，单个场景最多重跑 2 对；超出则阻塞并报告。

|结果|决定|
|---|---|
|功能通过，M2 / M3 整段峰值均达标，耗时与 M1 / M4 / M5 无明显回退|仍须按 §6 核对稳态要求；不以峰值 / 耗时通过代替全部门槛。P2 独立验证后已回退，当前收尾见 §8|
|同步区间下降，但完整运行峰值未达门槛|只报告局部改善，定位加载、排序、旧新两代或导出等边界，不宣称整个应用达标|
|功能差异、耗时回退或恢复失败|停止扩展 P2，先定位 P1 问题；任何修复后重新固定构建并验证受影响场景|
|占用持续增长或观察窗口未稳定|区分合法缓存、保留页与真实引用持有；不直接定性泄漏，也不宣称常驻无回退|
|噪声或环境限制使结论不清楚|保留未决项，不停止用户任务或改变观测口径来制造结论|

##### S7 — 产物与交付

- [x] 原始材料存入 `C:\Users\bennyli\AppData\Local\Temp\opencode\lg-p3-p1-<运行标识>\` 下的独立目录；此处只是计划落点。不得覆盖 P0 的 `lg-p0-20261106-01`。（实际目录 `lg-p3-p1-20261106-01`，P0 目录未被写入）
- [x] 保存构建与输入 manifest、差异清单、环境 / 路径预检、正确性文件与哈希、每次运行的操作日志 / 内存采样 / 阶段时间、诊断日志、无效原因和最终结果表。诊断与正式结果分目录标识，失败轮次也保留。（`S0-manifest.md`、`build-identity.json`、`RESULTS.md`、`runs/*`、`runs/_retired/*`）
- [x] 汇总表至少包含场景、A / B 构建身份、有效配对数、主峰值中位数 / 范围 / 降幅、私有提交峰值、子进程占用、总耗时与负载耗时、空闲观察及功能结论。（`RESULTS.md` §5 与 `runs/run-table.md`）
- [x] 更新本文件的完成状态与未决项，交付 P1 是否达标及其适用样本 / 平台。长期文档只在已确认设计边界变化时维护，不写入实验数字。（本项表示历史报告已交付，不表示所有门槛通过。收尾审计纠正归属：`docs/AGENT_RUNTIME.md` 的相关改动属于内存方案，`docs/FRONTEND.md` 才属于新窗口建工程任务；本次只删除前者失效的 P2 窄导出实现断言，保留跨层不变量，见 §8）
- [x] 不提交、不推送、不替换安装，不触碰当前应用。若后续确实需要这些操作或真实模型验证，先单独确认具体范围。P2 / P4 / P5 不因本次计划确认自动获得执行授权。（全程未提交、未推送、未替换安装，用户实例未动）

##### S0—S7 执行结果（2026-11-06，已执行，含未完成项）

**历史报告判定为「P1 通过本轮产品验收」；2026-11-07 收尾审计将其拆开表述。** 功能、完整运行峰值与耗时证据成立，但冻结协议的稳态要求与 M2 / M4 空闲占用升高存在冲突，不能称全部门槛通过，详见 §8。原始 `lg-p3-p1-20261106-01/RESULTS.md` 保持历史原貌，不重写实验结论。P3 也仍缺 PDF 页面视觉、实际线程身份与 isolate 级归因；P2 N3 已验证已有 reader 后导出行为，但两侧均含 P1，不能替代 P1 有无的性能对照。

|场景|有效对|A 峰值中位 MiB|B 峰值中位 MiB|降幅|A 波动|A `t0–t4` 中位|B `t0–t4` 中位|耗时变化|功能|
|---|---|---|---|---|---|---|---|---|---|
|M1 2,000 条|3|508.91|505.79|−0.61%|0.74%|8,446 ms|5,884 ms|−30.33%|等价|
|M2 917,793 条冷同步|3|2,358.92|1,614.30|**−31.57%**|6.43%|88,835 ms|91,604 ms|+3.12%|等价|
|M3 917,793 条首次快照|3|2,537.27|1,423.01|**−43.92%**|10.85%|135,770 ms|133,991 ms|−1.31%|等价|
|M4 reader 后重建|1|2,893.11|1,612.25|−44.27%|—|158,502 ms|145,322 ms|−8.32%|等价|
|M5 五轮增量|1|1,002.41|837.52|−16.45%|—|348,008 ms|349,401 ms|+0.40%|等价|

- 主指标为 Windows 应用主进程 `WorkingSet64` 的 `t0–t5` 采样峰值（MiB）。22 次有效正式独立运行（另有 1 轮因驱动故障判为无效并整对重跑），无追加复测；采样 59,348 点，间隔中位 62.8–63.3 ms，无 >500 ms 缺口。
- M2 / M3 六对差值方向全部为 A > B，最小降幅 28.20% 仍高于 A 侧 6.43% 波动。M4 重建区间（`t3–t5`）峰值同样下降 44.27%，未被此前冷同步峰值掩盖。M5 五轮改动各 3 行、快照均重建成功，末 20 s 占用平稳（A 299→301 MiB、B 315→308 MiB）。
- S2 正确性先行：917,793 条完整快照 10 个数据集逐字节一致（`items/entries.jsonl` 264,656,903 字节同哈希）；边界 5 用例（空、多文件重排、嵌套字段、17 MB 单条、PDF 混合）全部一致；真实 renderer 8 步 GUI 走查逐字段一致（警告摘要 31 条）。
- 无效轮次仅 1 个（`m3-1-a-invalid`）：驱动 mock 的 keep-alive 让 Undici 空闲 4 s 抛 `socket idle timeout`，应用按致命错误退出，`t4`/`t5` 缺失。改为 `Connection: close` 后整对重跑，未因内存或耗时排除任何轮次。

**本轮未决与不宣称**

- 常驻基线未降低：末段空闲 20 s 工作集中位 B 侧在 M2 / M4 明显高于 A（+32.95% / +61.55%）。历史报告把它解释为 V8 保留页代价，但缺 isolate / 引用持有诊断，当前只能记录现象、保留原因未决；「降低空闲常驻基线」未达成，且与 §6「固定观察窗口内基线不恶化」的门槛存在冲突。
- isolate 级诊断（`threadId` / `heapUsed` / `external` / `arrayBuffers`）本轮未执行，只有 PID 与进程树口径；P0 的 isolate 数字不代表 P1 接入后的产品值。
- 脚本子进程为「尽力捕获」（M3 命中 1/3 轮、M5 仅 A 侧命中 2 个），不足以判定工作集变化；P4 目标未验证。
- 未做新窗口新建工程的人工点击验收；未覆盖右键菜单、拖拽重排、替换、翻译执行按钮与 PDF 页面视觉。
- M3 / M5 的模型端点为本机 `127.0.0.1` 固定桩（出网阻断、无费用、未改产品代码），与「不发送 Agent 消息」的字面要求不同。
- 内存压力受限：整机可用 1.55–4.88 GiB / 15.36 GiB、提交 27.60–30.41 GiB / 47.66 GiB、用户实例占用 1.08–3.38 GiB。两侧同环境交错运行，方向一致且远超波动，但绝对值不可外推。
- `RESOURCE_PATH_PATTERN` 在无分隔长字母串上退化（20 万字符约 49 s；850 万字符抛 `RangeError`）是既有缺陷，A / B 相同，未在本轮修复。
- M4 / M5 的 `run-input.json` 为 `projectCopies: []`：归档时副本已被清理，这两个场景只能用 `evidence.json` 的夹具路径 / 字节数与夹具哈希做输入身份，缺逐轮副本哈希。M1—M3 有完整副本哈希。

**后续授权状态：** 目前仅执行 §8 的第 1、2 步。P1 已有收益证据不等于完整验收或交付放行；P2 N1—N4 已执行后回退，重启 P2、补证运行、P4 / P5、提交、推送与替换安装均不在本次授权内。

### P4 — 脚本按单元读取（独立原型，后续再开）

- [ ] 先量标准校对脚本“装载快照 → 选单元 → 读取上下文 → 写进度”的独立子进程峰值，再验证有界读取 helper，不把子进程收益混入 P1 的 MAIN 结论。
- [ ] 首选完整 JSONL 配合可重建的磁盘定位索引，按 `item_id` / 文件位置读取所需条目、前后邻近语境和警告；索引随快照世代发布、失效和清理，不复制一份全文常驻内存。
- [ ] 初次建范围可流式扫描；保留完整范围与进度清单。ID 清单仍可能为 `O(N)`，不能宣称整个脚本常量内存，也不能直接把裁成 50 条的数组喂给假定全量输入的旧 helper。
- [ ] 先在真实 runtime / 文件边界中验证机制，再调整标准校对脚本和产品技能指引；既有完整 JSONL 读取仍可用，不收紧用户脚本权限。
- [ ] 用测试自有快照验证范围、长字段切片、邻近上下文、已访问 / 未决 / 在途条目、重复恢复、指纹失效、缺失索引重建与不重复提交；不让自动化测试依赖内置技能的名称、数量或正文。

### P5 — 常驻索引轻量化（可选，不阻塞前面阶段）

- 只有仍存在明确空闲基线目标，并量清可回收的重复对象后才立项：正文由 `ItemCache` 拥有，校对侧保存身份和必要评估 / 排序事实，展示按窗口组装。
- 单独验证修订一致性、查询耗时、数字身份边界、PDF 和增量行为，不从有限列式样本外推全部安全性。
- 不同时保留对象镜像和列式镜像，不承诺节省固定 MB；不将该阶段作为 P1 的隐含依赖。

## 6. 测量协议与通过标准

### 公平性和观测

- 每次使用全新的相同运行环境和同一冻结输入；不能在基线结果仍存活的进程里运行候选。完整运行从事实加载前采样到输出写盘和收尾后，另标记校对同步区间。
- 先做一次预检排除资源缺失，再至少运行 3 对交错顺序的 A/B；C / D 单独标记。记录所有有效轮次、离群点及排除原因，不把不同历史任务窗口当基线。
- 主比较不使用 `--expose-gc`、强制 GC、堆快照或不同内存限制。需要诊断 GC 时单独运行，不能混入收益数据。
- 用独立进程连续采样进程 RSS / Windows 工作集和私有提交，建议间隔 50 ms；平台指标按原名分别报告，不互相冒充。报告这是采样峰值而非绝对峰值。
- 另行诊断运行中，每个相关 isolate 定期记录 `pid`、`threadId`、`isMainThread`、`heapUsed`、`heapTotal`、`external`、`arrayBuffers`；同步长循环要在固定工作量检查点记录，不能仅靠被阻塞的定时器。`external` 与 `arrayBuffers` 不重复相加；带探针运行不混入正式主比较。
- 分阶段覆盖输入读取 / 发送、worker 接收 / 评估 / 回包、reader 吸收 / 最终建序 / 发布、警告查询 / 投影 / 写盘及固定空闲观察窗口；P2 历史候选另含窄导出。测量前固定观察窗口，未稳定就标注未稳定。
- 线程共享一个进程，RSS 不按线程累加；脚本子进程另报。若汇总多进程 RSS，要说明共享页可能重复计入，私有提交不是实际物理驻留。
- 除内存外记录端到端耗时、各阶段耗时、GC 诊断开销、在途数量与持有状态。检查返回 / 异常后是否仍有 builder、批次、任务监听器或文件句柄被持有。

### 投入产出门槛

以下门槛在 P0 首轮正式 A/B 前冻结，之后不能为了达标临时更换统计口径；P0 判定见上文。

- **功能硬门槛：** 结果、计数、顺序、修订和增量全部等价；不存在丢数据、重复计算发布、半快照或生命周期退化。
- **B / D 的限批接入门槛：** 完整大样本主进程采样峰值中位数建议下降至少 15%，且降幅超过基线跨轮波动；端到端耗时中位数增幅不超过 10%。完整应用与普通规模工程不得有明显回退。
- **C 的窄导出单独判断：** 不要求它独自达到全流程 15%；必须量到导出阶段的分配、占用或耗时改善，且全流程无回退，才以其较小维护成本决定接入。
- **稳态与重复运行：** 固定观察窗口内基线不恶化，热查询 / 少量增量不重新全量计算；多轮占用上升需先区分合法缓存建立、未回收页与真实持有，不能直接认定泄漏。
- 未达门槛只表示该实现尚不值得接产品。若峰值转移到最终排序、快照条目排序、加载或脚本进程，明确记录新边界，暂停扩大改造，不再据差值猜测原生内存主因。

## 7. 自动化验证与交付

P1 的核心行为文件：`item-cache.test.ts`、`cache-manager.test.ts`、`proofreading-cache.test.ts`、`proofreading-reader.test.ts` 及 `compute-worker-client.test.ts` / `compute-worker-entry.test.ts` / `compute-worker-task.test.ts`。真实线程的背压、取消、退出和收尾契约已由 `compute-worker-integration.test.ts` 覆盖；该证据不替代 P3 的完整产品拓扑和性能验收。

P2 历史实现曾由 `proofreading-reader.test.ts`、`proofreading-cache.test.ts`、`proofreading-query-service.test.ts` 与 `agent/workspace/service.test.ts` 覆盖空 / 全警告、字段证据、去重计数、长文本、多文件、PDF、导出失效与失败恢复。跨层 fixture 比较宽 / 窄输出，N1—N4 产品 A/B 的 10 对 canonical 比较也已完成，正确性通过，性能收益未证实。P2 实现与配套测试现已恢复 P1 基线，历史 192 项结果只证明曾接入实现，不能冒充当前窄导出仍存在。历史命令：

```powershell
npm test -- --project node src/shared/proofreading src/backend/cache/proofreading-cache.test.ts src/backend/proofreading/proofreading-query-service.test.ts src/backend/agent/workspace/service.test.ts
```

按 [WORKFLOW](docs/WORKFLOW.md) 选择范围，基础命令：

```powershell
npm test -- --project node src/backend/cache/item-cache.test.ts src/backend/cache/cache-manager.test.ts src/backend/cache/proofreading-cache.test.ts src/shared/proofreading/proofreading-reader.test.ts
npm test -- --project node src/backend/worker/compute-worker-client.test.ts src/backend/worker/compute-worker-entry.test.ts src/backend/worker/compute-worker-task.test.ts src/backend/worker/compute-worker-integration.test.ts
npm test -- --project node src/backend/proofreading/proofreading-query-service.test.ts src/backend/agent/workspace/service.test.ts
npm run typecheck
npm run lint
npm run check
```

运行时 / 脚本读取变化再按触发条件追加工作区、工具、Backend Runtime 和真实 Electron bootstrap 验证；不是每个阶段无差别跑全套。文档交付只校对归属、相对链接、锚点与差异，不将源码测试结果冒充新原型证据。

每阶段交付：改动范围、行为对照、采样原始文件、运行清单与版本 / 哈希、内存和耗时统计、未决事项、是否进入下一阶段。原型与真实工程材料放批准的临时目录，不进构建 / 自动化测试依赖；长期设计文档只收录确定的跨层设计意图，不再存放实验数字或未证实的主因。

## 8. P1 收尾计划与第 1、2 步审计结果（2026-11-07）

### 范围、证据位置与授权

- 本次完成差异归属盘点、冻结身份核对、已有证据审计和计划状态校正；不修改产品源码、测试、配置或内置资源，不运行测试、构建或应用。
- 新材料单独保存于 `C:\Users\bennyli\AppData\Local\Temp\opencode\lg-p1-closeout-20261107-01\`。`AUDIT.md` 是详细盘点与证据矩阵；`inventory-before.json`、`source-identities.json`、`build-identities.json`、`evidence-audit.json`、`audit-summary.json` 是机器清单；原工作区差异与待改文档也已备份。
- 不改写 P0 / P1 / P2 目录中的历史证据。仅更新本文件的当前判断，并删除 `docs/AGENT_RUNTIME.md` 中已不成立的 P2 实现描述；长期文档保留跨层不变量，不写入实验数字。
- 不停止用户实例、不读取真实用户数据或修改真实工程、不替换安装、不发送真实模型请求、不提交或推送。第 3—5 步仅写计划，尚未执行、未自动获得授权。

### 第 1 步 — 差异归属与候选边界（已完成）

盘点基点为 `6210aee0ff07f35a35e43ccd27ad82bbf94c4d0c`，分支为 `feat/agent-proofreading-auto-resume`；暂存区为空，47 个已跟踪文件修改、1 个未跟踪文件。逐块审阅结论如下，完整路径与差异块见 `AUDIT.md` / `inventory-before.json`：

|归属|数量|内容与处理|
|---|---:|---|
|P1 运行时|7|`cache-types.ts`、`item-cache.ts`、`proofreading-cache.ts`、三个 `compute-worker-*` 运行时文件、`proofreading-reader.ts`；保留|
|P1 测试与接口夹具|10|9 个已跟踪测试及未跟踪 `src/backend/worker/compute-worker-integration.test.ts`；保留，后者是正式行为测试，非临时文件|
|内存设计说明|1|`docs/AGENT_RUNTIME.md` 的 5 个差异块均属内存方案；最后一块混有失效的 P2 描述，本次只去掉该实现断言|
|其他任务|29|新窗口建工程的后端 / 宿主 / 前端、五语言的两组文案和 `docs/FRONTEND.md`；全部保留，不纳入 P1 候选；其中宿主文件还带少量格式调整，不另作业务改动归因|
|任务记录|1|本文件包含 P0—P5 计划与历史实验，单列，不按源码文件数计算|

- 当前 `src/` 的 1,741 个文件与 P1 冻结 `src-B`、P2 冻结 `src-A` 逐字节一致；另核对 142 个受控输入（`builtin/`、`public/`、`buildtools/`、依赖清单 / 锁文件、TypeScript 配置与版本文件）也一致。此数量只指本次指定范围，不沿用历史「副本共 1,907 文件」的全目录口径。
- P2 的四个运行时文件和四个测试均包含在上述一致性核对内；当前工作区警告路径是 `query_warnings` → `read_warning_page` → `project_agent_workspace_warning`，无须再回退 P1。
- P1 / P2 各 A / B 共四份冻结产物的 `app.exe` 与 `app.asar` 哈希及 ASAR 大小均符合 manifest；仅检查关键资源目录 / 文件存在，没有启动应用或宣称整棵依赖资源已验证。
- 这证明当前源码可关联历史候选；不证明「只取 P1、排除新窗口任务」的独立补丁已经验证。历史 A / B 都保留了其他任务；若以后要拆分提交 / 构建，另固定拆分候选身份并验证受影响边界。本次不暂存、不拆文件。

### 第 2 步 — 证据矩阵与状态校正（已完成）

|检查项|已核实证据|仍缺什么 / 当前结论|对后续的约束|
|---|---|---|---|
|源码身份与 P2 回退|当前源码 / 受控输入与 P1 B、P2 A 一致，四份历史 EXE / ASAR 身份相符|依赖目录字节、全量发行资源完整性未重验|可复用既有证据；后续启动前仍做隔离与资源预检|
|P1 自动化行为|冻结计划记载 48 文件 / 541 项，含真实线程 7 项；当前测试源码一致|本次未重新获得 541 项原始机器日志，也未重新运行|作为历史证据，不称本轮新通过；仅有新增源码变化 / 证据缺口才补对应测试|
|回退后验证|本会话已有 4 文件 / 125 项及类型、lint、边界、相关格式、差异检查通过记录|不是全仓测试，也不是重新完整验证所有 P1 场景|文档校正不触发重复全仓测试|
|P1 产品功能与峰值 / 耗时|11 对 canonical 比较、22 轮档案齐全；从 `metrics.json` 重算 M2 / M3 降幅 31.57% / 43.92%，耗时 +3.12% / −1.31%；完整快照、5 边界、GUI 8 步比较无差异|未重新分析原始 CSV，结论限原样本 / Windows 环境|保留局部通过结论，不因本次文档工作重跑全部 A/B|
|已有 reader 后导出|P2 N3 三对；A 含 P1 / 宽导出，当前源码与该侧一致，宽窄结果相同|缺少不含 P1 的对照侧|行为已观察；不得把 N3 写成 P1 的增益或无回退对照|
|PDF|P1 边界为 TXT + 3 页 PDF，快照 / 页数一致|未做页面渲染与交互视觉对照|进入第 3 步候选补证清单，不称完整 PDF 验收|
|线程拓扑|源码、真实计算线程测试、PID / 进程树记录存在|真实产品运行的 `threadId` / `isMainThread` 与启动产物未完整关联|后续独立诊断补证，不把源码推断当运行记录|
|稳态与完整验收|M2 工作集空闲末 20 s 中位 703.32 → 935.08 MiB（+32.95%）；M4 580.65 → 938.06 MiB（+61.55%）；M5 五轮无累积上升。2026-11-08 原始采样复核确认增幅非测量假象、60 s 内已平台化，并区分了工作集与私有提交口径（见「第 3 步第 1 项」小节）|冻结 §6 要求「固定观察窗口内基线不恶化」，历史报告却称峰值 / 耗时通过即可验收；要求和结果冲突|阻止宣称全部门槛通过及自动交付放行；不自动回退 P1，也不事后改阈值|
|isolate / 内存原因|11-08 四条诊断路线收口：+135 MiB 稳定、平台化、非泄漏、非新线程/虚拟空间扩张，机制指向 V8 保留页/外部内存；但从未在产品 isolate 内定量归因|「保留页 vs 合法缓存 vs 真实引用持有」仍属未决；「V8 保留页」历史解释仍无产品级证据|低成本零侵入证据已拿齐，按用户决定停止补证；原因列为未决，不写进验收结论|
|输入与退出证据|M1—M3 有归档副本哈希；M4 / M5 有夹具身份和路径；P2 20 轮、10 对记录齐全|M4 / M5 共 4 轮 `projectCopies: []`；P2 退出清理有长等待 / 兜底结束记录|不补造历史哈希；未来逐轮启动前固定副本哈希并记录退出链，不把指标封存等同关闭正常|
|P2 决策|20 轮、10 对正确性相同；收益未证实，N2 B 峰值高 7.04% / A 波动 4.51%|N2 原因未决，P2 已回退|不继续 P2 调参或补测，不删除失败轮次|
|其他任务与平台|新窗口任务与历史双方同源；未人工验证新建窗口、右键、拖拽、替换、翻译按钮；本轮仅 Windows|不能由 P1 A/B 推出其他任务功能已验收或其他平台已验证|保留无关改动，其交付单独决定|

审计只读取原始比较 JSON 并重算归档指标，没有重新运行产品、测试、采样器或大型快照比较器。21 对 canonical 文件（P1 11 + P2 10）的业务比较均为相同；42 轮均存在指标、证据、阶段、输入记录和主进程 / 进程树采样文件，阶段齐全，记录的 renderer 错误为 0。档案存在不等于所有证据链完整，缺口以表中说明为准。2026-11-08 的稳态复核另从 8 轮原始 `sample-main.csv` 重算，只读、不启动应用，见下节。

**当前决策门：** P1 功能与峰值 / 耗时证据保留；完整验收未收口。若要求遵守原「稳态不恶化」门槛，现有结果不能放行，应先调查再决定修复或取舍；若愿意接受更高空闲占用换较低峰值，须用户明确接受并写成新的交付约束，不能改写旧门槛或旧结果为全部通过。此门未解决前，不进入提交 / 安装替换。2026-11-08 稳态复核确认恶化真实且已平台化、四条诊断路线收口后仍未定量归因，决策收敛为「稳态取舍决策门」（见本节末），不由补证自动解决。

### 第 3 步第 1 项 — 稳态原始采样复核（2026-11-08，已完成）

只读重算 M2 三对 / M4 一对共 8 轮的归档 `sample-main.csv`，不启动应用、不重跑采样器、不改写实验目录。报告与逐轮数据在 `C:\Users\bennyli\AppData\Local\Temp\opencode\lg-p1-steady-review-20261108-01\`（`STEADY-REVIEW.md` / `steady-review.json`）。结论收紧了证据矩阵与决策门里单一的 +32.95% / +61.55% 表述：

- **增幅不是测量假象。** `elapsed_ms` 与 `timestamp_utc` 同源（仅毫秒级舍入）；归档口径、绝对末 20 s、完整 60 s 三套重算一致，归档值与 `metrics.json` 相符。归档 `idleLast20s` 因采样零点早于 `t0`，实际窗口约 21–23 s，但空闲曲线已平台化，读数不受影响。
- **不是持续泄漏或窗口未稳定。** 8 轮均在 `t4` 后前 20 s 回落、后 40 s 水平；末 20 s 工作集极差 < 0.2%、斜率≈0。历史「完整 60 s 负斜率」只反映前段回落，不代表稳态仍在下降。
- **两种口径共同确认稳态恶化真实，但幅度须分开讲**（冻结主指标是 `WorkingSet64`）：

  |口径|M2（A→B）|M4（A→B）|性质|
  |---|---|---|---|
  |`working_set`（主指标）|703.32 → 935.08 MiB（+32.95%）；逐对 +19.69% / +41.79% / +12.65%|580.65 → 938.06 MiB（+61.55%）|方向确定，但被 OS 工作集修整放大、逐对离散；A 侧多轮工作集明显低于自身私有提交（最大差 198 MiB）|
  |`private_bytes`（私有提交，非物理驻留）|795.12 → 931.68 MiB（+17.17%，约 +135 MiB）；逐对 +17.26% / +17.07% / +17.06%|779.04 → 930.88 MiB（+19.49%）|稳定、可复现的额外提交，排除「纯 OS 噪声」|

- **峰值收益不受影响。** 8 轮负载区间 `private_bytes` 峰值 B 侧仍明显低于 A 侧，与 `working_set` 主峰值同向；峰值下降与空闲基线上升是同一方案的两个不同面，不互相抵消。
- **仍未决：** 这约 +135 MiB 来自哪个 isolate、是保留页 / 合法缓存 / 真实引用持有，尚无产品级诊断；历史「V8 保留页」解释无证据，不能沿用。两种口径都不支持把原因定性为「持续泄漏」；`private_bytes` 是私有提交，不能直接称作「物理常驻增加 135 MiB」。

对决策门：本复核未改变「峰值证据保留、完整验收未收口」的判断，只把稳态幅度细化为分口径结论。第 3 步第 4 项据此授权；其收口结论与稳态取舍决策门见下方两小节。


### 第 3 步第 4 项 — 稳态 / isolate 诊断收口（2026-11-08，已完成，未定量归因）

授权目标为回答「B 侧空闲稳态多出的约 +135 MiB 私有提交来自哪个 isolate」。按「先零侵入、证据不足再扩范围」依次执行四条路线，**全程未启动产品实例、未重建、未改产品源码、未碰用户实例、未写系统 ETL**；结论分层如下：

|路线|结果|产物|
|---|---|---|
|归档 OS 计数深挖|**有定性结论**：+135 MiB 在主进程 PID 内、`t4` 峰值回落完成后才固定、平台化、非持续泄漏；平台期 `threads`（60–63）、句柄、子进程数、不同 PID 数、`virtual_bytes` 两侧几乎相同，排除「新建线程 / isolate / 进程」「虚拟地址空间扩张」。与「V8 已提交未归还保留页 / 外部内存」画像一致，但未定量。`private_bytes` 与 `paged_bytes` 在 Windows 取同一计数器，恒等、不是独立证据。|`lg-p1-isolate-diag-20261108-01\DIAG-ARCHIVE.md` / `diag-archive.json`|
|V8 flag 零侵入对照|**证伪**：纯 `node` 预检 4 组证明进程级 V8 flag 会传播到 worker isolate，但冻结 `app.asar` 内无人调用 `gc()`，只加 `--expose-gc` / `NODE_OPTIONS` 时空闲 `heapTotal/external` 与基线逐项相同；`--max-old-space-size` 属 §6 禁止的不同内存限制。原「原封不动 A/B + 只加 flag 跑 M2」无判别力，故未执行两轮大工程。主动 `gc()` 仅让 toy 的 `external` 回落约 59 MiB，属 Node 裸进程机制佐证，不能定量归属产品。|`lg-p1-v8flag-probe-20261108-01\PROBE-REPORT.md`|
|OS 级提交分类|**受阻**：本机有 WPR `VirtualAllocation`/`Heap`/`ReferenceSet` profile，但非管理员实测 `wpr -start` 为 `Access denied (0x80070005)`；ETW 整机采集会连带当前 11 个用户实例，且历史 M2 无留存 `.etl`，须重跑大工程且扩大授权范围。未启动产品、未写系统 ETL、无残留 WPR 会话。|`lg-p1-osclass-probe-20261108-01\OSCLASS-PROBE.md`|
|复用 P0 独立 harness|**契约不符**：`harness-sync.mjs` 硬编码 P0 原型 `proofreading-reader-batch.ts` 并调 `run`/`sync_evaluated_full`/`read_warning_narrow_page` 等 P1 已移除的 API，无 `--side` 指向 `src-A`/`src-B`；可复用的只有 `worker-bootstrap-compute-stats.mjs` 堆采样范式。要跑 P1 差分须按 P1 契约新写驱动，且只覆盖 main + compute 两个 Node isolate，仍不能定量归属产品 PID。未启动产品。|`lg-p1-p0harness-probe-20261108-01\P0HARNESS-PROBE.md`|

**收口结论：** 低成本、零侵入、不重建、不提权、不动用户实例的证据已拿齐。+135 MiB 是稳定、平台化、非泄漏、非新线程/虚拟空间扩张的额外私有提交，机制上指向 V8 已提交保留页 / 外部内存；但**从未在任何产品 isolate 内定量归因**，「保留页 vs 合法缓存 vs 真实引用持有」仍属未决，历史「V8 保留页」解释仍无产品级证据。再进一步必然要突破边界（提权整机 ETW / 重建诊断构建破坏冻结构建身份 / 写新 P1 驱动跑大工程且仍只覆盖两个 isolate），边际收益低于成本，故按用户决定**停止补证**。以上四项均为独立诊断证据，不并入 §6 正式 A/B 统计。
### 第 3 步 — 有界补证计划（第 1 项已完成；第 4 项诊断已收口）

稳态要求已通过第 1 项原始采样复核澄清；第 4 项诊断按用户决定收口、未定量归因、停止补证（见「第 3 步第 4 项」小节）；其余项仍需各自确认。所有运行使用新临时根、独立工程副本、应用根、`userdata`、Chromium 数据、日志、端口和进程，不向现有用户实例注入探针。

1. **候选与隔离预检。** 优先在新目录复用经完整资源预检的同一组 P1 冻结 A / B，A 无 P1、B 含 P1，两侧无 P2；不能把 P2 A / B 用作 P1 对照，也不能混用两次实验的 ASAR。记录 EXE、ASAR、入口脚本、依赖 / 资源身份与实际数据根。预检失败先报告重建范围，不在旧证据目录构建或修改共享链接资源。
2. **PDF 功能视觉。** 使用测试自有 TXT + 3 页 PDF 夹具，预先冻结输入与操作：打开工程、建立 reader，按自然顺序从校对列表分别打开 3 个 PDF 页面行，检查文件身份、原稿页码和原图；另对 TXT 条目核对详情 / 上下文及警告，页面行本身不伪造这些文本条目能力。原稿页通过列表选择，不假定原稿预览有翻页按钮；译文预览仅在已有多页输出时检查上一页 / 下一页。现有夹具若没有译文，则核对其实际未生成状态，多页译文交互标为未覆盖，只有另行确认固定译文准备范围后再补。每侧执行一次同序列，保留各步截图与业务字段对照、字体 / 缩放 / viewport 信息及 console / page 错误。判断语义和新增渲染差异，不要求随机身份或抗锯齿像素完全相同，不扩大为所有 PDF 导出功能验收。操作依据为 `ProofreadingPage.open_detail` 与 `ProofreadingPagePreview` / `PreviewPane` 的现有实现，当前未执行真机走查。
3. **真实线程拓扑。** 每侧独立一轮诊断，分别在 main、Backend Runtime、compute 启动和首批评估处记录 `pid`、`threadId`、`isMainThread`、实际入口与文件哈希，关联作业身份；证明走真实线程链路，不以单独 Node reader 代替。探针只加在隔离副本，不混入正式性能数据。
4. **稳态 / isolate 诊断（已收口，停止补证）。** 已执行四条路线（归档 OS 计数深挖、V8 flag 预检、OS 分类预检、P0 harness 契约预检），均未启动产品实例、未重建、未改产品源码、未碰用户实例；分层结论、受阻事实与产物路径见「第 3 步第 4 项 — 稳态 / isolate 诊断收口」小节。按用户决定不再推进重建式诊断构建 / 提权 ETW / 新写 P1 驱动。原计划中的产品内 isolate 堆采样仍未执行，列为未决，不写成完成。
5. **已有 reader 后导出的 P1 对照（按验收目标另定）。** 若要求证明该场景的 P1 性能无回退，使用不含 P1 的 A 与含 P1 的 B，沿用 N3 的固定操作但不用其两侧身份；先冻结区间，再执行 3 对交错顺序的无探针运行，分别报告完整运行与导出区间、功能输出、输入副本哈希和空闲观察。收益、耗时及有界复测仍按 §6 / S6，不因旧 N3 行为相同而免除对照。若不补此项，最终交付明确列为未验证，不能勾选整个场景矩阵完成；本次未运行。
6. **失败与重试。** 数据根越界、输入不一致、资源缺失或业务差异立即停该项。上述视觉 / 诊断项的已证实驱动 / 环境故障最多修正后重试一次，保留原尝试；正式性能配对沿用 S6 的整对重跑与复测上限。产品崩溃、取消收尾失败、OOM 或业务不等价不是无效样本。只按本轮精确身份回收自己创建的进程，不按进程名批量结束。超过上限报告阻塞。

### 第 4 步 — 最终验证选择（未执行）

- 如果后续只有 Markdown 校正，核对归属、链接 / 锚点和差异即可；不把本次审计脚本当产品测试，不重复运行全仓测试或原 22 次 A/B。
- 若源码或机器契约变化，先明确实际修复范围，固定新候选身份，再按 §7 和 [WORKFLOW](docs/WORKFLOW.md) 选择缓存、reader、worker、直接调用者及真实线程测试；运行适用静态检查与显式文件格式检查。
- 临时探针只在隔离副本，补证结束保存其差异和身份，不进入交付候选；若修改了性能路径，旧 A/B 不覆盖新候选，应另定受影响场景的无探针对照，不能沿用旧数值放行。
- 若日后把 P1 从其他任务中独立拆出，即使这些文件现与冻结副本相同，也须验证拆分后的组合；本次不执行拆分或试提交。

### 第 5 步 — 收尾交付与停止点（未执行）

交付候选路径 / 差异块清单、源码 / 构建身份、逐项功能与性能证据、失败尝试、实际执行命令、未验证样本 / 平台及稳态取舍。以「已证明／未决／不在范围」三类表述，不把缺证据改成勾选完成。
### 稳态取舍决策门（2026-11-08，待用户决定）

诊断收口后，交付判断收敛为一次明确的取舍，不再靠补证自动解决：

1. **坚持原 §6「固定观察窗口内基线不恶化」门槛**：现有结果不能放行；应先定位并修复 B 侧约 +135 MiB 额外私有提交，再按受影响场景重新固定构建身份、验证功能与性能。不自动回退 P1，也不事后改阈值或旧结果。
2. **接受 tradeoff**：用户明确接受「较高空闲稳态占用换较低产品峰值」，把它写成新的交付约束；`working_set` 主指标恶化方向确定（M2 +32.95% / M4 +61.55%），`private_bytes` 稳定增量约 +135 MiB / +17%（M4 +19%）须随约束一并披露，不把旧门槛或旧 `RESULTS.md` 改写为「全部通过」。
3. **保留未决**：两者都不选时，完整验收继续未收口，P1 仅保留「功能等价、M2 / M3 峰值下降 31.57% / 43.92%、耗时 +3.12% / −1.31%」的局部收益结论。

此门由用户决定，本次未替用户作出取舍。门未解决前不进入提交 / 安装替换；P4 / P5、P2 重启、提交、推送仍各自授权。


第 1、2 步、第 3 步第 1 项（稳态原始采样复核）与第 4 项（诊断收口）已完成；诊断未定量归因 +135 MiB，按用户决定停止补证，进入「稳态取舍决策门」（见上）由用户决定修复 / 接受 / 保留未决。第 3 步其余项、P4 基线测量、P5、提交、推送与安装替换仍分别确认。当前不建议重启 P2，也不因其回退自动否定 P1 的峰值收益。
