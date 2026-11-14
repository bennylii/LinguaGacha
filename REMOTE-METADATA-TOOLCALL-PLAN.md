# 远程元数据工具调用计划：章节标题、目录顺序与卷信息

> 状态：Phase 1–3 已实施，并通过自动化验证；Phase 1–3 均经本地 auto-novel 真实接口读写回滚验证。未在真实生产站点写入。
> 日期：2026-11-11（2026-11-12 更新状态）。
> 基线：当前工作区 `HEAD` 为 `6210aee0ff07f35a35e43ccd27ad82bbf94c4d0c`（`feat/agent-proofreading-auto-resume`）。工作区已有与本任务无关的未提交改动，实施时只改本任务文件。
> 上游依据：`auto-novel/auto-novel` `main` 提交 `d02c872009c95493d2efacdcbcf89dec632dfd69` 的 `RouteWebNovel.kt`、`RouteWenkuNovel.kt`、`WebNovel.kt`、`WenkuNovel.kt`、`WebNovelMetadataRepository.kt`、`WenkuNovelMetadataRepository.kt` 与前端 `WebNovelApi.ts`、`WenkuNovelApi.ts`。
> 授权边界：本文只做探索与计划；实施、真实站点写入、测试运行和文档修改需用户批准后按阶段进行。

## 0. 结论摘要

建议新增 **1 个读取工具 + 3 个写入工具**，分三阶段交付：

|阶段|工具|作用|站点权限|主要副作用|
|---|---|---|---|---|
|Phase 1|`novel_metadata_read`|读取完整网页目录（含分隔项、`titleZh`、绝对位置）或文库卷元数据，返回 `revision`|读取网页公开元数据只需可选登录；文库 R18 可能要求 NSFW 权限|网页 GET 可能触发站点按自身过期策略同步上游；登录时增加站点访问计数|
|Phase 1|`novel_chapter_titles_update`|批量更新网页章节中文标题 `titleZh`|登录即可，不要求 Member|只改中文标题，不暂停站点自动更新|
|Phase 2|`novel_toc_order_update`|移动网页目录中的一个条目（含分隔项）到新位置|Member 且账号满 30 天|全量元数据 PUT，站点会设置 `pauseUpdate=true`，暂停该作品后续自动更新|
|Phase 3|`novel_volumes_update`|更新文库卷标题、中文标题与卷顺序|Member 且账号满 30 天|全量元数据 PUT，站点按新顺序推导 `publisher`/`imprint`；不改已上传卷文件和章节顺序|

三个写入工具都要求调用方传入 `expected_revision`。服务端在写入前重读元数据并比对；不一致返回 `remote.metadata_changed`。站点没有 ETag 或版本接口，`revision` 是客户端指纹，只能缩小并发覆盖窗口，不能宣称绝对防止并发覆盖。

**最重要的两个限制**：

1. 网页目录顺序只能走 `PUT /api/novel/{providerId}/{novelId}` 全量元数据。该接口会设置 `pauseUpdate=true`，站点随后不再自动从上游同步该作品。调用前必须向用户说明并确认。
2. 网页章节中文标题只能走 `POST /api/novel/{providerId}/{novelId}/translate-v2/gpt/metadata`，请求体按 `titleJp` 建映射。目录中存在重复 `titleJp` 时无法区分，更新会影响所有同标题条目；本计划选择拒绝这类目标，不猜测。

## 1. 目标与边界

### 1.1 目标

- 让产品 Agent 能读取绑定作品的完整站点元数据，而不是只看经过过滤的章节列表。
- 让产品 Agent 能修改网页章节中文标题、网页目录顺序和文库卷元数据/顺序。
- 所有写入只改站点，不直接改本地工程；本地同步仍由 `novel_sync_preview` 与 `novel_sync_apply` 负责。
- 写入前可校验版本，失败时给出可恢复的稳定错误，不自动重试元数据写入。

### 1.2 不在范围

- 不实现网页小说标题、简介、作者、标签、类型、点数、字数的编辑。
- 不实现网页日文标题 `titleJp` 的编辑；改 `titleJp` 会改变章节身份并可能清空中文标题。
- 不实现网页目录条目的新增、删除或 `createAt` 编辑；v1 只移动已有条目。
- 不实现文库章节标题编辑；站点没有该接口，文库章节 ID 就是卷内文件名，LinguaGacha 以 `${volume.title} ${chapter_id}` 合成标题。
- 不实现文库卷的新增、删除、封面、出版信息编辑。新增卷是 multipart 上传；删除已有卷需要管理员。
- 不实现网页分隔项标题编辑；如后续需要，可在同一端点按 `title_jp` 扩展，但本计划不默认加入。
- 不新增 HTTP API、前端页面或按钮；只注册 Agent 工具。GUI 仍通过站点页面编辑。
- 不修改内置产品技能、`.lg` 工程事实、本地资产或同步快照。

### 1.3 交付原则

- 每个阶段独立可验收，不注册半成品工具。
- 自动化测试只使用夹具和注入的 `fetch`，不向真实站点写入。
- 真实站点写入验证需用户另行授权，并使用用户指定的测试作品。
- 保留工作区现有未提交改动，不覆盖、不回退其他任务的文件。

## 2. 现状与证据

### 2.1 现有 Agent 工具与缺口

|需求|现有能力|缺口|
|---|---|---|
|网页章节中文标题|`novel_chapters` 返回 `title`，网页来源实际是 `titleJp`；`novel_chapter_read` 只返回原文与旧译|没有读取 `titleZh` 的工具；没有写入章节中文标题的工具|
|网页目录顺序|`novel_chapters` 的 `index` 是过滤后的章节序号，`parse_web_workspace` 跳过 `chapterId: null` 的分隔项|看不到分隔项，也看不到完整目录的绝对位置，无法安全重排|
|文库卷信息|`RemoteNovelMetadata.volumes` 只有 `volume_id` 与 `title`|没有 `asin`、`titleZh`、封面、出版信息；不能按卷元数据编辑或排序|
|站点元数据写入|`NoveliaClient.request_json` 只支持 `GET`/`POST`；现有写工具只写章节译文或本地绑定|没有 `PUT`，没有元数据写入服务|

关键代码位置：

- `src/backend/remote/novelia-client.ts`
  - `read_metadata` 在 L102-123 只返回窄化的 `RemoteNovelMetadata`。
  - `parse_web_metadata` 在 L462-481 只统计章节数，不保留 `titleZh`。
  - `parse_wenku_metadata` 在 L483-513 用 `volumeJp[index]` 与 `volumes[index]` 下标配对；两套事实顺序不一致时会错配卷标题。
  - `parse_web_workspace` 在 L515-544 跳过 `chapterId === null` 的分隔项，且不返回 `titleZh`。
  - `request_json` 在 L547-554 的 `method` 只有 `"GET" | "POST"`；`request` 在 L580-641 已支持 body，但方法联合也需要扩展。
  - `assert_response_ok` 在 L644-660 把带 token 的 401/403 统一归为 `remote.auth_rejected`，无法区分“凭据失效”和“权限不足”。
- `src/backend/remote/remote-chapter-service.ts`
  - `list_chapters` 在 L160-198 基于 `read_workspace` 生成章节列表，`index` 是过滤后的位置。
  - `read_bound_chapter_task` 在 L545-568 是现有绑定、目录、章节任务的公共前置，可参考其绑定与凭据续期方式。
- `src/backend/remote/novel-source-service.ts`
  - `read_bound_source` 在 L389-403 返回当前工程绑定，是元数据服务的绑定入口。
- `src/backend/remote/credential-refresh.ts`
  - `call_with_credential_refresh` 只在 `remote.auth_rejected` 时续期并重试一次；续期失败时保留原错误。
- `src/backend/agent/agent-service.ts`
  - 工具端口类型在 L145-175，注册在 L1599-1677；写工具通过 `runtime_gate.assert_current_runtime(execution.lease, "agent")` 复用 Agent 运行租约。
- `src/backend/bootstrap/backend-services.ts`
  - `BackendRemoteServices` 在 L140-147；远程服务装配在 L267-311。
- `src/backend/bootstrap/gui-backend-bootstrap.ts`
  - Agent 端口接线在 L187-211。
- `src/shared/error/app-error.ts`
  - 远程错误定义在 L177-326。

### 2.2 现有测试入口

- `src/backend/remote/novelia-client.test.ts`：注入 `fetch`，断言请求方法、路径、请求体和错误归一；夹具不触网。
- `src/backend/remote/remote-chapter-service.test.ts`：用假 `NoveliaClient` 与假 `NovelSourceService` 验证服务边界、凭据续期、绑定变化与写入前复查。
- `src/backend/agent/tools/novel-chapters.test.ts`、`novel-chapter-read.test.ts` 等：验证工具参数、端口调用、取消行为与回执形状。
- `src/backend/agent/agent-service.test.ts`：`create_service` 位置参数 helper 在 L5654；默认工具注册断言在 L2741 附近。

## 3. 上游接口契约（已核对）

以下事实来自上述固定提交；站点以后变更时，运行时按形状校验失败返回 `remote.fetch_failed` 或 `remote.metadata_invalid`，不猜测。

### 3.1 网页元数据读取

`GET /api/novel/{providerId}/{novelId}`，可选认证。

返回的目录项：

```json
{
  "titleJp": "第一章",
  "titleZh": "第一章 中文",
  "chapterId": "c1",
  "createAt": 1710000000
}
```

- `chapterId` 为 `null` 表示目录分隔项，不是可提交章节。
- `createAt` 在 GET 中是 epoch 秒。
- 顶层还包含 `titleJp`、`titleZh`、`authors[{name,link}]`、`type`、`attentions`、`keywords`、`points`、`totalCharacters`、`introductionJp`、`introductionZh` 等字段。
- `type` 与 `totalCharacters` 在 GET DTO 中可为 `null`。
- 已登录时 GET 会增加站点访问计数；`getNovelAndSave` 还可能按站点过期策略从上游同步元数据。

### 3.2 网页章节中文标题写入

`POST /api/novel/{providerId}/{novelId}/translate-v2/gpt/metadata`

请求体：

```json
{
  "title": "可选，省略则保留原中文标题",
  "introduction": "可选，省略则保留原中文简介",
  "toc": {
    "第一章日文标题": "第一章中文标题"
  }
}
```

- `toc` 的键是 `titleJp`，不是 `chapterId`。
- 服务端遍历完整目录，用 `toc[item.titleJp]` 取新标题；重复 `titleJp` 会被同时更新，无法区分。
- 该路由在 `authenticateDb` 内，只要求登录；**不调用** `requireNovelAccess`，不要求 Member 或账号满 30 天。
- `title`/`introduction` 省略时保留原值；传空字符串不是 `null`，会把中文标题或简介设为空。因此本工具要求 `title_zh` 非空，且不发送 `title`/`introduction`。
- 没有把 `titleZh` 设回 `null` 的接口；v1 不支持清空网页章节中文标题。

### 3.3 网页目录顺序写入

`PUT /api/novel/{providerId}/{novelId}`，全量元数据。

请求体：

```json
{
  "title": "日文标题",
  "authors": [{ "name": "作者", "link": null }],
  "type": "连载中",
  "attentions": [],
  "keywords": [],
  "points": null,
  "totalCharacters": 123456,
  "introduction": "日文简介",
  "toc": [
    { "title": "第一章日文标题", "chapterId": "c1", "createAt": "2024-03-09T16:00:00Z" },
    { "title": "第二卷分隔", "chapterId": null }
  ]
}
```

- `type` 必须是 `连载中`、`已完结`、`短篇` 之一；`totalCharacters` 必须是整数。GET 中二者可为 `null`，此时不能安全重建请求体。
- `toc[].createAt` 在 PUT 中期望 ISO-8601 字符串；GET 返回 epoch 秒，需要转换。
- 数组顺序就是目录顺序。
- 服务端先按 `titleJp` 预合并中文标题，再按 `chapterId` 优先、`titleJp` 回退保留 `titleZh`；只要 `titleJp` 不变，章节中文标题通常能保留。
- 重复 `titleJp` 且涉及 `chapterId: null` 的分隔项时，不同中文标题可能塌缩；本计划在写入前拒绝这类目录。
- 需要 `requireNovelAccess`：Member 且账号满 30 天。
- `metadataRepo.update` 会设置 `pauseUpdate=true`，并可能更新 `changeAt`/`updateAt` 和收藏排序；不会修改章节正文或本地工程。
- 没有 ETag、版本号或条件请求。

### 3.4 文库元数据读取

`GET /api/wenku/{novelId}`，可选认证。

返回：

```json
{
  "title": "日文标题",
  "titleZh": "中文标题",
  "cover": "https://...",
  "authors": ["作者"],
  "artists": ["插画"],
  "keywords": [],
  "publisher": "出版社",
  "imprint": "文库",
  "latestPublishAt": 1710000000,
  "level": "一般向",
  "introduction": "简介",
  "volumes": [
    {
      "asin": "B01",
      "title": "第一卷",
      "titleZh": "第一卷 中文",
      "cover": "https://...",
      "coverHires": "https://...",
      "publisher": "出版社",
      "imprint": "文库",
      "publishAt": 1710000000
    }
  ],
  "volumeZh": ["..."],
  "volumeJp": [
    { "volumeId": "vol1.epub", "total": 12, "baidu": 0, "youdao": 0, "gpt": 12, "sakura": 0 }
  ]
}
```

- `volumes` 是卷元数据事实；`volumeJp` 是已上传卷文件事实，两者没有可靠的一一对应键。
- `publishAt` 在 GET/PUT 中都是 epoch 秒。
- `titleZh` 顶层是非空字符串类型，但值可能为空字符串。
- 文库 R18 作品的 GET 会调用 `requireNsfwAccess`；未登录或账号未满 30 天可能返回 401。

### 3.5 文库卷元数据写入

`PUT /api/wenku/{novelId}`，全量元数据。

请求体：

```json
{
  "title": "日文标题",
  "titleZh": "中文标题",
  "cover": "https://...",
  "authors": ["作者"],
  "artists": ["插画"],
  "level": "一般向",
  "introduction": "简介",
  "keywords": [],
  "volumes": [
    {
      "asin": "B01",
      "title": "第一卷",
      "titleZh": "第一卷 中文",
      "cover": "https://...",
      "coverHires": "https://...",
      "publisher": "出版社",
      "imprint": "文库",
      "publishAt": 1710000000
    }
  ]
}
```

- `titleZh` 顶层必须是非空字符串类型（值可为空字符串）；`volumes[].titleZh` 可为 `null`；`volumes[].cover` 必须是非空字符串。
- 需要 `requireNovelAccess`：Member 且账号满 30 天。
- 如果请求体缺少任何已有 `asin`，服务端会调用 `requireAdmin`；v1 必须发送全部已有 `asin`，不能借这个接口删卷。
- 数组顺序就是元数据卷顺序；站点会用新顺序中第一个非空 `publisher`/`imprint` 更新顶层字段，并用 `publishAt` 最大值更新 `latestPublishAt`。
- 不改变已上传卷文件、卷内章节顺序或 `volumeJp`/`volumeZh`。
- 没有 ETag、版本号或条件请求。

### 3.6 权限与 401 语义

- `requireNovelAccess`：非 Member 返回 401“当前账户没有权限执行此操作”；账号未满 30 天返回 401“你还太年轻了”。
- `requireAdmin`：非管理员返回 401“当前账户没有权限执行此操作”。
- JWT 认证失败也返回 401，但消息不同。
- 因此不能仅凭状态码区分“凭据失效”和“权限不足”。本计划的策略：
  - 全量 PUT（目录顺序、文库卷）先沿用现有凭据续期并重试一次；如果续期成功但重试仍收到 401/403，归一为 `remote.metadata_forbidden`。
  - `translate-v2/metadata`（章节中文标题）只要求登录；续期成功但重试仍 401/403 时保留 `remote.auth_rejected`，提示用户重新登录，不误报为 Member 权限。
  - 续期不可用或续期失败时保留 `remote.auth_rejected`，不把登录问题伪装成权限问题。

### 3.7 没有的接口

- 文库章节标题：没有单独接口；章节 ID 是卷内文件名。
- 文库卷删除：`DELETE /api/wenku/{novelId}/volume/{volumeId}` 需要管理员。
- 文库卷新增：`POST` multipart，不属于元数据编辑。
- 网页小说标题/简介/作者/标签/类型/点数/字数：没有在本计划中开放写入。
- 网页目录条目新增/删除：没有独立接口；只能通过全量 PUT 改结构，本计划不开放。

## 4. 工具设计

### 4.1 总览

|工具|类型|适用来源|站点接口|权限|写站点|写工程|
|---|---|---|---|---|---|---|
|`novel_metadata_read`|读取|网页/文库|`GET /api/novel/...` 或 `GET /api/wenku/...`|可选登录；文库 R18 需 NSFW 权限|否|否|
|`novel_chapter_titles_update`|写入|仅网页|`POST .../translate-v2/gpt/metadata`|登录|是|否|
|`novel_toc_order_update`|写入|仅网页|`PUT /api/novel/...`|Member + 30 天|是|否|
|`novel_volumes_update`|写入|仅文库|`PUT /api/wenku/...`|Member + 30 天|是|否|

所有工具 `executionMode: "sequential"`。写入工具在当前 Agent 执行租约内校验后运行，不内建强制审批；由 Agent 根据用户请求和影响决定是否先确认。

### 4.2 公共契约：`revision`

读取工具返回 `revision`，写入工具要求 `expected_revision`。

- `revision` 是当前元数据中“会被写入或会被全量 PUT 覆盖的字段”的 SHA-256 指纹，取前 16 个十六进制字符，作为不透明字符串返回。
- 网页指纹包含：`titleJp`、`titleZh`、`authors`、`type`、`attentions`、`keywords`、`points`、`totalCharacters`、`introductionJp`、`toc`（按顺序包含 `titleJp`、`titleZh`、`chapterId`、`createAt`）。
- 文库指纹包含：`title`、`titleZh`、`cover`、`authors`、`artists`、`level`、`introduction`、`keywords`、`volumes`（按顺序包含 `asin`、`title`、`titleZh`、`cover`、`coverHires`、`publisher`、`imprint`、`publishAt`）。
- 排除 `visited`、`syncAt`、`glossary`、`volumeJp`、`volumeZh`、`latestPublishAt`、`publisher`/`imprint` 等计数、派生或非本次写入字段。`visited` 在登录读取时会增加，不能进入指纹。
- 任何可编辑字段变化都会使 `revision` 失效，包括与本次写入无关的字段。这是为了避免全量 PUT 用旧值覆盖他人修改；调用方重新读取即可。
- 站点没有服务端版本接口；读与写之间仍有 TOCTOU 窗口。本计划不宣称绝对并发安全。

### 4.3 `novel_metadata_read`

**用途**：读取绑定作品的完整站点元数据，为三个写入工具提供定位信息和 `revision`。

**参数**：

```json
{
  "offset": 0,
  "limit": 100
}
```

- `offset` 从 0 开始，默认 0。
- `limit` 默认 100，最大 200；作用于当前来源的列表：网页是完整目录，文库是卷元数据。
- 网页目录位置 `position` 从 1 开始，包含分隔项；与 `novel_chapters` 的过滤后 `index` 不是同一概念。

**网页返回示例**：

```json
{
  "origin": "https://n.novelia.cc",
  "host": "n.novelia.cc",
  "kind": "web",
  "revision": "9f2c1a7b4e6d8c0a",
  "novel": {
    "title_jp": "作品",
    "title_zh": "作品中文",
    "type": "连载中",
    "total_characters": 123456,
    "chapter_count": 120,
    "separator_count": 4
  },
  "toc": {
    "total": 124,
    "offset": 0,
    "limit": 100,
    "entries": [
      {
        "position": 1,
        "title_jp": "第一章",
        "title_zh": "第一章 中文",
        "chapter_id": "c1",
        "create_at": 1710000000
      },
      {
        "position": 2,
        "title_jp": "第二卷",
        "title_zh": "第二卷 中文",
        "chapter_id": null,
        "create_at": null
      }
    ],
    "next_offset": 100,
    "truncated": true
  },
  "volumes": null,
  "volume_files": null
}
```

**文库返回示例**：

```json
{
  "origin": "https://n.novelia.cc",
  "host": "n.novelia.cc",
  "kind": "wenku",
  "revision": "4a8e2d0c6b1f9a73",
  "novel": {
    "title_jp": "作品",
    "title_zh": "作品中文",
    "level": "一般向",
    "volume_count": 3,
    "volume_file_count": 3
  },
  "toc": null,
  "volumes": [
    {
      "position": 1,
      "asin": "B01",
      "title": "第一卷",
      "title_zh": "第一卷 中文",
      "cover": "https://...",
      "cover_hires": "https://...",
      "publisher": "出版社",
      "imprint": "文库",
      "publish_at": 1710000000
    }
  ],
  "volume_files": [
    {
      "volume_id": "vol1.epub",
      "total": 12,
      "translated": { "baidu": 0, "youdao": 0, "gpt": 12, "sakura": 0 }
    }
  ]
}
```

- `volumes` 与 `volume_files` 分开返回，不按下标配对，也不暗示一一对应。
- 网页 `create_at` 与文库 `publish_at` 保持站点 GET 的 epoch 秒口径；写入层负责把网页 `create_at` 转成 ISO-8601。
- 读取不写工程、不需要写租约或审批。网页 GET 可能触发站点自身同步；已登录时可能增加访问计数，这是站点既有行为。

### 4.4 `novel_chapter_titles_update`

**用途**：批量更新网页小说章节的中文标题 `titleZh`。

**参数**：

```json
{
  "updates": [
    { "chapter_id": "c1", "title_zh": "第一章 新标题" }
  ],
  "expected_revision": "9f2c1a7b4e6d8c0a"
}
```

- `updates` 最少 1 项，最多 200 项；同一调用内 `chapter_id` 不得重复。
- `title_zh` 必须是非空字符串；空字符串或纯空白拒绝。站点没有清空接口。
- 只支持网页来源；文库返回 `remote.metadata_unsupported`。
- 只改中文标题，不改日文标题、目录顺序、正文或本地工程。

**执行流程**：

1. 读取当前绑定；未绑定返回 `remote.source_not_bound`。
2. 读取完整网页元数据，计算 `revision`；与 `expected_revision` 不一致返回 `remote.metadata_changed`。
3. 用当前目录把每个 `chapter_id` 解析为唯一 `titleJp`；找不到返回 `remote.chapter_not_found`。
4. 如果任一目标 `titleJp` 在完整目录中出现多次，返回 `remote.metadata_invalid`，`reason: "duplicate_title_jp"`。站点按 `titleJp` 更新，无法只改其中一个。
5. 过滤掉中文标题已经相同的项；如果全部相同，返回 `updated: false`、`unchanged: true` 和当前 `revision`，不写站点。
6. 写入前再次读取绑定和元数据，复查 `revision`；变化则返回 `remote.metadata_changed` 或 `remote.binding_changed`。
7. 调用 `POST .../translate-v2/gpt/metadata`，请求体只含 `toc` 映射，不发送 `title`/`introduction`。
8. 成功后尽力重读元数据，返回新的 `revision`；重读失败时返回 `revision: null`，但保留 `updated: true`。

**返回示例**：

```json
{
  "updated": true,
  "revision": "b71d3c9e5a0f2468",
  "chapters": [
    { "chapter_id": "c1", "title_jp": "第一章", "title_zh": "第一章 新标题" }
  ]
}
```

**权限与错误**：登录即可；续期成功但重试仍 401/403 时保留 `remote.auth_rejected`，不归一为权限错误。

### 4.5 `novel_toc_order_update`

**用途**：移动网页小说目录中的一个条目（章节或分隔项）到新位置。

**参数**：

```json
{
  "from": 2,
  "to": 10,
  "expected_revision": "9f2c1a7b4e6d8c0a"
}
```

- `from`/`to` 是从 1 开始的完整目录位置，包含分隔项。
- 语义：先从原目录移除 `from` 位置的条目，再把它插入到结果目录的 `to` 位置。
- `from === to` 返回 `changed: false`，不写站点。
- 只支持网页来源；文库返回 `remote.metadata_unsupported`。
- v1 一次只移动一个条目，不接收完整目录数组，避免长目录超出模型上下文；多次移动由多次工具调用完成。

**执行流程**：

1. 读取当前绑定和完整网页元数据；校验 `from`/`to` 在 `1..toc.length`。
2. 比对 `expected_revision`；不一致返回 `remote.metadata_changed`。
3. 校验全量 PUT 必需字段：
   - `type` 非 `null` 且属于 `连载中`、`已完结`、`短篇`；
   - `totalCharacters` 是非负整数；
   - `authors`、`attentions`、`keywords` 是数组；
   - 每个目录项都有 `titleJp`；`chapterId` 可为 `null`。
   缺失时返回 `remote.metadata_invalid`，`reason: "missing_required_field"`，不猜测填 `0` 或默认类型。
4. 检查重复 `titleJp`：如果同一 `titleJp` 出现在多个条目中，且至少一个是分隔项，并且这些条目的 `titleZh` 不完全相同，返回 `remote.metadata_invalid`，`reason: "duplicate_title_jp"`。站点按 `titleJp` 预合并中文标题，这种目录重排可能造成译文塌缩。
5. 构造移动后的完整目录；再次读取绑定和元数据，复查 `revision`。
6. 构造全量 PUT 请求体：
   - `title` = `titleJp`；
   - `authors`、`type`、`attentions`、`keywords`、`points`、`totalCharacters` 原样保留；
   - `introduction` = `introductionJp`；
   - `toc[].title` = `titleJp`；
   - `toc[].chapterId` 原样保留；
   - `toc[].createAt` 从 epoch 秒转换为 ISO-8601，`null` 时省略；
   - 不发送 `titleZh`，由站点合并保留。
7. 调用 `PUT /api/novel/{providerId}/{novelId}`。
8. 成功后尽力重读并返回新的 `revision`。

**返回示例**：

```json
{
  "changed": true,
  "from": 2,
  "to": 10,
  "total": 124,
  "revision": "c02f8d4a6e1b7359"
}
```

**权限与副作用**：

- 需要 Member 且账号满 30 天；续期成功但重试仍 401/403 返回 `remote.metadata_forbidden`。
- **会设置 `pauseUpdate=true`，暂停站点后续自动更新该作品**。工具描述必须明确要求调用前向用户说明并确认。
- 可能更新站点 `changeAt`/`updateAt` 和收藏排序；不修改章节正文、本地工程或同步快照。
- 目录顺序变化后，本地工程如需跟随，另用 `novel_sync_preview` 与 `novel_sync_apply`。

### 4.6 `novel_volumes_update`

**用途**：更新文库作品的卷标题、中文标题和卷顺序。

**参数**：

```json
{
  "volumes": [
    { "asin": "B01", "title": "第一卷", "title_zh": "第一卷 中文" },
    { "asin": "B02" }
  ],
  "expected_revision": "4a8e2d0c6b1f9a73"
}
```

- `volumes` 必须按目标顺序列出**全部**现有 `asin`，每项至少包含 `asin`。
- `asin` 不得重复，不得出现当前元数据中不存在的值，也不得遗漏任何现有 `asin`。
- `title` 省略时保留原日文标题；提供时必须非空。
- `title_zh` 省略时保留原中文标题；提供 `null` 时清空；提供字符串时必须非空。
- 只支持文库来源；网页返回 `remote.metadata_unsupported`。
- 不新增、不删除卷，不改封面、`coverHires`、`publisher`、`imprint`、`publishAt`，不改已上传卷文件和章节顺序。

**执行流程**：

1. 读取当前绑定和完整文库元数据；比对 `expected_revision`。
2. 校验 `volumes` 覆盖全部现有 `asin` 且无重复、无未知值：
   - 遗漏返回 `remote.metadata_invalid`，`reason: "missing_volume"`；
   - 未知返回 `remote.metadata_invalid`，`reason: "unknown_volume"`；
   - 重复返回 `remote.metadata_invalid`，`reason: "duplicate_volume"`。
3. 校验每个卷的 `cover` 是非空字符串；缺失时返回 `remote.metadata_invalid`，不猜测。
4. 计算新标题和顺序；如果与当前完全一致，返回 `changed: false` 和当前 `revision`，不写站点。
5. 再次读取绑定和元数据，复查 `revision`。
6. 构造全量 PUT 请求体，保留顶层 `title`、`titleZh`、`cover`、`authors`、`artists`、`level`、`introduction`、`keywords`，并按目标顺序重建 `volumes`：
   - `asin` 使用输入值；
   - `title` 使用新值或旧值；
   - `titleZh` 使用新值、`null` 或旧值；
   - `cover`、`coverHires`、`publisher`、`imprint`、`publishAt` 原样保留。
7. 调用 `PUT /api/wenku/{novelId}`。
8. 成功后尽力重读并返回新的 `revision`。

**返回示例**：

```json
{
  "changed": true,
  "revision": "e5a19c7d2b4f8061",
  "volumes": [
    { "asin": "B01", "title": "第一卷", "title_zh": "第一卷 中文", "position": 1 },
    { "asin": "B02", "title": "第二卷", "title_zh": null, "position": 2 }
  ]
}
```

**权限与副作用**：

- 需要 Member 且账号满 30 天；续期成功但重试仍 401/403 返回 `remote.metadata_forbidden`。
- 缺少已有 `asin` 会被站点视为删除卷并要求管理员；本工具在本地先拒绝，不依赖站点管理员判定。
- 站点按新顺序中第一个非空 `publisher`/`imprint` 更新顶层字段；重排可能改变页面展示的出版社/文库。
- 不改变已上传卷文件、卷内章节顺序、`volumeJp`/`volumeZh` 或本地工程。
- 卷标题变化会影响 LinguaGacha 合成的章节标题（`${volume.title} ${chapter_id}`）；本地工程如需跟随，另用同步预览/应用。

### 4.7 工具描述与确认语义

- `novel_metadata_read`：说明与 `novel_chapters` 的区别；网页返回完整目录含分隔项，文库返回卷元数据与卷文件两套事实。
- `novel_chapter_titles_update`：说明只支持网页、只改中文标题、空标题不允许、重复 `titleJp` 会拒绝；批量覆盖非空中文标题前先向用户说明目标和旧/新值。
- `novel_toc_order_update`：必须写明 `pauseUpdate=true` 的副作用；调用前向用户说明目录位置、移动方向和影响，并取得确认。
- `novel_volumes_update`：说明必须列出全部 `asin`、不能增删卷、不能改封面/出版信息；重排或改标题前先向用户说明影响。

### 4.8 不支持的操作与拒绝理由

|操作|结果|
|---|---|
|在文库上调用章节标题或目录顺序工具|`remote.metadata_unsupported`，`reason: "kind_mismatch"`|
|在网页上调用卷工具|`remote.metadata_unsupported`，`reason: "kind_mismatch"`|
|清空网页章节中文标题|`remote.metadata_unsupported`，`reason: "web_title_clear_unsupported"`|
|目标 `titleJp` 重复|`remote.metadata_invalid`，`reason: "duplicate_title_jp"`|
|网页 `type`/`totalCharacters` 为 `null`|`remote.metadata_invalid`，`reason: "missing_required_field"`|
|卷列表遗漏/新增/重复 `asin`|`remote.metadata_invalid`，对应 `missing_volume`/`unknown_volume`/`duplicate_volume`|
|目录位置越界|`request.validation_failed`，`public_details.field` 为 `from`/`to`|
|超过批量上限|`request.validation_failed`，`public_details.field` 为 `updates`/`volumes`|
|未绑定工程|`remote.source_not_bound`|
|等待期间绑定改变|`remote.binding_changed`|
|等待期间元数据改变|`remote.metadata_changed`|
|续期成功后仍无全量写权限|`remote.metadata_forbidden`|

## 5. 实现设计

### 5.1 客户端扩展

在 `src/backend/remote/novelia-client.ts` 增加窄化的完整元数据类型与方法，不改变现有 `read_metadata`/`download`/`read_workspace` 的公开契约：

```ts
export interface RemoteWebMetadataFull {
  title_jp: string;
  title_zh: string | null;
  authors: Array<{ name: string; link: string | null }>;
  type: string | null;
  attentions: string[];
  keywords: string[];
  points: number | null;
  total_characters: number | null;
  introduction_jp: string;
  introduction_zh: string | null;
  toc: Array<{
    title_jp: string;
    title_zh: string | null;
    chapter_id: string | null;
    create_at: number | null; // epoch 秒
  }>;
}

export interface RemoteWenkuMetadataFull {
  title: string;
  title_zh: string;
  cover: string | null;
  authors: string[];
  artists: string[];
  keywords: string[];
  level: string;
  introduction: string;
  volumes: Array<{
    asin: string;
    title: string;
    title_zh: string | null;
    cover: string;
    cover_hires: string | null;
    publisher: string | null;
    imprint: string | null;
    publish_at: number | null; // epoch 秒
  }>;
  volume_files: Array<{
    volume_id: string;
    total: number;
    baidu: number;
    youdao: number;
    gpt: number;
    sakura: number;
  }>;
}
```

新增方法：

- `read_web_metadata_full(ref, signal)`：`GET /api/novel/{providerId}/{novelId}`，`auth: "optional"`。
- `read_wenku_metadata_full(ref, signal)`：`GET /api/wenku/{novelId}`，`auth: "optional"`。
- `write_web_chapter_titles(ref, toc, signal)`：`POST .../translate-v2/gpt/metadata`，请求体 `{ toc: Record<string, string> }`。
- `write_web_metadata(ref, metadata, signal)`：`PUT /api/novel/{providerId}/{novelId}`，全量请求体。
- `write_wenku_metadata(ref, metadata, signal)`：`PUT /api/wenku/{novelId}`，全量请求体。

实现要点：

- 扩展 `request` 与 `request_json` 的 `method` 联合到 `"GET" | "POST" | "PUT"`；写入使用 `request` 并取消响应体，不要求 JSON 响应。
- 复用现有 `require_string`、`optional_string`、`require_array`、`require_record`、`read_integer` 等窄化函数；新增 `optional_number`/`optional_string_array` 等小助手。
- 新增 `authors`、`attentions`、`keywords`、`toc`、`volumes`、`volumeJp` 的解析；解析失败统一 `remote.fetch_failed`，诊断字段带 JSON 路径。
- 现有 `parse_wenku_metadata` 的下标配对问题不在本计划中直接修改；新完整读取把 `volumes` 与 `volume_files` 分开。若后续要修现有下载/工作区的卷标题，另立行为变更和测试。
- `write_*` 不自动重试 `remote.fetch_failed`；只在 `remote.auth_rejected` 时由服务层沿用凭据续期一次。

### 5.2 新服务 `RemoteMetadataService`

新增 `src/backend/remote/remote-metadata-service.ts`，职责是绑定读取、完整元数据读取、版本校验、写入前复查和站点写入。依赖：

```ts
export interface RemoteMetadataServiceOptions {
  sources: Pick<NovelSourceService, "read_bound_source">;
  client: NoveliaClient;
  refresh_credentials?: ((origin: string) => Promise<boolean>) | undefined;
}
```

公开方法：

- `read_metadata(request, signal): Promise<RemoteMetadataReadResult>`
- `update_chapter_titles(request, signal): Promise<RemoteChapterTitlesUpdateResult>`
- `update_toc_order(request, signal): Promise<RemoteTocOrderUpdateResult>`
- `update_volumes(request, signal): Promise<RemoteVolumesUpdateResult>`

内部公共步骤：

1. `require_binding()`：`sources.read_bound_source()`；空绑定抛 `remote.source_not_bound`。
2. `parse_novel_ref(binding.url)`；按工具校验 `kind`。
3. `read_full_metadata(ref, signal)`：网页/文库分派；读路径使用 `call_with_credential_refresh`。
4. `revision_of(metadata)`：固定字段顺序的 `JSON.stringify` + `sha256_text`，取前 16 位。
5. `assert_expected_revision(expected, metadata)`：不一致抛 `remote.metadata_changed`。
6. `assert_binding_unchanged(binding)`：写入前重读绑定，使用 `same_remote_source_identity` 比较；变化抛 `remote.binding_changed`。
7. `write_with_auth(operation, options)`：续期一次；全量 PUT 在续期成功后仍被拒绝时映射 `remote.metadata_forbidden`，章节标题写入保留 `remote.auth_rejected`。
8. `read_after_write(ref, signal)`：尽力重读；失败只让返回的 `revision` 为 `null`，不把已成功的写入报成失败。

### 5.3 错误码

在 `src/shared/error/app-error.ts` 新增：

```ts
"remote.metadata_changed": {
  message: "The remote novel metadata changed after it was read.",
  status: 409,
  severity: "expected",
},
"remote.metadata_invalid": {
  message: "The remote novel metadata is not valid for this update.",
  status: 400,
  severity: "expected",
},
"remote.metadata_forbidden": {
  message: "The novel site account cannot edit this metadata.",
  status: 403,
  severity: "expected",
},
"remote.metadata_unsupported": {
  message: "This remote novel metadata operation is not supported.",
  status: 400,
  severity: "expected",
},
```

公开详情建议：

- `remote.metadata_changed`：`{ expected_revision, current_revision }`。
- `remote.metadata_invalid`：`{ reason, field? }`。
- `remote.metadata_forbidden`：`{ origin, operation, status }`。
- `remote.metadata_unsupported`：`{ kind, operation, reason }`。

### 5.4 Agent 注册与装配

- 新增工具文件：
  - `src/backend/agent/tools/novel-metadata-read.ts`
  - `src/backend/agent/tools/novel-chapter-titles-update.ts`
  - `src/backend/agent/tools/novel-toc-order-update.ts`
  - `src/backend/agent/tools/novel-volumes-update.ts`
- `AgentServiceOptions` 增加四个可选端口：
  - `novelMetadataRead`
  - `novelChapterTitlesUpdate`
  - `novelTocOrderUpdate`
  - `novelVolumesUpdate`
- 读取工具注册在 `novel_chapters` 附近；只要求 `require_execution()`、已加载工程和未取消，不需要写租约。
- 三个写入工具注册在现有上传工具附近；都要求 `require_execution()`、已加载工程、`runtime_gate.assert_current_runtime(execution.lease, "agent")`。
- `src/backend/bootstrap/backend-services.ts` 的 `BackendRemoteServices` 增加 `metadata: RemoteMetadataService`，在 `remote_sources` 之后用同一个 `novelia_client` 与 `refresh_credentials` 构造。
- `src/backend/bootstrap/gui-backend-bootstrap.ts` 把四个端口接到 `services.remote.metadata.*`。
- 不新增 API 路由；CLI 不注入这些端口时工具不注册。
- `agent-service.test.ts` 的 `create_service` 位置参数 helper 在末尾追加四个可选参数；新增注册测试使用局部包装函数，避免超长调用列表。

### 5.5 文档

- `docs/BACKEND.md` 的远程小说小节增加“远程元数据读写”：完整读取、章节中文标题、目录顺序、文库卷、权限、`revision`、`pauseUpdate` 副作用。
- `docs/AGENT_RUNTIME.md` 的“远程小说同步”增加工具语义：读取与写入的区别、确认要求、`expected_revision`、失败恢复。
- 不修改 `docs/WORKFLOW.md`；现有验证命令已覆盖。
- 不修改内置产品技能；如后续需要 Agent 主动遵循一套元数据编辑流程，再单独维护产品技能。

## 6. 分阶段交付

### Phase 1：完整读取 + 网页章节中文标题

**交付**：

- `novel_metadata_read`
- `novel_chapter_titles_update`
- `NoveliaClient.read_web_metadata_full`、`read_wenku_metadata_full`、`write_web_chapter_titles`
- `RemoteMetadataService` 的读取、`revision`、章节标题写入
- 错误码 `remote.metadata_changed`、`remote.metadata_invalid`、`remote.metadata_unsupported`
- 客户端、服务、工具、Agent 注册测试

**验收**：

- 网页目录能读到分隔项、`titleZh` 和绝对位置；文库能读到卷元数据与卷文件两套事实。
- 章节中文标题能批量写入；空标题、重复 `titleJp`、未知章节、版本变化都有稳定错误。
- 不触发 `pauseUpdate`；不写本地工程。

**为什么先做**：读取工具是后续两个写入工具的定位基础；章节标题写入权限最低，且没有 `pauseUpdate` 副作用，适合先验证完整读取和版本校验链路。

### Phase 2：网页目录顺序（已实施）

**交付**：

- `novel_toc_order_update`
- `NoveliaClient.write_web_metadata`
- `RemoteMetadataService.update_toc_order`
- 错误码 `remote.metadata_forbidden`
- 全量 PUT 请求体、`createAt` 转换、重复 `titleJp` 拒绝、`pauseUpdate` 说明
- 服务与工具测试

**验收**：

- 能移动章节或分隔项到指定位置；`from === to` 不写站点。
- `type`/`totalCharacters` 缺失时拒绝，不猜默认值。
- 重复 `titleJp` 涉及分隔项且中文标题不同时拒绝。
- 续期成功后仍 401/403 返回 `remote.metadata_forbidden`。
- 工具描述明确 `pauseUpdate` 副作用，并在调用前要求确认。

### Phase 3：文库卷元数据与顺序（已实施）

**交付**：

- `novel_volumes_update`
- `NoveliaClient.write_wenku_metadata`
- `RemoteMetadataService.update_volumes`
- 卷 `asin` 全覆盖校验、标题/中文标题更新、顺序重建、派生字段说明
- 服务与工具测试

**验收**：

- 能更新卷标题、中文标题和顺序；不能增删卷。
- 遗漏/未知/重复 `asin` 都有稳定错误。
- 封面、出版信息、`publishAt`、已上传卷文件保持不变。
- 续期成功后仍 401/403 返回 `remote.metadata_forbidden`。
- 工具描述说明重排可能改变 `publisher`/`imprint` 展示。

## 7. 测试与验证

### 7.1 自动化测试矩阵

|层|测试文件|覆盖|
|---|---|---|
|客户端|`novelia-client.test.ts`|完整网页/文库 GET 解析；`PUT` 方法；章节标题 POST 请求体；全量网页 PUT 的 `createAt` ISO 转换；全量文库 PUT 的卷字段保留；401/403 归一|
|服务|`remote-metadata-service.test.ts`|`revision` 稳定性；分页；分隔项；卷元数据/卷文件分离；版本不匹配；绑定变化；章节标题重复 `titleJp`；目录 `from`/`to`；卷 `asin` 校验；续期一次；最终 401 映射；无自动重试|
|工具|`novel-metadata-read.test.ts` 等|参数校验、默认值、取消、端口调用、回执字段|
|注册|`agent-service.test.ts`|端口缺失不注册；端口存在注册；读取不需要写租约；三个写入工具需要当前运行租约|
|装配|`backend-services`/`gui-backend-bootstrap` 相关测试|`RemoteMetadataService` 构造与端口接线不破坏现有服务|

### 7.2 夹具策略

- 所有客户端测试注入假 `fetch`，返回固定 JSON；不访问真实站点。
- 服务测试使用假 `NoveliaClient` 与假 `NovelSourceService`，与 `remote-chapter-service.test.ts` 现有模式一致。
- 夹具覆盖：
  - 网页目录含 `chapterId: null` 分隔项、`titleZh` 为 `null`/非空、重复 `titleJp`、`type`/`totalCharacters` 为 `null`；
  - 文库 `volumes` 与 `volumeJp` 顺序不一致、`titleZh` 为 `null`、`cover` 缺失；
  - 401 后续期成功/失败、二次 401；
  - 写入前后元数据变化、绑定变化；
  - 取消信号。
- 不使用真实站点、不发送真实模型请求、不写用户工程。

### 7.3 静态检查与命令

按 `docs/WORKFLOW.md`：

```text
npm run typecheck
npm run lint
npm run check
npm run format -- --check <本任务文件路径...>
npm test -- --project node <本任务测试文件...>
```

- 只跑本任务相关测试；影响范围无法可靠界定时再跑 `npm test`。
- 不跑 renderer 测试，因为本计划不改前端。
- 格式化显式传入本任务文件，避免扫到其他任务的未提交改动。

### 7.4 真实站点验证

自动化测试不向真实站点写入。真实站点验证需用户另行授权，并满足：

- 使用用户指定的测试作品，不使用生产作品；
- 先只读核对 GET 形状与 `revision`；
- 写入前记录原始标题/顺序/卷元数据，写入后核对，并准备恢复步骤；
- 明确接受 `novel_toc_order_update` 的 `pauseUpdate=true` 副作用；
- 不在未授权时批量写入、循环重试或对真实作品做压力测试。

本地验证记录（2026-11-12）：使用本地 `auto-novel` 站点与隔离的 MongoDB 测试文档，经真实 `NoveliaClient`/`RemoteMetadataService` 完成读取、章节标题写入、网页目录移动、文库卷重排与改标题，逐项复核后按原值回滚；封面、出版信息、中文标题、章节身份与创建时间保持不变，测试文档与一次性测试已删除，未触碰第三方作品。

## 8. 风险与待确认

### 8.1 风险

|风险|影响|规避|
|---|---|---|
|没有 ETag/版本接口|两个客户端可能同时写入，后写覆盖先写|读取返回 `revision`，写入前重读比对；明确仍有 TOCTOU 窗口，不宣称绝对安全|
|全量网页 PUT 设置 `pauseUpdate=true`|站点不再自动更新该作品|工具描述强制说明并在调用前确认；本工具不提供恢复接口，需站点页面恢复|
|重复 `titleJp`|章节标题更新会影响所有同标题条目；目录重排可能塌缩中文标题|目标 `titleJp` 重复时拒绝；涉及分隔项且中文标题不同时拒绝重排|
|网页 `type`/`totalCharacters` 为 `null`|无法安全重建全量 PUT|拒绝并返回 `missing_required_field`，不猜默认值|
|文库 `volumes` 与 `volumeJp` 无可靠映射|卷元数据与已上传卷文件可能被错误关联|新读取分开返回；不按下标配对；现有 `parse_wenku_metadata` 的下标配对问题另立修复|
|文库全量 PUT 缺少 `asin` 会被视为删卷|站点要求管理员，普通 Member 失败|本地先要求全部 `asin`，遗漏直接拒绝|
|卷重排改变 `publisher`/`imprint`|页面展示变化|工具描述说明；写入前让用户确认顺序|
|读取网页元数据触发站点上游同步|读取可能较慢，返回的目录可能刚变化|`revision` 反映响应时状态；写入前再次读取|
|登录读取增加站点访问计数|站点统计变化|不属于本工具写入；`revision` 排除 `visited`|
|R18 文库读取需要 NSFW 权限|未登录或账号未满 30 天读取失败|错误原样返回；工具描述提示|
|站点 API 变更|解析失败或写入被拒|固定提交作为依据；运行时形状校验失败返回稳定错误，不猜测|
|长目录/大卷列表|工具回执过大|分页默认 100、最大 200；重排只传单个 `from`/`to`|
|本地工程与站点不同步|用户以为写入后本地已更新|工具描述明确只写站点；本地同步另用 `novel_sync_preview`/`novel_sync_apply`|

### 8.2 待用户确认

1. **阶段范围**：是否按 Phase 1（读取 + 章节中文标题）→ Phase 2（目录顺序）→ Phase 3（文库卷）分阶段批准？推荐先做 Phase 1。
2. **目录顺序粒度**：v1 是否接受“一次只移动一个条目”的 `from`/`to`？如果需要一次提交多个移动，需要额外的批量语义和校验。
3. **缺失 `type`/`totalCharacters`**：是否接受直接拒绝？如果希望支持这类作品，需要允许调用方显式提供这两个值，不能由工具猜测。
4. **网页分隔项标题**：v1 是否只改章节标题，不支持分隔项？底层端点可以按 `title_jp` 更新分隔项，但会增加重复标题歧义。
5. **文库卷顺序**：Phase 3 是否同时包含卷重排，还是先只改卷标题？重排会影响站点 `publisher`/`imprint` 展示。
6. **真实站点验证**：是否授权在指定测试作品上做一次真实写入验证？需要明确作品、可接受的副作用和恢复方式。

## 9. 预计文件清单

**新增**

- `src/backend/remote/remote-metadata-service.ts`
- `src/backend/remote/remote-metadata-service.test.ts`
- `src/backend/agent/tools/novel-metadata-read.ts`
- `src/backend/agent/tools/novel-metadata-read.test.ts`
- `src/backend/agent/tools/novel-chapter-titles-update.ts`
- `src/backend/agent/tools/novel-chapter-titles-update.test.ts`
- `src/backend/agent/tools/novel-toc-order-update.ts`
- `src/backend/agent/tools/novel-toc-order-update.test.ts`
- `src/backend/agent/tools/novel-volumes-update.ts`
- `src/backend/agent/tools/novel-volumes-update.test.ts`

**修改**

- `src/backend/remote/novelia-client.ts`
- `src/backend/remote/novelia-client.test.ts`
- `src/backend/remote/credential-refresh.ts`（仅在需要“续期后最终拒绝映射”时增加可选参数；现有调用者不变）
- `src/backend/agent/agent-service.ts`
- `src/backend/agent/agent-service.test.ts`
- `src/backend/bootstrap/backend-services.ts`
- `src/backend/bootstrap/gui-backend-bootstrap.ts`
- `src/shared/error/app-error.ts`
- `docs/BACKEND.md`
- `docs/AGENT_RUNTIME.md`

**不修改**

- `src/frontend/**`、`src/gui/**`：不新增界面。
- `builtin/**`：不新增产品技能。
- 本地工程、`.lg`、资产、同步快照。
- 工作区中其他任务的未提交改动。

## 10. 批准选项

- **A（推荐）**：先实施 Phase 1，交付 `novel_metadata_read` 与 `novel_chapter_titles_update`，验证通过后再决定 Phase 2/3。
- **B**：一次实施 Phase 1–3，全部工具与文档一起交付。
- **C**：只实施 `novel_metadata_read`，先让 Agent 能读取完整目录和卷信息，写入后续再说。
- **D**：调整范围（请指出要改的工具、阶段或字段）。

未获得明确批准前，不修改源码、不运行真实站点写入、不提交或推送。
