# 修改计划：远程页排版与「按钮不显示」

> 本文是**修改计划与实施记录**。日期：2026-11-09（当日收到截图后已修订）；2026-11-15 记录：第 3 步线 B 的 `.remote-page__card{flex-shrink:0}` 已实施。
> 本文基于当前源码事实 + 用户截图；「已确认」= 读源码或截图证实，「推测」= 有代码依据但未经真机复现。

## 0. 截图定性（2026-11-09 修订：线 B 升为主）

用户提供了 200% 缩放、高分屏适配已开、当前部署版本的远程页截图（窗口约 1553×902，内容只显示到三张卡的中上部）。截图可见：

- **「站点连接」卡**：标题、描述、origin 输入框、桥接徽章+「关闭桥接」、`http://127.0.0.1:7332`、「登录站点」+「已登录」徽章、token 粘贴输入框。**「导入凭据」按钮不在画面内**——它在 token 输入框之后的 `.remote-page__actions`（`page.tsx` L625-633），应被截断在窗口下缘之外，而非被 CSS 隐藏。
- **「小说源」卡**：只见到已绑定详情 `dl`（作品/地址/工程文件/章节数）。**「预览同步」按钮在截图内不可见**——按门禁（`binding!==null`）它应渲染（`page.tsx` L761-776），结合整页只截到卡片中上部，它应落在卡片更下方、首屏之外。
- **「GPT 工作区上传」卡**：标题/描述/「上传工程译文」可见。**「停止上传」按门禁（非上传中）本就不渲染，正常**。
- 整页是长页面（`.page-shell` 滚动容器，`app-shell.css` L33-41），三张卡片纵向堆叠，200% 缩放放大了「内容超出首屏」的效应。

**定性结论**：
1. **已确认（代码 + 截图状态一致）**：「应用同步」「保留旧译/重译」「停止上传」「取消登录」按状态门禁本就不该出现（§1.2），**这部分不是 bug**。
2. **已确认（截图）**：「预览同步」「导入凭据」等按钮**存在但落在首屏/卡片可视区之外**——这是「需滚动」+ 高缩放叠加的排版问题，**线 B 升为主**。
3. **推测（真机确认后定）**：200% 缩放 + `flex-wrap` 可能让部分按钮行折行到卡片更深处，加重「找不到按钮」的观感；`导入凭据` 与 `预览同步` 的确切位置需在 200% 缩放真机核对。

## 0. 先要澄清的关键判断

「远程界面」在仓库里只有一个中文叫「远程」的前端页面：`RemotePage`（`src/frontend/pages/remote-page/page.tsx`，导航 `id:"remote"`，`remote_page.title="远程"`）。另有 2 个标识相关但中文不叫「远程」的界面：工程主页「小说地址新建」（`project-page.tsx` L810-861）、内嵌登录窗口（`remote-login-window-host.ts`，加载外部站点、固定 480×680、无本项目按钮）。**本计划默认指 RemotePage；若实际指后两者，计划需重定（见 §6 待澄清）。**

**最重要的结论（决定整个计划的方向）**：远程页 CSS 里**没有**主动隐藏或裁掉按钮的代码——`remote-page.css` 全文无 `@media` 断点、无 `display:none`/`hidden`/`sr-only`、无固定/最大高度、无 `sticky`/`absolute`/`z-index`；按钮容器 `.remote-page__actions` / `__row` / `__url-row` 均为 `flex-wrap:wrap`；`AppButton` 自带 `shrink-0`；五语言文案有编译期 `satisfies` 约束、缺键回退键名，不会渲染空按钮。

因此「有的按钮不显示」**主要是设计使然的状态门禁**（渐进式流程：未绑定→无同步按钮，未预览→无应用按钮，未点章节→无对齐按钮），**不是 CSS 布局 bug**。计划必须分两条线：
- **线 A（主）**：把「按状态隐藏」改成「可见但可解释」——减少「按钮凭空消失」的困惑，这是用户诉求的最可能落点。
- **线 B（次）**：修复低分辨率 / 大缩放 / 长页面下的**真实排版风险**（按钮落在首屏外、卡片 `overflow:hidden` 潜在裁切、URL 行换行）。

若用户实际要的是「把当前隐藏按钮改成常显」，则线 A 是主体；若用户看到的是「按钮被挤走/跑位」，则线 B 是主体。**先澄清再做线 A 的大改**（见 §6）。

## 1. 现状与证据

### 1.1 界面结构（已确认）
- 页面：`src/frontend/pages/remote-page/page.tsx`（`RemotePage()` L156，根容器 L504 `<div className="remote-page page-shell">`，**未用 `page-shell--full`**）。样式：`src/frontend/pages/remote-page/remote-page.css`。
- 三张 `variant="panel"` 卡片（L510 凭据 / L687 同步 / L942 工作区上传），每张 `CardContent` 内是 `.remote-page__stack`（flex 列 gap 14px）。按钮全部在内容流中的 `.remote-page__actions` 行里，**无 footer、无 sticky、无 dialog**（全项目 `AppPageDialog` 引用里无远程页）。
- 外壳：`app-shell.css` L1-7 `.app-shell{height:100vh;overflow:hidden}`；L33-41 `.page-shell{height:100%;overflow-y:auto}` 是唯一纵向滚动容器；`index.css` L435 `.card-surface{overflow:hidden}`；`body{overflow:hidden}`（index.css L218）。`.remote-page`（remote-page.css L1-9）无高度、无 overflow、`padding-bottom:32px`。
- 导航门禁：`app-shell-state.ts` L26-35 / L102-113 项目未加载时 `remote` 导航项禁用；`runtime_owner === "remote_workspace"` 只影响「新建工程改开新窗口」（L94-99），**不直接控制远程页按钮显隐**。

### 1.2 按钮「不显示」的代码原因（已确认，按证据强度）

|原因|位置|影响|
|---|---|---|
|**条件渲染 / 互斥分支**|`page.tsx` L693 `source===null`、L695 `source.binding===null ? 绑定表单 : 已绑定详情`、L780 `preview===null ? null : …`、L863 `align===null ? null : …`、L988 `workspace===null ? null : …`、L601 `login_running`、L968 `workspace_running`、L659 `auth.origins.length===0`|未绑定 → 「预览同步/应用同步/上传工程译文」不渲染或禁用；未预览 → 「应用同步」(L845-860)、同步方式 (L833-842)、行级按钮 (L910/919) 全不渲染；未点章节 → 「保留旧译/重译」不渲染；「取消登录/停止上传」仅运行中显示。**这是渐进式流程设计（L152-155 注释），不是缺陷。**|
|**`disabled` 半透明**|`shadcn/button.tsx` L7 `disabled:opacity-50` + `page.tsx` L546(`auth===null`)、L628(token 空)、L715(url 空)、L847-849(自动模式 + `requires_alignment`「自动模式已禁用」)、L951-956(未绑定源/上传中)|按钮存在但灰掉、不可点，视觉上像「没有」。|
|**响应式 / 断点隐藏**|`remote-page.css` 全文无 `@media`；全项目 `@media` 都在 `project-page.css`(1180/760px)、`path-selection-card.css`、`agent-page.css`|**已排除**「CSS 按窗口隐藏远程页按钮」。|
|**文案键缺失**|`en-US/de-DE/ja-JP/ko-KR` 均 `satisfies LocaleMessageSchema<typeof zh_cn_remote_page>`；`t()` 缺键回退键名（`shared/i18n/index.ts` L66）|**已排除**「空按钮」。|

### 1.3 真实排版风险（推测，需视觉确认）
- `app-shell.css` L6 固定 `100vh` + 远程页三张长卡片、按钮无 sticky footer、`.page-shell` 承担滚动：预览展开 / 章节列表很长时，「应用同步」「上传工程译文」会落在**首屏之外**，低分辨率、RDP、大字体（`app.ts` L168-169 `navigation_action.font_size`）下更易被误认为「不显示」。
- `index.css` L435 `.card-surface{overflow:hidden}` 作用于三张 panel 卡片；卡片按内容自然增高（无 `flex:1`/固定高度，正常不裁），但若以后给卡片加高度约束就会裁底部按钮——**当前无证据表明已发生**。
- `remote-page.css` L64-74 `.remote-page__url-row > input{flex:1 1 320px}`，在窄于约 400px 的卡片里 `flex-wrap:wrap` 会把「绑定」按钮挤到第二行（换行而非隐藏）。
- 对比：工程主页 `.project-home__novel-url-row`（`project-page.css` L122-126）**无 `flex-wrap`** 且按钮 `shrink-0`，是更像「按钮被挤出可视区」的位置——但该界面中文不叫「远程」。

### 1.4 现有测试覆盖缺口（已确认）
- `src/frontend/pages/remote-page/page.test.tsx`（jsdom + `createRoot`）：断言的是**按钮 DOM 存在与点击行为**（「预览同步」L307、「保留旧译」L331、「应用同步」L334、「绑定」L374/409/444、「导入凭据」L501、「上传工程译文」L512、「停止上传」L518、「登录站点」L555/596、「取消登录」L637 等），**没有任何布局 / 可见性 / 视口尺寸 / 截图断言**（jsdom 不计算布局）。
- 无远程页视觉回归、无快照、无真机走查；`DESIGN.md`/`PRODUCT.md` 无远程页视觉基线。`tools/run-gui.mjs` 在仓库不存在（只在 `PLAN.md` 里作为 P1 校对页走查被引用）。
- `git log` 里 `remote-page.css` 只有 4 次功能新增，无布局/按钮裁切修复；无相关 issue/TODO。

## 2. 改动目标与边界

**目标**：让远程页在常见窗口尺寸 / 缩放 / 流程状态下，按钮**可见、可理解、可触达**；区分「按流程暂不可用」与「真的被裁掉/隐藏」。

**不扩大范围**：
- 不改远程同步 / 工作区上传 / 登录的**业务逻辑与状态机**（不改门禁条件本身，只改「如何向用户表达」与「布局」）。
- 不引入新的 UI 库、不做整页重设计、不改其他页面。
- 不改五语言文案键集合的机器契约（`satisfies` 约束保持不变）；如要新增提示文案，五语言同步且键集合一致。
- 无障碍属性、`alt`、`sr-only`、实时播报区复用已有可见文案，不独占新 i18n 键（遵循 AGENTS.md）。
- 不触碰 P1 内存改动、未提交的工作区差异、正在运行的应用与安装包。

## 3. 分步修改计划

### 第 1 步 — 复现与定性（必须先做，未获视觉证据前不写线 A 大改）
1. 用当前仓库 `npm run dev` 或已打包产物启动**独立**验证实例（不替换 `C:\software\keywordgacha\LinguaGacha`、不停止现有实例），打开工程 → 进入「远程」页。
2. 记录并冻结观察条件：窗口尺寸、是否最大化、系统缩放 / DPI、是否 RDP、应用语言、`navigation_action.font_size`、当前流程状态（未登录/已登录/未绑定/已绑定/已预览/已展开章节）、`runtime_owner`。
3. 逐状态列出「用户说看不到的按钮」名字，对照 §1.2 判定属于哪一类：**(a)** 渐进式流程未到该步（条件渲染）、**(b)** `disabled` 灰掉、**(c)** 需滚动 / 跑位 / 被裁（排版）、**(d)** 误以为应该有但本页设计就没有。
4. 保存各状态截图作为视觉基线（仓库目前没有）。**若 (a)/(b) 为主 → 线 A；若 (c) 为主 → 线 B；若 (d) 为主 → 只需说明/文案，不改布局。**
5. 产出：`remote-page-visual-baseline.md`（临时目录），含状态-按钮矩阵与截图路径。本步不写产品代码。

### 第 2 步 — 线 A：把「按状态隐藏」改为「可见但可解释」（仅当第 1 步确认是 (a)/(b)）
原则：**不改变门禁逻辑，只改变表达方式**——避免用户以为按钮「丢了」。
1. 对 `page.tsx` 六个状态门禁（L601 `login_running`、L695 `source.binding`、L780 `preview`、L863 `align`、L968 `workspace_running`、L988 `workspace`）逐一决定：
   - 「运行中才出现」的（`取消登录` L601、`停止上传` L968）：保持条件渲染，但**补一个稳定的占位/状态文案**，让空位不突兀；
   - 「前置步骤后出现」的大块（`预览结果/应用同步/章节对齐`）：把「整块不渲染」改为「渲染一个说明当前缺什么 + 指向前置动作」的轻量提示（`remote-page__hint` 已有样式可复用），或让相关按钮**常显但 `disabled` 且带原因**（复用已有 `disabled` + `title`/可见 hint，不新增隐藏态）。
2. `disabled` 按钮（L546/628/715/847-849/951-956）：为每个补**可见的禁用原因**（复用 `remote_page.*` 已有文案键；确需新增则五语言同步 + `satisfies` 保持一致），避免「灰了但不知为何」。重点核对 L847-849「自动模式已禁用」与 L951-956「未绑定小说源」两处。
3. 互斥分支（L695 `绑定表单 : 已绑定详情`）：确认「绑定」按钮绑定后消失是否有「已绑定」的等价可见反馈（L731-760 的 `dl` 已是），仅在用户仍困惑时补一行说明，不强行常显「绑定」。
4. **约束**：不得把「未预览就出现可点的应用同步」这类**破坏状态机**的改法当修复；不得新增按工程规模/分辨率分流的第二套 UI；条件渲染改常显时，`disabled` 必须同步到位，避免出现「能看不能点且无解释」的新问题。

### 第 3 步 — 线 B：排版与可见性（主，依据截图确认「按钮在首屏外」）
1. **URL 行**：`remote-page.css` L64-74 `.remote-page__url-row` 已有 `flex-wrap:wrap`、`input{flex:1 1 320px;min-width:0}`；核对在窄卡片里按钮是否换行到不可预期位置，必要时给按钮 `shrink-0` 并让输入框 `min-width` 合理回退，保持换行而非隐藏。
2. **长卡片底部按钮（截图确认的主问题）**：三张卡片（凭据/同步/上传）按钮都在内容流中，`index.css` L435 `.card-surface{overflow:hidden}`；200% 缩放下「预览同步」（同步卡）、「导入凭据」（凭据卡）落在首屏之外，用户不知道要滚动或以为按钮没了。**候选修复（按影响从小到大，真机对比后选定）**：
   a. **卡片内关键操作行上移**：把「预览同步」从绑定详情 `dl` 之后移到同步卡 `CardHeader` 旁或 `CardContent` 首行（参照其他页 toolbar 的做法），保证绑定后该按钮始终在卡片可视区顶部；
   b. **缩短凭据卡的垂直链路**：origin 输入框 → 桥接徽章行 → 桥接地址 → 登录行 → token 输入 → 导入按钮，六行纵向堆叠，200% 下必然超一屏；可将「登录站点 + 已登录徽章 + 导入凭据」合并为一行 `.remote-page__actions`（已有样式），减少两行高度；
   c. **视觉可达性提示**：`.page-shell` 滚动容器内，若卡片内容超出视口，在卡片底部加一个轻量「↓ 还有操作」提示（复用 `remote-page__hint`），不引入 sticky footer（与其他页不一致，除非真机对比后确有必要）。
3. **首屏外按钮**：远程页根是 `.page-shell`（`app-shell.css` L33-41，`overflow-y:auto`）。若关键按钮在长页面底部：优先用**滚动可达 + 分区标题/进度提示**解决，不默认引入 `sticky` footer；如确需 sticky，先在临时验证实例对比视觉，作为独立小改动并说明影响。
4. **响应式**：`remote-page.css` 目前无 `@media`。若真机确认 RDP/低分辨率是触发条件，参照 `project-page.css` L340-354(1180px)/L356-364(760px) 的既有断点风格，**新增最小必要断点**（如窄屏把 `.remote-page__row-actions` 换行、`.remote-page__facts` 的 `minmax(180px,1fr)` 在更窄时降列），不改桌面布局。避免 `hidden`/`display:none` 隐藏按钮（与诉求相反）。
5. **不引入** `z-index` 改动、不改全局 `app-shell.css`/`index.css`（除非真机证明是全局遮罩 `index.css` L661-674 盖住整页——那是另一类问题，另案处理）。
6. **200% 缩放专项核对清单**（真机逐项）：凭据卡六行是否全部可达；「预览同步」在同步卡内的位置；小说源 `dl` 四列 `minmax(180px,1fr)` 在约 1553px 视口下是否挤压换行；「上传工程译文」卡是否完整。

### 第 4 步 — 测试与验证（按仓库 WORKFLOW 选择）
1. **行为测试**（`npm test -- --project renderer <远程页测试文件>`）：在 `page.test.tsx` 现有 DOM 断言基础上，为线 A 的每个状态门禁补**行为断言**：「未绑定时「应用同步」以禁用态存在且带原因」「未预览时提示可见」「绑定后绑定入口有等价反馈」「运行中「停止上传」存在」等。断言依据为公开 DOM 与用户可见语义，不断言内部 state 变量名（`project-test` 技能：优先断言公开结果）。
2. **不写**「按钮数量/顺序/固定文案」的脆弱断言；测试资源自有，不读取/断言内置技能正文。
3. **真机 / 等价视觉验证**：jsdom 不计算布局，线 B 必须在真实 renderer（`npm run dev` 或隔离实例）按第 1 步冻结的尺寸/缩放/DPI 条件逐状态截图核对（参照 WORKFLOW「文案与视觉：核对当前设计输入和既有界面证据」「交互/机器行为变化追加对应测试」）。仓库目前无远程页视觉基线，本步要一并建立。
4. **静态检查**：改了 TSX → `npm run typecheck`、`npm run lint`；改了 CSS → `npm run check`（含样式边界）与 `npm run format -- --check <本任务文件路径...>`（显式路径，避免扫到其他任务改动）。改了 i18n 键 → 五语言 `satisfies` 由 typecheck 保证，另核对键集合一致。
5. **不重复**跑全仓测试或与此无关的内存 A/B；本任务不改性能路径。

### 第 5 步 — 交付与停止点
- 交付：改动文件清单 + 差异块、第 1 步视觉基线（状态-按钮矩阵 + 截图）、线 A/线 B 各自解决的问题、执行命令与结果、未验证的窗口尺寸/平台/语言、以及「哪些按钮仍按流程暂不可用」的明确说明。
- 以「已证明 / 未决 / 不在范围」三类表述，不把「需滚动可达」写成「已修复裁切」，不把「设计使然的暂隐」写成 bug 已修。
- 不提交、不推送、不替换安装、不改正在运行的应用。

## 4. 涉及文件（预计，实际以第 1 步结论收窄）
- `src/frontend/pages/remote-page/page.tsx`（条件渲染 / `disabled` 原因 / 提示，线 A）
- `src/frontend/pages/remote-page/remote-page.css`（URL 行、断点、卡片高度，线 B）
- `src/frontend/pages/remote-page/page.test.tsx`（行为断言）
- 可能：`src/shared/i18n/resources/{zh-CN,en-US,de-DE,ja-JP,ko-KR}/remote-page.ts`（仅当新增可见禁用原因文案；五语言同步 + `satisfies`）
- 参照但不改：`app-shell.css`、`index.css`（`.card-surface`）、`shadcn/button.tsx`、`project-page.css`（断点风格）

## 5. 风险与规避
- **最大风险**：把「渐进式流程的状态门禁」误判成 bug 并改成「常显可点」，破坏同步/上传状态机。规避：截图已证明门禁按钮（应用同步等）按状态本就不该出现；线 A 收窄为只补两处禁用原因，其余不动。
- **次风险**：没有 200% 缩放真机证据就改 CSS，改坏桌面（100%）布局或引入 `display:none`（反而隐藏按钮）。规避：第 1 步先在 200% 与 100% 各截一组基线再动手；比照 `project-page.css` 既有断点风格；真机逐状态核对。
- **口径风险**：已通过截图排除（确指 RemotePage）；若后续用户补充其他界面再另案。
- **证据缺口**：仓库无远程页视觉基线、无布局断言测试。规避：第 4 步一并建立，不把「测试通过」等同于「视觉正确」。
- **兼容性**：不改机器契约（API/Schema/状态机）、不改文案键集合的 `satisfies` 约束；无兼容层需求。

## 6. 待用户澄清 → 已回答（2026-11-09）

用户提供截图后，原 5 个澄清项的答案：

1. **按钮**：截图状态下缺「预览同步」「导入凭据」的可视位置；「应用同步/保留旧译/停止上传/取消登录」按门禁本就不该出现。
2. **状态**：已登录（「已登录」徽章）、已绑定（小说源卡有详情）、未预览、未展开章节、未上传。
3. **窗口条件**：缩放 200%、高分屏适配已开、窗口约 1553×902、当前部署版本。
4. **形态**：按钮「压根没出现」——实际是存在但落在首屏/卡片可视区之外，需滚动。
5. **界面**：确指 RemotePage「远程」页（截图标题「远程」）。

**据此收窄后的执行顺序**：第 1 步（真机复现 + 视觉基线）→ 第 3 步线 B（排版修复，主体）→ 第 4 步验证；第 2 步线 A 收窄为「仅补禁用原因」中最影响理解的两处（L847-849 自动模式禁用、L951-956 未绑定禁用），其余保持现状不动。

## 7. 实施记录（2026-11-09）

### 7.1 根因纠正（比 §0 更精确，且已被定量验证）

实施前查明真正根因是 **Flexbox automatic minimum size 与 `overflow:hidden` 叠加导致的裁切**，不是 §0 §1.3 推测的「按钮落在首屏外、滚动可达」：

- `.remote-page` 根同时带 `page-shell`（`page.tsx` L504），而 `.page-shell{display:flex;flex-direction:column;height:100%;overflow-y:auto}`（`app-shell.css` L33-41）。三张 `<Card>` 是它的 flex 子项。
- `.card-surface{overflow:hidden}`（`index.css` L431-435）。按 CSS Flexbox 规范，`overflow≠visible` 的 flex 子项 `min-height:auto` 解析为 **0**，默认 `flex-shrink:1`。
- 200% DPI / 大缩放 / 大字体让逻辑视口（`desktop-window-host.ts` L21-22 基线 1280×800）变矮时，三张卡被压缩、卡内底部按钮被 `overflow:hidden` **裁掉**；压缩后卡片总高又恰好等于容器高 → `overflow-y:auto` **不出现滚动条**，被裁按钮**根本滚不到**。
- 这精确解释了截图（只显示卡片中上部、按钮消失、CSS 里无任何 `display:none`/`@media` 隐藏），也说明为何线 A（状态门禁）不是主因、线 B（「预览同步上移」等）不是对症解法。
- `panel` variant（`index.css` L391-404）只设置颜色 / padding 变量，无 `flex:1` 或高度约束，因此 `flex-shrink:0` 是充分修复。

### 7.2 已落地改动（3 个产品文件，均为干净 `HEAD`、与部署版同源）

- `src/frontend/pages/remote-page/page.tsx`：三处 `<Card variant="panel">` 加 `className="remote-page__card"`（L510 / L687 / L942）。
- `src/frontend/pages/remote-page/remote-page.css`：新增 `.remote-page__card{flex-shrink:0}`，并附跨层约束注释（说明 `.page-shell` + `.card-surface` 的裁切链）。视口足够高时卡片本就不收缩，100% DPI 视觉零变化。
- `src/frontend/pages/remote-page/page.test.tsx`：未改（jsdom 不计算布局；既有 15 个 DOM 行为测试全部通过，无需为纯布局改动新增断言）。
- 线 A 未实施、状态机 / 文案键 / i18n / 契约均未改：修复只影响布局，不把「按流程暂隐」的按钮改成常显可点（避免 §5 最大风险）。

### 7.3 验证结果

|验证|命令 / 手段|结果|
|---|---|---|
|格式|`npm run format -- --check <2 文件>`|通过|
|类型|`npm run typecheck`|通过|
|lint|`npm run lint`|通过|
|分层 / 样式边界|`npm run check`（前端边界含 px-first、字号、token 规则）|通过|
|行为测试|`npm test -- --project renderer …/remote-page/page.test.tsx`|15/15 通过|
|**布局定量验证**|独立隐藏 `electron.exe`（真实 Chromium）、离线 `data:` HTML 精确复刻结构、640×400 矮视口测 `getBoundingClientRect`|`passed:true`|

布局定量验证数据（`layout-probe.json`，先例见 `desktop-window-host.test.ts` L505-513）：

- 修复前：三张卡被压到各 ~99px，**3/3 底部按钮被 `overflow:hidden` 裁掉**，`scrollTopMax=0`（滚不动）。
- 修复后：三张卡各保持自然高度 331px，**0/3 按钮被裁**，`scrollTopMax=695`（可滚动可达）。

证据目录：`C:\Users\bennyli\AppData\Local\Temp\opencode\lg-remote-layout-verify-20261109-01\`（`main.cjs`、`probe.html`、`layout-probe.json`）。

### 7.4 边界与未验证

- **未做**：未登录真实站点、未绑定小说源、未在「现在部署的版本」上做 200% DPI 真机截图核对、未重新打包 / 部署 / 替换安装、未停止 10 个运行实例。改的是工作区源码，要让用户部署版生效需后续单独授权「打包发布」。
- 布局验证用的是**最小复现 HTML**（复刻 `.page-shell` / `.card-surface` / flex 列 / 卡片结构），不是真实 `RemotePage` 组件；验证的是 CSS 机制与修复方向，不是产品页逐像素外观。
- §0 关于「预览同步 / 导入凭据需滚动」的描述已由 §7.1 纠正为「被 `overflow:hidden` 裁掉且滚不动」；§6 第 4 项「需滚动」据此更正。线 B 原候选（按钮上移、合并操作行、加提示、`@media`）在查明根因后判定为非必需，未实施，避免无证据的额外改动。

### 7.5 后续（需另行授权，本次不做）

1. 由用户在 200% 缩放 / 高分屏的部署版确认按钮全部可见、可滚动可达；
2. 如需生效：重新打包并替换安装（会动正在运行的应用，须单独确认）。

