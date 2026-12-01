import * as AppErrors from "../../shared/error";
import type { ProjectTranslationStatusCounts } from "../../shared/project-translation-stats";
import type { ProjectStatusCountsSnapshot } from "../database/project-status-counts";
import type { ProjectSessionChange } from "./project-session-state";

/** 状态计数读取口；生产实现把聚合放到独立只读 worker。 */
export interface ProjectStatusCountsReader {
  read(project_path: string, signal?: AbortSignal): Promise<ProjectStatusCountsSnapshot>;
}

type CachedStatusCounts = ProjectStatusCountsRead & {
  project_path: string;
  session_revision: number;
};

/** 状态计数读取结果；`revision` 是计数实际对应的 `items` 修订。 */
export type ProjectStatusCountsRead = Readonly<{
  revision: number;
  counts: ReadonlyMap<string, ProjectTranslationStatusCounts>;
}>;

type InFlightStatusCountsRead = {
  project_path: string;
  session_revision: number;
  controller: AbortController;
  promise: Promise<CachedStatusCounts>;
};

/**
 * 工作台与工程统计共享的状态计数缓存。
 *
 * 以工程路径、会话世代和 `items` section revision 判断复用；同一工程的并发未命中
 * 合并为一次读取。首次读取由读取口在独立只读连接中完成，提交后的相同 revision
 * 请求不再扫描全表。读取结果可能早于请求 revision，由调用方有界重试，
 * 缓存层不自行补扫。旧会话的迟到结果不会回填当前工程缓存。
 */
export class ProjectStatusCountsCache {
  private cached: CachedStatusCounts | null = null;
  private in_flight: InFlightStatusCountsRead | null = null;
  private latest_session_revision = 0; // 会话换代后阻止旧世代继续派发扫描。
  private readonly dispatched = new Map<Promise<unknown>, Promise<void>>(); // 已派发扫描的资源屏障。

  public constructor(private readonly reader: ProjectStatusCountsReader) {}

  /**
   * 会话换代后旧结果不得复用，尚未派发的读取按取消结束；卸载等待已派发扫描释放文件句柄。
   */
  public async handle_session_change(change: ProjectSessionChange): Promise<void> {
    this.latest_session_revision = Math.max(this.latest_session_revision, change.sessionRevision);
    if (this.cached !== null && this.cached.session_revision < this.latest_session_revision) {
      this.cached = null;
    }
    if (this.in_flight !== null && this.in_flight.session_revision < this.latest_session_revision) {
      this.in_flight.controller.abort();
      this.in_flight = null;
    }
    // 工程切换只需隔离迟到结果；只有卸载必须等旧扫描关闭独立连接后才释放工程所有权。
    if (!change.loaded) await this.settle();
  }

  /** 等待全部已派发扫描结算；扫描自身在 finally 中关闭连接。 */
  public async settle(): Promise<void> {
    await Promise.allSettled(this.dispatched.values());
  }

  /** 主动释放工程所有权前取消尚未派发的读取，并等待已派发扫描释放连接。 */
  public async release(): Promise<void> {
    this.in_flight?.controller.abort();
    this.in_flight = null;
    await this.settle();
  }

  /**
   * 命中足够新的缓存时直接复用；否则加入或发起一次读取。
   * 返回计数可能早于 `minimum_revision`，调用方必须检查 `revision` 后再发布。
   */
  public async read(
    project_path: string,
    session_revision: number,
    minimum_revision: number,
  ): Promise<ProjectStatusCountsRead> {
    if (session_revision < this.latest_session_revision) {
      throw new AppErrors.AppError("runtime.cancelled", {
        diagnostic_context: { reason: "project_session_changed" },
      });
    }
    const cached = this.cached;
    if (
      cached !== null &&
      cached.project_path === project_path &&
      cached.session_revision === session_revision &&
      cached.revision >= minimum_revision
    ) {
      return cached;
    }
    return await this.join_or_start(project_path, session_revision);
  }

  private join_or_start(
    project_path: string,
    session_revision: number,
  ): Promise<CachedStatusCounts> {
    const pending = this.in_flight;
    if (
      pending !== null &&
      pending.project_path === project_path &&
      pending.session_revision === session_revision
    ) {
      return pending.promise;
    }
    return this.start(project_path, session_revision);
  }

  private start(project_path: string, session_revision: number): Promise<CachedStatusCounts> {
    let entry!: InFlightStatusCountsRead;
    const controller = new AbortController();
    const promise = this.run_read(project_path, session_revision, controller.signal);
    entry = { project_path, session_revision, controller, promise };
    this.in_flight = entry;
    const settle = (): void => {
      if (this.in_flight === entry) this.in_flight = null;
    };
    promise.then(settle, settle);
    return promise;
  }

  /** 派发与资源结算分离：卸载只等待真实扫描关闭连接，不等待已取消调用方的包装 Promise。 */
  private run_read(
    project_path: string,
    session_revision: number,
    signal: AbortSignal,
  ): Promise<CachedStatusCounts> {
    const dispatched = this.reader.read(project_path, signal);
    const released = dispatched.then(
      () => undefined,
      () => undefined,
    );
    this.dispatched.set(dispatched, released);
    const forget = (): void => {
      this.dispatched.delete(dispatched);
    };
    released.then(forget, forget);
    const loaded = dispatched.then((snapshot): CachedStatusCounts => {
      if (session_revision < this.latest_session_revision || signal.aborted) {
        throw new AppErrors.AppError("runtime.cancelled", {
          diagnostic_context: { reason: "project_session_changed" },
        });
      }
      return {
        project_path,
        session_revision,
        revision: snapshot.revision,
        counts: new Map(snapshot.counts),
      };
    });
    // 只有仍在途且属于当前世代的读取才能回填；迟到结果只完成自己的调用方。
    loaded.then(
      (entry) => {
        if (
          this.in_flight?.promise === loaded &&
          session_revision >= this.latest_session_revision
        ) {
          this.cached = entry;
        }
      },
      () => undefined,
    );
    return loaded;
  }
}
