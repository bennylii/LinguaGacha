import { setImmediate } from "node:timers/promises";

import { describe, expect, it } from "vitest";

import {
  add_project_translation_status_count,
  create_project_translation_status_counts,
} from "../../shared/project-translation-stats";
import type { ProjectStatusCountsSnapshot } from "../database/project-status-counts";
import {
  ProjectStatusCountsCache,
  type ProjectStatusCountsReader,
} from "./project-status-counts-cache";

type PendingRequest = {
  project_path: string;
  resolve: (snapshot: ProjectStatusCountsSnapshot) => void;
};

describe("ProjectStatusCountsCache", () => {
  it("同一会话与 revision 的并发读取合并为一次扫描", async () => {
    const { reader, requests } = create_reader();
    const cache = new ProjectStatusCountsCache(reader);

    const first = cache.read("E:/demo.lg", 1, 1);
    const second = cache.read("E:/demo.lg", 1, 1);
    expect(requests).toHaveLength(1);

    requests[0]!.resolve(snapshot(1, "PROCESSED"));
    const [first_counts, second_counts] = await Promise.all([first, second]);
    expect(first_counts.counts).toBe(second_counts.counts);
    expect(first_counts.revision).toBe(1);
    expect(first_counts.counts.get("book.txt")?.completed_count).toBe(1);

    await cache.read("E:/demo.lg", 1, 1);
    expect(requests).toHaveLength(1);
  });

  it("revision 前进后重新读取，并允许旧请求复用较新缓存", async () => {
    const { reader, requests } = create_reader();
    const cache = new ProjectStatusCountsCache(reader);

    const first = cache.read("E:/demo.lg", 1, 1);
    requests[0]!.resolve(snapshot(1, "NONE"));
    expect((await first).counts.get("book.txt")?.pending_count).toBe(1);

    const second = cache.read("E:/demo.lg", 1, 2);
    expect(requests).toHaveLength(2);
    requests[1]!.resolve(snapshot(2, "PROCESSED"));
    expect((await second).counts.get("book.txt")?.completed_count).toBe(1);

    const stale = await cache.read("E:/demo.lg", 1, 1);
    expect(stale.revision).toBe(2);
    expect(stale.counts.get("book.txt")?.completed_count).toBe(1);
    expect(requests).toHaveLength(2);
  });

  it("返回合并到的过期读取，由调用方再次读取取得新 revision", async () => {
    const { reader, requests } = create_reader();
    const cache = new ProjectStatusCountsCache(reader);

    const joined = cache.read("E:/demo.lg", 1, 2);
    expect(requests).toHaveLength(1);
    requests[0]!.resolve(snapshot(1, "NONE"));

    const stale = await joined;
    expect(stale.revision).toBe(1);
    const current = cache.read("E:/demo.lg", 1, 2);
    await setImmediate();
    expect(requests).toHaveLength(2);
    requests[1]!.resolve(snapshot(2, "PROCESSED"));

    expect((await current).counts.get("book.txt")?.completed_count).toBe(1);
  });

  it("四个等待方共享一次过期读取，也共享紧随其后的补扫", async () => {
    const { reader, requests } = create_reader();
    const cache = new ProjectStatusCountsCache(reader);

    const waiters = Array.from({ length: 4 }, async () => {
      let read = await cache.read("E:/demo.lg", 1, 2);
      while (read.revision < 2) {
        read = await cache.read("E:/demo.lg", 1, 2);
      }
      return read;
    });
    expect(requests).toHaveLength(1);
    requests[0]!.resolve(snapshot(1, "NONE"));

    await setImmediate();
    expect(requests).toHaveLength(2);
    requests[1]!.resolve(snapshot(2, "PROCESSED"));

    const results = await Promise.all(waiters);
    expect(results.map((result) => result.revision)).toEqual([2, 2, 2, 2]);
    expect(results[0]!.counts).toBe(results[1]!.counts);
    expect(requests).toHaveLength(2);
  });

  it("工程切换不沿用上一工程的缓存", async () => {
    const { reader, requests } = create_reader();
    const cache = new ProjectStatusCountsCache(reader);

    const first = cache.read("E:/one.lg", 1, 1);
    requests[0]!.resolve(snapshot(1, "PROCESSED"));
    await first;

    const second = cache.read("E:/two.lg", 1, 1);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.project_path).toBe("E:/two.lg");
    requests[1]!.resolve(snapshot(1, "NONE"));
    expect((await second).counts.get("book.txt")?.pending_count).toBe(1);
  });

  it("同路径新会话不复用旧会话结果，旧会话迟到结果不回填", async () => {
    const { reader, requests } = create_reader();
    const cache = new ProjectStatusCountsCache(reader);

    const old_session = cache.read("E:/demo.lg", 1, 1);
    expect(requests).toHaveLength(1);

    const new_session = cache.read("E:/demo.lg", 2, 1);
    expect(requests).toHaveLength(2);

    // 旧会话先回包，但仍不能覆盖新会话缓存。
    requests[0]!.resolve(snapshot(1, "PROCESSED"));
    await old_session;
    requests[1]!.resolve(snapshot(1, "NONE"));
    expect((await new_session).counts.get("book.txt")?.pending_count).toBe(1);

    const current = await cache.read("E:/demo.lg", 2, 1);
    expect(requests).toHaveLength(2);
    expect(current.counts.get("book.txt")?.pending_count).toBe(1);
  });
});

function create_reader(): {
  reader: ProjectStatusCountsReader;
  requests: PendingRequest[];
} {
  const requests: PendingRequest[] = [];
  return {
    requests,
    reader: {
      read(project_path: string): Promise<ProjectStatusCountsSnapshot> {
        return new Promise((resolve) => {
          requests.push({ project_path, resolve });
        });
      },
    },
  };
}

function snapshot(revision: number, status: "NONE" | "PROCESSED"): ProjectStatusCountsSnapshot {
  const counts = create_project_translation_status_counts();
  add_project_translation_status_count(counts, status);
  return { revision, counts: [["book.txt", counts]] };
}
