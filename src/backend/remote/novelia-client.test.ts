import { describe, expect, it } from "vitest";

import { AppError } from "../../shared/error/app-error";
import { NoveliaClient } from "./novelia-client";
import { parse_novel_url, sha256_text } from "./novelia-source";

const WEB_REF = parse_novel_url("https://n.novelia.cc/novel/kakuyomu/123");
const WENKU_REF = parse_novel_url("https://n.novelia.cc/wenku/abc");

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;

function create_client(handler: Handler, token: string | null = null, cookie = "") {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const http = {
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const href =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(href);
      requests.push({ url: url.href, init: init ?? {} });
      return handler(url, init ?? {});
    }) as typeof globalThis.fetch,
  };
  return {
    client: new NoveliaClient(http, () => (token === null ? null : { token, cookie })),
    requests,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function text(body: string, content_type = "text/plain; charset=utf-8"): Response {
  return new Response(body, { status: 200, headers: { "content-type": content_type } });
}

const WEB_METADATA = {
  titleJp: "作品",
  titleZh: "作品中文",
  introductionJp: "序",
  introductionZh: "序中",
  glossary: {},
  toc: [
    { chapterId: "c1", titleJp: "一" },
    { chapterId: null, titleJp: "分卷" },
    { chapterId: "c2", titleJp: "二" },
  ],
};

// 站点 2026-10 起（makeTxt writeTocItemTitle）在章节标题前写两个空行；标题后一个空行，章末三个空行。
const WEB_TEXT = [
  "作品",
  "",
  "############",
  "序",
  "",
  "",
  "",
  "",
  "# 一",
  "",
  "あ",
  "",
  "",
  "",
  "",
  "",
  "# 二",
  "",
  "い",
].join("\n");

describe("NoveliaClient 网页小说", () => {
  it("读取元数据并按站点 TXT 下载整本", async () => {
    const { client, requests } = create_client((url) => {
      if (url.pathname.endsWith("/file")) {
        return new Response(null, {
          status: 302,
          headers: { location: "/files-temp/web/x.txt?filename=x.txt" },
        });
      }
      if (url.pathname.startsWith("/files-temp/")) return text(WEB_TEXT);
      return json(WEB_METADATA);
    });

    const download = await client.download(WEB_REF);

    expect(download).toMatchObject({
      filename: "作品中文.txt",
      content_hash: sha256_text(WEB_TEXT),
      chapter_count: 2,
    });
    expect(download.metadata).toMatchObject({
      title: "作品中文",
      title_jp: "作品",
      chapter_count: 2,
      volumes: [],
    });
    expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
      "/api/novel/kakuyomu/123",
      "/api/novel/kakuyomu/123/file",
      "/files-temp/web/x.txt",
    ]);
    const file_query = new URL(requests[1]?.url ?? "").searchParams;
    expect(file_query.get("mode")).toBe("jp");
    expect(file_query.get("type")).toBe("txt");
    expect(file_query.get("translationsMode")).toBe("parallel");
  });

  it("按需下载站点双语导出并还原 GPT 译文", async () => {
    // 仅日文导出：空段只占一行；标题与章末的空行脚手架与双语导出保持一致。
    const source_text = [
      "作品",
      "",
      "############",
      "序",
      "",
      "",
      "",
      "",
      "# 一",
      "",
      "あ",
      "",
      "い",
      "",
      "",
      "",
      "",
      "",
      "# 二",
      "",
      "う",
    ].join("\n");
    const translated_text = [
      "作品",
      "作品中文",
      "",
      "############",
      "序",
      "序中",
      "",
      "",
      "",
      "",
      "",
      "# 一",
      "# 一中文",
      "",
      "あ",
      "甲",
      "",
      "い",
      "乙",
      "",
      "",
      "",
      "",
      "",
      "# 二",
      "# 二中文",
      "",
      "う",
      "丙",
    ].join("\n");
    const { client, requests } = create_client((url) => {
      if (url.pathname.endsWith("/file")) {
        const mode = url.searchParams.get("mode");
        return new Response(null, {
          status: 302,
          headers: { location: `/files-temp/web/${mode}.txt?filename=x.txt` },
        });
      }
      if (url.pathname === "/files-temp/web/jp.txt") return text(source_text);
      if (url.pathname === "/files-temp/web/jp-zh.txt") return text(translated_text);
      return json(WEB_METADATA);
    });

    const download = await client.download(WEB_REF, undefined, { translations: true });

    expect(download.translations).toEqual(
      new Map([
        [8, "# 一中文"],
        [10, "甲"],
        [12, "乙"],
        [18, "# 二中文"],
        [20, "丙"],
      ]),
    );
    const translated_query = new URL(
      requests.find((request) => new URL(request.url).searchParams.get("mode") === "jp-zh")?.url ??
        "",
    ).searchParams;
    expect(translated_query.get("translations")).toBe("gpt");
    expect(translated_query.get("translationsMode")).toBe("priority");
    expect(translated_query.get("type")).toBe("txt");
  });

  it("双语导出失败时仍按仅源文导入", async () => {
    const { client } = create_client((url) => {
      if (url.pathname.endsWith("/file")) {
        const mode = url.searchParams.get("mode");
        if (mode === "jp-zh") return new Response("failed", { status: 500 });
        return new Response(null, {
          status: 302,
          headers: { location: "/files-temp/web/jp.txt?filename=x.txt" },
        });
      }
      if (url.pathname === "/files-temp/web/jp.txt") return text(WEB_TEXT);
      return json(WEB_METADATA);
    });

    const download = await client.download(WEB_REF, undefined, { translations: true });

    expect(download.translations.size).toBe(0);
    expect(download.text).toBe(WEB_TEXT);
  });

  it("双语导出超过源文上限但在译文预算内时仍还原译文", async () => {
    const source_text = ["# 一", "あ", "い"].join("\n");
    const translated_text = ["# 一", "# 一中文", "あ", "甲", "い", "乙"].join("\n");
    const { client } = create_client((url) => {
      if (url.pathname.endsWith("/file")) {
        const mode = url.searchParams.get("mode");
        if (mode === "jp-zh") {
          return new Response(translated_text, {
            status: 200,
            headers: {
              "content-type": "text/plain; charset=utf-8",
              // 超过源文 64 MB 上限，但低于译文独立预算。
              "content-length": String(70 * 1024 * 1024),
            },
          });
        }
        return text(source_text);
      }
      return json(WEB_METADATA);
    });

    const download = await client.download(WEB_REF, undefined, { translations: true });

    expect(download.translations).toEqual(
      new Map([
        [0, "# 一中文"],
        [1, "甲"],
        [2, "乙"],
      ]),
    );
  });

  it("有 token 时携带 Bearer，没有 token 时匿名下载", async () => {
    const authorized = create_client(() => json(WEB_METADATA), "secret-token");
    await authorized.client.read_metadata(WEB_REF);
    const auth_header = new Headers(authorized.requests[0]?.init.headers).get("authorization");
    expect(auth_header).toBe("Bearer secret-token");

    const anonymous = create_client(() => json(WEB_METADATA));
    await anonymous.client.read_metadata(WEB_REF);
    expect(new Headers(anonymous.requests[0]?.init.headers).get("authorization")).toBeNull();
  });

  it("拒绝跳转到白名单之外的域名", async () => {
    const { client } = create_client((url) => {
      if (url.pathname.endsWith("/file")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example/x.txt" },
        });
      }
      return json(WEB_METADATA);
    });

    await expect(client.download(WEB_REF)).rejects.toMatchObject({
      code: "remote.fetch_failed",
      message: "The novel site redirected to an unsupported host.",
    });
  });

  it("跨白名单主机重定向不发送原站凭据且不误标原站令牌无效，同源跳转保留凭据", async () => {
    const same_origin = create_client(
      (url) => {
        if (url.pathname === "/api/novel/kakuyomu/123") {
          return new Response(null, {
            status: 302,
            headers: { location: "/api/novel/redirected" },
          });
        }
        return json(WEB_METADATA);
      },
      "origin-token",
      "session=abc",
    );
    await same_origin.client.read_metadata(WEB_REF);
    expect(new Headers(same_origin.requests[1]?.init.headers).get("authorization")).toBe(
      "Bearer origin-token",
    );
    expect(new Headers(same_origin.requests[1]?.init.headers).get("cookie")).toBe("session=abc");

    const cross_origin = create_client(
      (url) => {
        if (url.hostname === "n.novelia.cc") {
          return new Response(null, {
            status: 302,
            headers: { location: "https://books.fishhawk.top/api/novel/kakuyomu/123" },
          });
        }
        return new Response(null, {
          status: 401,
          headers: { "WWW-Authenticate": 'Bearer error="invalid_token"' },
        });
      },
      "origin-token",
      "session=abc",
    );
    const failure = await cross_origin.client
      .read_metadata(WEB_REF)
      .catch((error: unknown) => error);
    expect(cross_origin.requests).toHaveLength(2);
    expect(new Headers(cross_origin.requests[1]?.init.headers).get("authorization")).toBeNull();
    expect(new Headers(cross_origin.requests[1]?.init.headers).get("cookie")).toBeNull();
    expect(failure).toMatchObject({ code: "remote.auth_missing", public_details: { status: 401 } });
    expect(failure instanceof AppError ? failure.public_details.reason : null).toBeUndefined();
  });

  it("拒绝从 HTTPS 协议降级重定向到 HTTP 且不发出明文凭据请求", async () => {
    const { client, requests } = create_client(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://n.novelia.cc/api/novel/kakuyomu/123" },
        }),
      "origin-token",
      "session=abc",
    );

    await expect(client.read_metadata(WEB_REF)).rejects.toMatchObject({
      code: "remote.fetch_failed",
      message: "The novel site redirected from HTTPS to an insecure protocol.",
    });
    expect(requests).toHaveLength(1);
  });

  it("认证失败区分有无 token", async () => {
    const with_token = create_client(() => json({}, 401), "secret");
    await expect(with_token.client.read_metadata(WEB_REF)).rejects.toMatchObject({
      code: "remote.auth_rejected",
    });

    const without_token = create_client(() => json({}, 401));
    await expect(without_token.client.read_metadata(WEB_REF)).rejects.toMatchObject({
      code: "remote.auth_missing",
    });
  });

  it.each([
    [401, 'Bearer error="invalid_token"', "invalid_token"],
    [401, 'bearer error="invalid_token", error_description="Expired"', "invalid_token"],
    [401, "Bearer", undefined],
    [401, 'Bearer error="insufficient_scope"', undefined],
    [401, 'Digest realm="Bearer error=", error="invalid_token"', undefined],
    [403, 'Bearer error="invalid_token"', undefined],
  ])("只识别 401 的无效令牌挑战（%i，%s）", async (status, challenge, reason) => {
    const { client } = create_client(
      () =>
        new Response(null, {
          status,
          headers: { "WWW-Authenticate": challenge },
        }),
      "fake-access-token",
    );
    const failure = await client.read_metadata(WEB_REF).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "remote.auth_rejected", public_details: { status } });
    expect(failure instanceof AppError ? failure.public_details.reason : null).toBe(reason);
  });

  it("拒绝 HTML 响应与超限文件", async () => {
    const html = create_client((url) => {
      if (url.pathname.startsWith("/files-temp/")) return text("<html></html>", "text/html");
      if (url.pathname.endsWith("/file")) {
        return new Response(null, {
          status: 302,
          headers: { location: "/files-temp/web/x.txt" },
        });
      }
      return json(WEB_METADATA);
    });
    await expect(html.client.download(WEB_REF)).rejects.toMatchObject({
      code: "remote.fetch_failed",
      message: "The novel site returned an HTML page instead of a novel file.",
    });

    const oversized = create_client((url) => {
      if (url.pathname.endsWith("/file")) {
        return new Response(null, {
          status: 302,
          headers: { location: "/files-temp/web/x.txt" },
        });
      }
      if (url.pathname.startsWith("/files-temp/")) {
        return new Response("x", {
          status: 200,
          headers: { "content-type": "text/plain", "content-length": "70000000" },
        });
      }
      return json(WEB_METADATA);
    });
    await expect(oversized.client.download(WEB_REF)).rejects.toMatchObject({
      code: "remote.fetch_failed",
      message: "The novel site response exceeds the size limit.",
    });
  });

  it("响应形状不符合契约时归一为远端失败", async () => {
    const { client } = create_client(() => json({ titleJp: 1 }));
    await expect(client.read_metadata(WEB_REF)).rejects.toMatchObject({
      code: "remote.fetch_failed",
      diagnostic_context: { field: "novel.titleJp" },
    });
  });
});

describe("NoveliaClient 远程元数据", () => {
  it("完整读取网页目录，保留分隔项、中文标题与 epoch 秒", async () => {
    const { client, requests } = create_client(() =>
      json({
        titleJp: "作品",
        titleZh: "作品中文",
        authors: [
          { name: "作者", link: null },
          { name: "作者二", link: "https://example.com/author" },
        ],
        type: "连载中",
        attentions: ["R15"],
        keywords: ["奇幻"],
        points: 123,
        totalCharacters: 456,
        introductionJp: "序",
        introductionZh: "序中",
        toc: [
          { titleJp: "一", titleZh: "一中文", chapterId: "c1", createAt: 1710000000 },
          { titleJp: "分卷", titleZh: null, chapterId: null, createAt: null },
          { titleJp: "二", chapterId: "c2" },
        ],
      }),
    );

    const metadata = await client.read_web_metadata_full(WEB_REF);

    expect(metadata).toEqual({
      title_jp: "作品",
      title_zh: "作品中文",
      authors: [
        { name: "作者", link: null },
        { name: "作者二", link: "https://example.com/author" },
      ],
      type: "连载中",
      attentions: ["R15"],
      keywords: ["奇幻"],
      points: 123,
      total_characters: 456,
      introduction_jp: "序",
      introduction_zh: "序中",
      toc: [
        { title_jp: "一", title_zh: "一中文", chapter_id: "c1", create_at: 1710000000 },
        { title_jp: "分卷", title_zh: null, chapter_id: null, create_at: null },
        { title_jp: "二", title_zh: null, chapter_id: "c2", create_at: null },
      ],
    });
    expect(new URL(requests[0]?.url ?? "").pathname).toBe("/api/novel/kakuyomu/123");
    expect(requests[0]?.init.method).toBe("GET");
  });

  it("完整读取文库卷元数据，并与已上传卷文件分开返回", async () => {
    const { client } = create_client(() =>
      json({
        title: "文库作品",
        titleZh: "文库中文",
        cover: "https://example.com/cover",
        authors: ["作者"],
        artists: ["插画"],
        keywords: ["奇幻"],
        level: "一般向",
        introduction: "简介",
        volumes: [
          {
            asin: "B01",
            title: "第一卷",
            titleZh: "第一卷 中文",
            cover: "https://example.com/v1",
            coverHires: "https://example.com/v1h",
            publisher: "出版社",
            imprint: "文库",
            publishAt: 1710000000,
          },
          {
            asin: "B02",
            title: "第二卷",
            titleZh: null,
            cover: null,
            coverHires: null,
            publisher: null,
            imprint: null,
            publishAt: null,
          },
        ],
        volumeJp: [{ volumeId: "v1.epub", total: 12, baidu: 1, youdao: 2, gpt: 3, sakura: 4 }],
      }),
    );

    const metadata = await client.read_wenku_metadata_full(WENKU_REF);

    expect(metadata).toEqual({
      title: "文库作品",
      title_zh: "文库中文",
      cover: "https://example.com/cover",
      authors: ["作者"],
      artists: ["插画"],
      keywords: ["奇幻"],
      level: "一般向",
      introduction: "简介",
      volumes: [
        {
          asin: "B01",
          title: "第一卷",
          title_zh: "第一卷 中文",
          cover: "https://example.com/v1",
          cover_hires: "https://example.com/v1h",
          publisher: "出版社",
          imprint: "文库",
          publish_at: 1710000000,
        },
        {
          asin: "B02",
          title: "第二卷",
          title_zh: null,
          cover: null,
          cover_hires: null,
          publisher: null,
          imprint: null,
          publish_at: null,
        },
      ],
      volume_files: [
        {
          volume_id: "v1.epub",
          total: 12,
          baidu: 1,
          youdao: 2,
          gpt: 3,
          sakura: 4,
        },
      ],
    });
  });

  it("批量写入网页章节中文标题时只发送 toc 映射", async () => {
    const { client, requests } = create_client(() => json({}), "secret-token");

    await client.write_web_chapter_titles(WEB_REF, { 一: "一中文", 二: "二中文" });

    expect(new URL(requests[0]?.url ?? "").pathname).toBe(
      "/api/novel/kakuyomu/123/translate-v2/gpt/metadata",
    );
    expect(requests[0]?.init.method).toBe("POST");
    expect(JSON.parse(String(requests[0]?.init.body))).toEqual({
      toc: { 一: "一中文", 二: "二中文" },
    });
    const headers = requests[0]?.init.headers as Headers;
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("authorization")).toBe("Bearer secret-token");
  });

  it("章节标题写入缺少登录时在请求前失败", async () => {
    const { client, requests } = create_client(() => json({}));

    await expect(client.write_web_chapter_titles(WEB_REF, { 一: "一中文" })).rejects.toMatchObject({
      code: "remote.auth_missing",
    });
    expect(requests).toHaveLength(0);
  });

  it("全量写入网页元数据时发送完整 PUT 请求体并转换 createAt", async () => {
    const { client, requests } = create_client(() => json({}), "secret-token");

    await client.write_web_metadata(WEB_REF, {
      title_jp: "作品",
      title_zh: "作品中文",
      authors: [
        { name: "作者", link: null },
        { name: "作者二", link: "https://example.com/author" },
      ],
      type: "连载中",
      attentions: ["R15"],
      keywords: ["奇幻"],
      points: 123,
      total_characters: 456,
      introduction_jp: "序",
      introduction_zh: "序中",
      toc: [
        { title_jp: "一", title_zh: "一中文", chapter_id: "c1", create_at: 1710000000 },
        { title_jp: "分卷", title_zh: null, chapter_id: null, create_at: null },
        { title_jp: "二", title_zh: null, chapter_id: "c2", create_at: null },
      ],
    });

    expect(new URL(requests[0]?.url ?? "").pathname).toBe("/api/novel/kakuyomu/123");
    expect(requests[0]?.init.method).toBe("PUT");
    expect(JSON.parse(String(requests[0]?.init.body))).toEqual({
      title: "作品",
      authors: [
        { name: "作者", link: null },
        { name: "作者二", link: "https://example.com/author" },
      ],
      type: "连载中",
      attentions: ["R15"],
      keywords: ["奇幻"],
      points: 123,
      totalCharacters: 456,
      introduction: "序",
      toc: [
        { title: "一", chapterId: "c1", createAt: "2024-03-09T16:00:00.000Z" },
        { title: "分卷", chapterId: null },
        { title: "二", chapterId: "c2" },
      ],
    });
    const headers = requests[0]?.init.headers as Headers;
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("authorization")).toBe("Bearer secret-token");
  });

  it("全量写入文库元数据时保留卷字段与顺序", async () => {
    const { client, requests } = create_client(() => json({}), "secret-token");

    await client.write_wenku_metadata(WENKU_REF, {
      title: "文库作品",
      title_zh: "文库中文",
      cover: "https://example.com/cover",
      authors: ["作者"],
      artists: ["插画"],
      keywords: ["奇幻"],
      level: "一般向",
      introduction: "简介",
      volumes: [
        {
          asin: "B02",
          title: "第二卷",
          title_zh: null,
          cover: "https://example.com/v2",
          cover_hires: null,
          publisher: null,
          imprint: null,
          publish_at: null,
        },
        {
          asin: "B01",
          title: "第一卷",
          title_zh: "第一卷 中文",
          cover: "https://example.com/v1",
          cover_hires: "https://example.com/v1h",
          publisher: "出版社",
          imprint: "文库",
          publish_at: 1710000000,
        },
      ],
      volume_files: [],
    });

    expect(new URL(requests[0]?.url ?? "").pathname).toBe("/api/wenku/abc");
    expect(requests[0]?.init.method).toBe("PUT");
    expect(JSON.parse(String(requests[0]?.init.body))).toEqual({
      title: "文库作品",
      titleZh: "文库中文",
      cover: "https://example.com/cover",
      authors: ["作者"],
      artists: ["插画"],
      level: "一般向",
      introduction: "简介",
      keywords: ["奇幻"],
      volumes: [
        {
          asin: "B02",
          title: "第二卷",
          titleZh: null,
          cover: "https://example.com/v2",
          coverHires: null,
          publisher: null,
          imprint: null,
          publishAt: null,
        },
        {
          asin: "B01",
          title: "第一卷",
          titleZh: "第一卷 中文",
          cover: "https://example.com/v1",
          coverHires: "https://example.com/v1h",
          publisher: "出版社",
          imprint: "文库",
          publishAt: 1710000000,
        },
      ],
    });
  });

  it("文库卷缺少 asin 时归一为远端形状失败", async () => {
    const { client } = create_client(() =>
      json({
        title: "文库作品",
        titleZh: "",
        volumes: [{ title: "第一卷", cover: "https://example.com/v1" }],
        volumeJp: [],
      }),
    );

    await expect(client.read_wenku_metadata_full(WENKU_REF)).rejects.toMatchObject({
      code: "remote.fetch_failed",
      diagnostic_context: { field: "wenku.volumes[0].asin" },
    });
  });
});

describe("NoveliaClient 工作区", () => {
  const WORKSPACE = {
    titleJp: "作品",
    titleZh: "作品中文",
    introductionJp: "",
    introductionZh: null,
    glossaryUuid: "g1",
    glossary: { 术: "語" },
    toc: [
      { chapterId: "c1", titleJp: "一", glossaryUuid: null },
      { chapterId: null, titleJp: "分卷", glossaryUuid: null },
      { chapterId: "c2", titleJp: "二", glossaryUuid: "no glossary" },
    ],
  };

  it("读取工作区目录并跳过无章节的分隔项", async () => {
    const { client } = create_client(() => json(WORKSPACE), "token");
    const workspace = await client.read_workspace(WEB_REF);

    expect(workspace).toMatchObject({
      glossary_id: "g1",
      glossary: { 术: "語" },
      chapters: [
        { chapter_id: "c1", volume_id: null, title: "一", translated: false },
        { chapter_id: "c2", volume_id: null, title: "二", translated: true },
      ],
    });
  });

  it("工作区缺少 token 时在请求前失败", async () => {
    const { client, requests } = create_client(() => json(WORKSPACE));
    await expect(client.read_workspace(WEB_REF)).rejects.toMatchObject({
      code: "remote.auth_missing",
    });
    expect(requests).toHaveLength(0);
  });

  it("网页章节任务使用 POST 与 sync 参数", async () => {
    const { client, requests } = create_client(
      () =>
        json({
          paragraphJp: ["a"],
          oldParagraphZh: ["A"],
          glossaryId: "g1",
          glossary: {},
          oldGlossaryId: null,
          oldGlossary: {},
        }),
      "token",
    );
    const task = await client.read_chapter_task(
      WEB_REF,
      { chapter_id: "c1", volume_id: null, title: "一", translated: false },
      { sync: true },
    );

    expect(task).toMatchObject({ paragraph_jp: ["a"], old_paragraph_zh: ["A"] });
    expect(requests[0]?.init.method).toBe("POST");
    expect(new URL(requests[0]?.url ?? "").searchParams.get("sync")).toBe("true");
  });

  it("上传译文并在限流后重试", async () => {
    let attempts = 0;
    const { client, requests } = create_client((url) => {
      if (url.pathname.includes("/chapter/c1")) {
        attempts += 1;
        if (attempts === 1) {
          return new Response(JSON.stringify({ message: "busy" }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "0" },
          });
        }
        return json({ jp: 1, zh: 1 });
      }
      return json({});
    }, "token");

    await client.write_chapter_translation(
      WEB_REF,
      { chapter_id: "c1", volume_id: null, title: "一", translated: false },
      { glossary_id: "g1", paragraphs_zh: ["A"] },
    );

    expect(attempts).toBe(2);
    expect(new URL(requests[0]?.url ?? "").pathname).toBe(
      "/api/novel/kakuyomu/123/translate-v2/gpt/chapter/c1",
    );
    expect(JSON.parse(String(requests[0]?.init.body))).toEqual({
      glossaryId: "g1",
      paragraphsZh: ["A"],
    });
  });

  it("参数错误不重试", async () => {
    let attempts = 0;
    const { client } = create_client(() => {
      attempts += 1;
      return json({ message: "术语表失效" }, 400);
    }, "token");

    await expect(
      client.write_chapter_translation(
        WEB_REF,
        { chapter_id: "c1", volume_id: null, title: "一", translated: false },
        { glossary_id: "stale", paragraphs_zh: ["A"] },
      ),
    ).rejects.toBeInstanceOf(AppError);
    expect(attempts).toBe(1);
  });
});

describe("NoveliaClient 文库", () => {
  const METADATA = {
    title: "文库作品",
    titleZh: "文库中文",
    introduction: "简介",
    glossary: { 术: "語" },
    volumes: [{ title: "第一卷" }],
    volumeJp: [{ volumeId: "v1.txt", total: 2 }],
  };
  const VOLUME_TOC = {
    glossaryId: "g1",
    toc: [
      { chapterId: "001.txt", glossaryId: null },
      { chapterId: "002.txt", glossaryId: "g1" },
    ],
  };

  it("按分卷目录逐章拼装整本单文件", async () => {
    const { client, requests } = create_client((url) => {
      if (url.pathname === "/api/wenku/abc") return json(METADATA);
      if (url.pathname.endsWith("/translate-v2/gpt/v1.txt")) return json(VOLUME_TOC);
      if (url.pathname.endsWith("/chapter-task/001.txt")) {
        return json({ paragraphJp: ["甲", "", "乙"] });
      }
      if (url.pathname.endsWith("/chapter-task/002.txt")) {
        return json({ paragraphJp: ["丙"] });
      }
      return json({}, 404);
    }, "token");

    const download = await client.download(WENKU_REF);

    expect(download.chapter_count).toBe(2);
    expect(download.filename).toBe("文库中文.txt");
    expect(download.text).toContain("# 第一卷 001.txt");
    expect(download.text).toContain("# 第一卷 002.txt");
    expect(download.text).toContain("甲");
    expect(download.text).toContain("简介");
    expect(requests).toHaveLength(4);
  });

  it("文库章节任务同时还原旧译行号并过滤缺失标记", async () => {
    const { client } = create_client((url) => {
      if (url.pathname === "/api/wenku/abc") return json(METADATA);
      if (url.pathname.endsWith("/translate-v2/gpt/v1.txt")) return json(VOLUME_TOC);
      if (url.pathname.endsWith("/chapter-task/001.txt")) {
        return json({ paragraphJp: ["甲", "", "乙"], oldParagraphZh: ["A", "gpt翻译缺失。", "B"] });
      }
      if (url.pathname.endsWith("/chapter-task/002.txt")) {
        return json({ paragraphJp: ["丙"], oldParagraphZh: ["该章节缺失。"] });
      }
      return json({}, 404);
    }, "token");

    const download = await client.download(WENKU_REF, undefined, { translations: true });

    expect(download.translations).toEqual(
      new Map([
        [9, "A"],
        [11, "B"],
      ]),
    );
  });

  it("文库章节任务走 GET 卷任务路径且缺失 volume 时拒绝", async () => {
    const { client, requests } = create_client(() => json({ paragraphJp: ["甲"] }), "token");
    const task = await client.read_chapter_task(
      WENKU_REF,
      { chapter_id: "001.txt", volume_id: "v1.txt", title: "第一卷 001.txt", translated: false },
      { sync: true },
    );

    expect(task).toMatchObject({ paragraph_jp: ["甲"] });
    expect(requests[0]?.init.method).toBe("GET"); // 站点契约：文库章节任务是 GET
    expect(new URL(requests[0]?.url ?? "").pathname).toBe(
      "/api/wenku/abc/translate-v2/gpt/v1.txt/chapter-task/001.txt",
    );
    expect(new URL(requests[0]?.url ?? "").searchParams.size).toBe(0);

    await expect(
      client.read_chapter_task(
        WENKU_REF,
        { chapter_id: "001.txt", volume_id: null, title: "第一卷 001.txt", translated: false },
        { sync: true },
      ),
    ).rejects.toMatchObject({ code: "remote.fetch_failed" });
  });

  it("文库上传把 chapter-task 路径替换为 chapter", async () => {
    const { client, requests } = create_client(() => json({ jp: 1, zh: 1 }), "token");
    await client.write_chapter_translation(
      WENKU_REF,
      { chapter_id: "001.txt", volume_id: "v1.txt", title: "第一卷 001.txt", translated: false },
      { glossary_id: "g1", paragraphs_zh: ["A"] },
    );

    expect(new URL(requests[0]?.url ?? "").pathname).toBe(
      "/api/wenku/abc/translate-v2/gpt/v1.txt/chapter/001.txt",
    );
    expect(JSON.parse(String(requests[0]?.init.body))).toEqual({
      glossaryId: "g1",
      paragraphsZh: ["A"],
    });
  });

  it("必需鉴权请求原样携带凭据 Cookie 头", async () => {
    const { client, requests } = create_client(
      () => json({ paragraphJp: ["甲"] }),
      "token",
      "sid=abc; theme=dark",
    );
    await client.read_chapter_task(
      WENKU_REF,
      { chapter_id: "001.txt", volume_id: "v1.txt", title: "第一卷 001.txt", translated: false },
      { sync: false },
    );

    const headers = requests[0]?.init.headers as Headers;
    expect(headers.get("cookie")).toBe("sid=abc; theme=dark");
    expect(headers.get("authorization")).toBe("Bearer token");
  });

  it("工作区读取目录时不下载章节正文", async () => {
    const { client, requests } = create_client((url) => {
      if (url.pathname === "/api/wenku/abc") return json(METADATA);
      return json(VOLUME_TOC);
    }, "token");

    const workspace = await client.read_workspace(WENKU_REF);

    expect(workspace.chapters).toEqual([
      {
        chapter_id: "001.txt",
        volume_id: "v1.txt",
        title: "第一卷 001.txt",
        translated: false,
      },
      {
        chapter_id: "002.txt",
        volume_id: "v1.txt",
        title: "第一卷 002.txt",
        translated: true,
      },
    ]);
    expect(workspace).toMatchObject({ glossary_id: "g1", glossary: { 术: "語" } });
    expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
      "/api/wenku/abc",
      "/api/wenku/abc/translate-v2/gpt/v1.txt",
    ]);
  });
});
