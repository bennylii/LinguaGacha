# 上游特性同步与演进待办（TODO）

> 基线分支：`perf/memory-query-sqlite-store`（`b858d420`）
> 参考上游：`neavo/LinguaGacha@main`（`9c64e0ea`，对比 `625a5171...9c64e0ea`）
> 整理日期：2026-12-02

本文记录已探索验证的上游特性/修复评估结果与实施待办，按依赖关系、性价比与分叉适配复杂度分级。每项均标注对应上游提交、本地涉及入口及本分叉（SQLite 派生查询库、单窗口多进程实例架构、远端小说同步 `remote-novel-sync`）的特殊约束。

---

## 一、优先实施（P0：低风险高收益修复，几乎无前置依赖）

- [x] **翻译后统一同名角色的姓名译文（`#1058` / `5dda8bbe`）**
  - **目标**：翻译后按 `name_src` 检查并统一同一角色的 `name_dst`（以高频译名为准），并同步修正 `dst` 中的旧译名。
  - **本地入口**：`builtin/skills/translation/references/item-translate.md`（仅 1 文件，+7/-3）。
  - **说明**：本地 `origin/dev` 已有 `1c12fa11`，可直接移植。

- [x] **明确内容拒绝（refusal）归入有限重试（`#1066` / `decfc8bc`）**
  - **目标**：按协议识别内容拒绝原因（`content_filter`、`incomplete.content_filter`、`refusal`/`sensitive`、Google `SAFETY`/`PROHIBITED_CONTENT` 等），归入 `response_error` 有限内容重试，不再把拒答当请求故障无限重试或误伤密钥状态。
  - **本地入口**：`src/backend/llm/llm-client.ts`、`src/backend/llm/llm-types.ts`、`docs/BACKEND.md` 及对应单测。

- [x] **模型与协议修复三件套（`#1124` / `#1111` / `#1115`）**
  - [x] **`#1124`（`bf02b5f3`）OpenAI Responses 工具调用可选参数失效**：在 `src/backend/llm/llm-pi.ts` 为 `openai-responses` 补 `supportsStrictMode: true`（本地 `@earendil-works/pi-ai@1.3.0` 已原生支持）。
  - [x] **`#1115`（`a563070e`）ChatGPT 模型列表修复**：在 `src/backend/llm/provider-model-list.ts` 移除写死的 `client_version=0.160.0`。
  - [x] **`#1111`（`189bb728`、`dca6d777`）Mistral 思考档位与原生 Chat 接入**：在 `src/domain/model-endpoint.ts`、`src/backend/llm/llm-pi.ts`、`src/backend/llm/llm-payload.ts`、`src/backend/llm/model-capability.ts` 接入 `mistral-conversations` 并泛化官方 Mistral Responses 思考档位目录借用。
    - **探索结论**：本地 `@earendil-works/pi-ai@1.3.0` 已含 `mistral-conversations.lazy`，无需先升级 Pi；实施时补单测核对 Pi 1.3.0 下 `onPayload` 与 `reasoningEffort` 行为。

- [x] **修复停止对话后工具条目仍显示执行态（`26ba83e2`）**
  - **探索结论**：**本地 100% 复现且不依赖 Pi 升级**。`src/backend/agent/agent-chat-view.ts:630` 与 `src/backend/agent/agent-chat.ts:392` 均未校验 `message.stopReason === "toolUse"`，导致中断回复中的 `toolCall` 永远停留在执行态。
  - **本地入口**：在 `src/backend/agent/agent-message.ts` 新增 `read_agent_tool_calls(message)`，由 `agent-chat-view.ts` 与 `agent-chat.ts` 共用（6 文件，+70/-18）。
  - **备注**：上游后续 `ae084555`（按实际启动投影工具条目与计时）依赖新版 `@earendil-works/pi-durable` 的 `ToolTask`，若后续升级 Pi 再一并跟进。

- [ ] **修复 Agent 正文复制与链接右键菜单（`#1119` / `a254dbfe`）**
  - **探索结论**：**本地 100% 复现且无依赖阻塞**。`src/frontend/pages/agent-page/agent-response-annotation-selection.tsx:130-140` 在右键点击时也会走 `else close()` 清掉原生选区导致无法复制；本地 `streamdown@2.7.1` 已支持 `disableAutolinkProtocols`。
  - **本地入口**：
    - `agent-response-annotation-selection.tsx`：非左键跳过选区清理，保留右键原生选区。
    - 新增 `src/frontend/pages/agent-page/agent-link-menu.tsx`，统一外链/锚点/文件链接的右键菜单（打开、复制链接、复制选中文字、跳转锚点）。
    - 同步调整 `agent-file-trigger.tsx`、`agent-markdown-link.tsx`、`agent-markdown.tsx`、`agent-message-attachments.tsx`、`src/shared/agent-workspace-file.ts`、`src/backend/agent/workspace/service.ts` 与多语言文案。

- [ ] **对话页回合快速定位导航（`#1134` / `96331ebf`）**
  - **探索结论**：**高度独立，极易移植**（5 文件，+846/-2）。
  - **本地入口**：新增 `src/frontend/pages/agent-page/agent-round-navigator.tsx`，仅在 `agent-conversation.tsx`、`agent-timeline.tsx`、`agent-page.css` 接入 `data-agent-round-id` 与跳转回调（跳转前退出自动跟随态）。

- [ ] **修复批量翻译期间校对页首屏持续加载（`202d08e7`）**
  - **探索结论**：**本地 100% 复现，后端需按本分叉 SQLite 派生查询库改写**（不可直接照搬上游内存版 patch）。
  - **根因定位**：
    1. 后端 `src/backend/cache/proofreading-cache.ts:468-471` 在 `this.synced_state === null` 时收到 `delta` 直接调用 `this.cancel_sync()`，且 `assert_sync_current` 严格比对 `items` 修订，导致大工程批量翻译期间冷构建不断被取消重来。
    2. 前端 `src/frontend/pages/proofreading-page/use-proofreading-page-effects.ts:229-239` 每次收到 `proofreading_change_signal.seq` 都立刻调用 `refresh_snapshot()`，顶掉正在进行的首屏加载。
  - **分叉适配方案**：
    - 后端：在 `sync_job` 上记录冷构建期间收到的纯 `items` 增量 `changedIds`（仅 `full`/`quality`/`project`/语言/世代变化才 `cancel_sync()`）；`assert_sync_current` 在冷构建中放行纯 `items` 修订推进；`build_full` commit 基线后，对累积 `changedIds` 回读最新条目并调用 `port.apply_item_delta(...)` 追平再发布。
    - 前端：移植 `deferred_delta`、`settled_project_path` 与 `refresh_snapshot(mode)`（`use-proofreading-page-effects.ts`、`use-proofreading-cache-actions.ts`、`proofreading-list-query-utils.ts`）。

---

## 二、核心演进（P1：有设计取舍或涉及分叉架构适配）

- [ ] **工程知识页（Project Knowledge）与“单工程 vs 跨工程记忆”分离（`#1068` / `#1150`：`4776ad44`、`c57a28bd`、`837ea762`、`d303bcb5`、`b5d79df5`）**
  - **设计原则（单工程与跨工程严格分离）**：
    1. **单工程记忆（Project Knowledge，随 `.lg` 保存）**：
       - 存储于 `.lg` 数据库内，每工程一篇 Markdown（`project-knowledge.md`），独立于对话生命周期（上下文压缩/重置后仍生效），不拼进批量翻译与系统提示词（保护 prompt cache）。
       - 工作区提供只读投影 `project-knowledge.md` 与 `project_meta.json` 指纹 `knowledge.fp`，Agent 通过 `ws.contract.changes.knowledge` 经 `workspace_apply` 整篇更新（仅知识变更免审批）。
       - 收录范围：本工程人设、文风/翻译约定、专名与口径决定、格式与避坑结论、本地来源路径（末节按行去重追加）。
    2. **跨工程记忆（全局，存于用户目录 / 应用配置，换工程共享）**：
       - **全局方法/避坑经验（`lg-*` 自治用户技能）**：沿用 `#1150` 机制，存放于 `ws.userSkillDirectory`，仅对 `lg-*` 前缀允许 Agent 静默增删改合，不碰用户手动维护的技能；系统提示词明确禁止写入当前工程路径、作品设定与任务进度。
       - **全局人设与协作偏好（`personality.md` / `agent_personality`）**：保留现有 `src/backend/agent/agent-personality-service.ts` 载体，用于跨工程通用的译者偏好、输出风格与交互约定（后续如需要再拆“全局记忆”与“人设”，保持用户目录作用域，严禁混入 `.lg`）。
    3. **界面归属**：将 `src/frontend/pages/skills-page/` 扩展为知识页时，侧栏/分组清晰标明「当前工程（单工程知识）」与「全局（角色设定 / 用户技能 / 内置技能）」，避免用户混淆作用域。
  - **主要涉及模块**：
    - 后端：`project-knowledge.ts`、`project-knowledge-service.ts`、`project-database-access.ts`、`project-schema-migration.ts`、`project-write-store.ts`、`agent-workspace-write.ts`、`workspace/{service,schema,changes,paths}.ts`、`api-routes.ts`。
    - 运行时提示词：`builtin/system.md`、`builtin/skills/skill-creator/`、`docs/AGENT_RUNTIME.md`、`docs/BACKEND.md`。
    - 前端：`src/frontend/pages/skills-page/` -> `knowledge-page/`（含 `project-knowledge.tsx`、`personality-editor.tsx`、`use-autosave-document.ts`）。

- [ ] **插队中断当前轮次并接续队列（`#1112` / `98211cca`）**
  - **目标**：Agent 运行中发送插队消息时，先占用所选草稿、取消当前轮次并等待旧工具与回执结算，再用所选草稿开启新轮次，同时保留其余队列顺序；活动队列在轮次失败后自动接续队首（再次失败或主动停止则暂停）。
  - **探索结论与前置决策**：
    - 上游 `98211cca` 基于 `0a878a61`（升级 `@earendil-works/{chord,pi-ai,pi-durable}` 至 `1.5.2`，后续升 `1.6.1`）后的会话受理模型重构了 `AgentService`（引入 `AgentRun` 持有运行租约、每轮独立 `AbortController`、移除 `steer` 与 `onYield` 复杂分支）。
    - **实施前二选一**：
      - 方案 A（推荐）：先评估将 Pi SDK 升级至 `1.5.2`/`1.6.1`（顺手可解决 `ae084555` 工具实测计时与会话受理恢复），再完整移植 `#1112`。
      - 方案 B：维持 Pi `1.3.0`，按 `AgentRun` + `QueuedInterrupt` + `AgentInputQueue.begin_next` 思路在当前 `src/backend/agent/{agent-service,agent-chat,agent-input-queue,agent-chat-view}.ts` 上等价实现。

- [ ] **移除“重复原文预过滤”，让同文条目独立翻译（`#1155` / `7cf11558`）**
  - **目标**：移除 `skip_duplicate_source_text_enable` 开关与 `DUPLICATED` 预过滤状态，允许“はい”“大丈夫”等短句按各自上下文独立翻译；新增数据库迁移将旧工程中的 `DUPLICATED` 条目恢复为 `NONE`。
  - **本分叉特殊影响（重要）**：
    1. **可顺带清理分叉专用复杂度**：本分叉在 `perf/memory-query-sqlite-store`（含 `49f8d96e`）为规避全量内存扫描特意维护了 `item_duplicate_scope` 表与延迟回填（`src/backend/database/item-duplicate-scope.ts`、`project-database-access.ts`、`database-operations.ts`、`project-lifecycle-service.ts`）；移除重复预过滤后该辅助表与延迟迁移可整体移除，进一步减轻数据库写入和开工程开销。
    2. **远端小说同步联动**：`src/backend/remote/novelia-source.ts:53` 引用了 `"DUPLICATED"`，必须同步清理并回归远端同步测试。
    3. **派生查询库联动**：同步检查 `src/backend/database/proofreading-query-adapter*.ts`、`src/backend/cache/item-column-store*.ts` 与校对页状态筛选（`proofreading-table.tsx`、`proofreading-label-keys.ts`）。

- [ ] **空闲工程/最近工程直接改名（`#1136` / `#1142`）+ 未命名工程按需转正与回收（`#1148` / `#1153`）**
  - **探索结论（强适配项，因已排除 `#1127`/`#1128` 多工程工作区）**：
    - 上游实现依赖单窗口多工程的 `ProjectRegistry` / `ProjectStoreRegistry` / `project-sidebar.tsx`；本分叉是**单窗口单工程 + 多窗口多进程实例架构**（`ProjectSwitcher` + `ProjectFileLock` + `InstanceRegistryService`），**不能直接照搬上游实现**，需按单窗口多进程模型重写：
  - **分步拆解**：
    1. **最近工程直接改名（参考 `#1136` / `609b0c82`）**：
       - 复用上游 `src/shared/utils/file-name.ts` 统一文件名校验与 `ProjectDatabase.rename_project_file`（含 WAL/SHM 收尾、`same_file` 大小写改名处理与空目标占位）。
       - 后端改名入口需增加跨窗口占用检查（通过 `InstanceRegistryService` / `ProjectFileLock` 拒绝修改被其他窗口打开的 `.lg`）。
       - 前端入口接入 `src/frontend/app/shell/project-switcher.tsx` 或主页最近工程列表。
    2. **当前已打开的空闲工程改名（参考 `#1142` / `058292fb`）**：
       - 单窗口下通过 `RuntimeOperationGate` 确认空闲 -> `check_rename_project_target` 预检 -> 刷盘并关闭当前连接、清理 `ProofreadingCache` 派生会话目录与释放 `ProjectFileLock` -> 执行文件改名并更新最近工程记录 -> 以新路径重新加锁打开，并更新 `InstanceRegistryService` 中的当前窗口路径（确保远端同步 `RemoteSnapshotStore` / Agent 工作区映射平滑切换）。
    3. **未命名工程按需转正与回收（参考 `#1148` / `#1153`：`ca27035d`、`18451c39`）**：
       - **多进程安全硬约束**：上游假设单后端实例所以“启动时整体清空 `userdata/temp`”，但本分叉允许多个窗口同时运行各自后端，**严禁在启动时清空共享 `userdata/temp` 根目录**！必须为每个后端实例分配独立临时子目录（如 `userdata/temp/instance-<pid>-<nonce>/`），退出时删除本实例未转正工程及目录，启动时仅扫描并回收已确认退出的孤儿实例目录。
       - 触发转正时机与上游保持一致：首条 Agent 消息、工作台首次导入或手动改名时，弹出正式路径选择，原子移动/跨盘复制 `.lg` 后以正式路径重开并保留草稿与已上传附件。
       - 回收时机：打开其他正式工程且当前未命名工程空闲、各分区修订未变化、前端草稿为空时，静默回收临时工程与工作区。

---

## 三、原“需要探索”项的已结案项（核实后无需或仅需微调）

- [x] **`#1147`（`6d7a8ac5`）统一批量任务速度口径 — 无需移植**
  - **核实依据**：本地 `src/frontend/features/batch-translation/batch-translation-display.ts:149,173` 在详情面板和摘要条均已统一使用累计平均速度 `metrics.average_generation_speed`。上游出现抖动与口径分裂系 `#1127`（已排除）重构引入，本分叉不受影响。
- [ ] **`#1101`（`80de2985`）收敛批量请求准入边界 — 核心不适用，仅可选吸收提示词澄清**
  - **核实依据**：本分叉 `src/backend/agent/tools/` 不存在 `batch_llm_request` 工具（上游 `#1085` 引入），且 `#1101` 并非后端并发限流 bug，而是收敛 `batch_llm_request` 提示词准入。
  - **可选微调**：按需从 `80de2985` 吸收 `builtin/system.md` 与 `builtin/skills/translation/references/item-translate.md` 中“脚本负责确定性处理、当前对话负责语义判断与逐单元闭环提交”的几行规则澄清。

---

## 四、后续可选 / 考虑项（P2）

- [ ] **校对菜单直接显示工程翻译进度（`#1140` / `24076645`）**
  - 上游改动在 `project-workspace.tsx`（多工程壳）与 `translation-progress-badge.tsx`；本分叉可低成本接入 `src/frontend/app/shell/app-sidebar.tsx` 的校对导航项。
- [ ] **侧栏按页/按窗口宽度自动折叠并保留手动偏好（`e3a793d1`、`18127a93`）**
  - 独立前端 hook（`use-app-sidebar.ts`，~120 行），与多工程工作区无耦合，易移植。
- [ ] **修复新建工程对翻译语言选择的记忆（`effe0cba`）**
  - 抽离共享 `project-language-preference.ts`（5 个业务文件），体量小，适合与新建工程流程一起整理。
- [ ] **翻译重置与提示词预设改进（`#1117` / `31a09566`）**
  - 涉及 `workbench-command-bar`、提示词预设管理及 `project-knowledge-service`，建议在“工程知识页”落地后再评估是否同步。
- [ ] **统一提问审批与决策卡片快捷键（`#1102` / `b2ee6fd7`、`4ba9585a`）**
  - `4ba9585a` 中的 `CountdownRing` 与 `agent-decision.tsx` 快捷键可脱离 `#1127` 单独提取（跳过其中针对 `project-sidebar.tsx` 的多工程倒计时部分）。
- [ ] **RP / 写作提示词优化（`f52a990a`、`2eb41bfa`、`b2bbd398`）**
  - 纯 `builtin/` 提示词与技能文本（`roleplay`、`writing-guide`、`personality`、`system`），按实际翻译/写作体感挑选吸收。
- [ ] **前后端模块按需加载（`fb43d671`）与 Electron 46 / Node 26 升级（`2df6d820`、`83d928fb`）**
  - 改动面大（85 + 143 文件）且触及打包脚本、SQLite 驱动、沙箱预加载与发行产物结构；建议待 `Q6-N1` 内存优化主线收口并合并后，再作为独立专项升级评估。

---

## 五、明确排除项（不做）

- **单窗口多工程工作区（`#1127` / `#1128`：`d10bb3f5`、`91fa67ce`、`e37ae57e` 等）**：维持当前单窗口单工程 + 多窗口实例架构。
- **PDF 迁移到 Agent 工作流（`#1123` / `a6931ed0`）**：当前场景不需要。
- **XLSX / Translator++ 迁移到 Agent 工作流（`#1145` / `5e03152b`、`096937e7`）**：当前场景不需要。
