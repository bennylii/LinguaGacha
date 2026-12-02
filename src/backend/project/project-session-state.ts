import * as AppErrors from "../../shared/error";

export type ProjectSessionSnapshot = {
  loaded: boolean;
  projectPath: string;
  temporary: boolean;
};

export type ProjectSessionChange = ProjectSessionSnapshot & {
  sessionRevision: number;
};

export type ProjectSessionChangeListener = (
  change: Readonly<ProjectSessionChange>,
) => void | Promise<void>;

/**
 * 当前 loaded 工程身份的唯一内存所有者；GUI / CLI / BatchTranslationRuntime 共用同一会话世代。
 */
export class ProjectSessionState {
  private project_path = "";

  private loaded = false;

  private temporary = false; // 未转正的临时工程仅驻留在当前实例临时目录，不写入最近列表或跨窗口登记

  private session_revision = 0; // 每次 load/clear 都推进，订阅者据此切断旧工程运行态

  private suspended_read_path: string | null = null; // 文件收尾期间按路径暂停读取，对外仍保留工程所有权。

  private readonly change_listeners = new Set<ProjectSessionChangeListener>();

  /**
   * 成功加载或新建工程后更新会话，失败响应不得改写状态。
   */
  public async mark_loaded(project_path: string, options?: { temporary?: boolean }): Promise<void> {
    const normalized_path = project_path.trim();
    this.suspended_read_path = null;
    this.project_path = normalized_path;
    this.loaded = normalized_path !== "";
    this.temporary = this.loaded && options?.temporary === true;
    this.session_revision += 1;
    await this.publish_change();
  }

  /**
   * 卸载成功后清空公开会话状态。
   */
  public async clear(): Promise<void> {
    this.suspended_read_path = null;
    this.project_path = "";
    this.loaded = false;
    this.temporary = false;
    this.session_revision += 1;
    await this.publish_change();
  }

  /**
   * 会话身份订阅只承载 load/clear 边界，取消函数移除当前订阅者。
   */
  public subscribe_change(listener: ProjectSessionChangeListener): () => void {
    this.change_listeners.add(listener);
    return () => {
      this.change_listeners.delete(listener);
    };
  }

  /**
   * 返回不可变快照，避免调用方共享可变状态引用。
   */
  public snapshot(): ProjectSessionSnapshot {
    return {
      loaded: this.loaded,
      projectPath: this.loaded ? this.project_path : "",
      temporary: this.loaded && this.temporary,
    };
  }

  /**
   * 返回当前 loaded 工程的唯一写入目标，避免空路径意外创建 SQLite 文件。
   */
  public require_loaded_project_path(): string {
    return this.require_loaded_project_session().projectPath;
  }

  /**
   * 同时返回工程身份与会话世代；跨卸载重开的缓存必须以世代区分同路径旧数据。
   */
  public require_loaded_project_session(): {
    projectPath: string;
    sessionRevision: number;
    temporary: boolean;
  } {
    if (!this.loaded || this.project_path === "") {
      throw new AppErrors.AppError("project.not_loaded");
    }
    return {
      projectPath: this.project_path,
      sessionRevision: this.session_revision,
      temporary: this.temporary,
    };
  }

  /** 在生命周期写租约内暂停目标工程统计读取；收尾失败时恢复原路径读取，不阻塞新工程发布。 */
  public suspend_session_reads(project_path: string): () => void {
    const normalized_path = project_path.trim();
    this.suspended_read_path = normalized_path;
    return () => {
      if (this.suspended_read_path === normalized_path) {
        this.suspended_read_path = null;
      }
    };
  }

  /** 跨读取步骤核对当前世代，也拒绝仍持有文件所有权但正在收尾的会话。 */
  public can_read_current_session(project_path: string, session_revision: number): boolean {
    const normalized_path = project_path.trim();
    return (
      this.loaded &&
      normalized_path !== "" &&
      this.suspended_read_path !== normalized_path &&
      this.project_path === normalized_path &&
      this.session_revision === session_revision
    );
  }

  /** 异步读取步骤之间复核会话世代与暂停态，防止收尾期间或换工程后重开旧库。 */
  public assert_can_read_current_session(
    project_path: string,
    session_revision: number,
    operation?: string,
  ): void {
    if (this.can_read_current_session(project_path, session_revision)) {
      return;
    }
    throw new AppErrors.AppError("runtime.cancelled", {
      diagnostic_context: {
        reason: "project_session_changed",
        ...(operation === undefined ? {} : { operation }),
      },
    });
  }

  /**
   * 生命周期调用方等待所有订阅者落稳，避免 HTTP 成功早于新会话运行态发布。
   */
  private async publish_change(): Promise<void> {
    const change: ProjectSessionChange = {
      ...this.snapshot(),
      sessionRevision: this.session_revision,
    };
    const results = await Promise.allSettled(
      Array.from(this.change_listeners, (listener) =>
        Promise.resolve().then(async () => await listener(change)),
      ),
    );
    const errors = results
      .filter((result): result is PromiseRejectedResult => result.status === "rejected")
      .map((result) => result.reason);
    if (errors.length > 0) {
      throw new AggregateError(errors, "Failed to publish project session changes.");
    }
  }
}
