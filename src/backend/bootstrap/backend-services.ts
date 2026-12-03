import { GameDirectoryOperations } from "../file/shared/game/game-directory-operations";
import { configure_python_parser } from "../file/renpy/python-syntax";
import { GamePrepareWorker } from "../file/shared/game/prepare-worker";
import { GameFontService } from "../file/game-font-service";
import { configure_rgss_parser } from "../file/rpgmaker-rgss/ruby";
import { configure_javascript_parser } from "../file/shared/javascript";
import type { SettingsUpdateResponse } from "../../shared/settings";
import { ProofreadingPagePreview } from "../proofreading/proofreading-page-preview";
import { resolve_workspace_runtime_entry } from "../../native/workspace-runtime";
import { pathToFileURL } from "node:url";
import { PDFWorker } from "../file/pdf/pdf-worker";
import type { PDFHost } from "../../shared/pdf";
import type { RemoteAuthHost } from "../../shared/remote-auth-host";
import { AppMetadataService } from "../app/app-metadata-service";
import { AppPathService } from "../app/app-path-service";
import { AppSettingsCommandService } from "../app/app-settings-command-service";
import { AppSettingService } from "../app/app-setting-service";
import { CacheManager } from "../cache/cache-manager";
import { ProjectDatabase } from "../database/database-operations";
import { BatchTranslationRunner } from "../batch-translation/core/batch-translation-runner";
import { PlanningWorkerPool } from "../batch-translation/planning/planning-worker-pool";
import { TranslationPlanner } from "../batch-translation/planning/translation-planner";
import { BatchTranslationProjectStore } from "../batch-translation/batch-translation-project-store";
import { BatchTranslationRuntime } from "../batch-translation/batch-translation-runtime";
import { BatchTranslationService } from "../batch-translation/batch-translation-service";
import { TranslationWorkerPool } from "../batch-translation/work-unit/translation-worker-pool";
import {
  TranslationFileGenerationService,
  type OutputFolderOpener,
} from "../file/translation-file-generation-service";
import { LogManager } from "../log/log-manager";
import { LLMClient } from "../llm/llm-client";
import { PiModelCatalog } from "../llm/pi-model-catalog";
import { ModelService } from "../model/model-service";
import { ChatGPTAuthService } from "../auth/chatgpt-auth-service";
import { AcpService } from "../acp/acp-service";
import { ProjectContentService } from "../project/project-content-service";
import { ProjectKnowledgeService } from "../project/project-knowledge-service";
import { adapt_project_change } from "../project/project-write-event-adapter";
import {
  ProjectDataReader,
  build_section_revisions_from_meta,
} from "../project/project-data-reader";
import { RuntimeOperationGate } from "../runtime-operation-gate";
import { ProjectLifecycleService } from "../project/project-lifecycle-service";
import { ProjectSessionState } from "../project/project-session-state";
import { ProjectSummaryService } from "../project/project-summary-service";
import { ProjectTranslationTransferService } from "../project/project-translation-transfer-service";
import { ProjectWriteStore } from "../project/project-write-store";
import { ProofreadingQueryService } from "../proofreading/proofreading-query-service";
import { ProofreadingService } from "../proofreading/proofreading-service";
import { QualityPromptService } from "../quality/quality-prompt-service";
import { QualityRuleService } from "../quality/quality-rule-service";
import { QualityStatisticsService } from "../quality/quality-statistics-service";
import { ComputeWorkerClient } from "../worker/compute-worker-client";
import { ProjectStatusCountsWorkerClient } from "../worker/project-status-counts-worker-client";
import type { BackendWorkerExecution } from "../worker/worker-execution";
import { NoveliaAuthBridge } from "../remote/novelia-auth-bridge";
import { NoveliaClient } from "../remote/novelia-client";
import { NoveliaCredentialStore } from "../remote/novelia-credential-store";
import { NovelSourceService } from "../remote/novel-source-service";
import { RemoteAuthService } from "../remote/remote-auth-service";
import { RemoteChapterService } from "../remote/remote-chapter-service";
import { RemoteMetadataService } from "../remote/remote-metadata-service";
import { RemoteSnapshotStore } from "../remote/remote-snapshot-store";
import { RemoteWorkspaceSubmissionService } from "../remote/workspace-submission-service";
import { ProjectFileLock } from "../project/project-file-lock";
import { InstanceRegistryService } from "../app/instance-registry-service";
import type { JsonRecord } from "../../domain/json";
import { PROJECT_CHANGE_EVENT_TOPIC } from "../../shared/project-event";
import { REMOTE_AUTH_SNAPSHOT_EVENT_TOPIC } from "../../shared/remote-auth-host";
import { MODEL_CATALOG_UPDATED_EVENT_TOPIC } from "../../shared/model-catalog";
import {
  RUNTIME_ACTIVITY_EVENT_TOPIC,
  type RuntimeActivitySnapshot,
} from "../../shared/runtime-activity";

const BATCH_TRANSLATION_SNAPSHOT_EVENT_TOPIC = "batch_translation.snapshot_changed";

export interface BackendServicesOptions {
  pdfHost?: PDFHost | undefined;
  workspaceRuntimeDirectory?: string; // 入口注入包含 MuPDF 与 PDF worker 的运行目录

  paths: AppPathService; // 启动阶段解析出的应用根与数据根权威
  metadata: AppMetadataService; // 只读应用版本和 User-Agent，不参与运行态写入
  appSettingService: AppSettingService; // 配置文件唯一读写入口
  database: ProjectDatabase; // 由 Bootstrap 持有并负责关闭，服务层只组合业务能力
  logManager: LogManager; // Backend 内部日志和任务日志的唯一汇聚点
  publishEvent: (topic: string, payload: JsonRecord) => void; // 公开事件的传输方式归入口层选择。
  openOutputFolder: OutputFolderOpener; // GUI 专用副作用，CLI 注入空实现
  focusWindow?: (() => Promise<void>) | undefined; // GUI 宿主窗口聚焦；CLI 缺席
  openProjectWindow?: ((project_path: string) => Promise<void>) | undefined; // 新进程窗口入口
  openNewProjectWindow?: (() => Promise<void>) | undefined; // 新进程空窗口入口，用于隔离当前窗口的运行租约
  remoteAuthHost?: RemoteAuthHost | undefined; // 内嵌登录窗口与续期；CLI 缺席时登录拒绝、刷新停用
  instanceTempDir?: string; // 当前进程独占的临时工程子目录；未指定时退回 userdata/temp
  workerExecution: BackendWorkerExecution; // 入口层注入的 Backend worker 执行配置
  noveliaFetch?: typeof globalThis.fetch; // 允许跟随 302 的专用 transport；测试可省略
}

/** GUI 扩展与共享业务服务必须引用同一组状态拥有者。 */
export interface BackendServiceState {
  session: ProjectSessionState;
  runtimeGate: RuntimeOperationGate;
  cache: CacheManager;
  writes: ProjectWriteStore;
}

export interface BackendAppServices {
  paths: AppPathService;
  metadata: AppMetadataService;
  settings: AppSettingService;
  updateSettings: (request: JsonRecord) => Promise<SettingsUpdateResponse>; // 设置命令统一编排工程同步与补偿
}

export interface BackendRuntimeServices {
  getSnapshot: () => { runtime: RuntimeActivitySnapshot }; // API 不接触 gate lease
}

export interface BackendProjectServices {
  lifecycle: ProjectLifecycleService;
  readManifest: () => Promise<JsonRecord>;

  summary: ProjectSummaryService;
  content: ProjectContentService;
  knowledge: ProjectKnowledgeService;
  translationTransfer: ProjectTranslationTransferService;
}

export interface BackendProofreadingServices {
  preview: ProofreadingPagePreview;
  query: ProofreadingQueryService;
  commands: ProofreadingService;
}

export interface BackendQualityServices {
  rules: QualityRuleService;
  prompts: QualityPromptService;
  statistics: QualityStatisticsService;
}

export interface BackendFileServices {
  translationGeneration: TranslationFileGenerationService;
  gameFont: GameFontService;
}

export interface BackendRemoteServices {
  auth: RemoteAuthService;
  sources: NovelSourceService;
  chapters: RemoteChapterService;
  metadata: RemoteMetadataService;
  workspace: RemoteWorkspaceSubmissionService;
  snapshots: RemoteSnapshotStore;
  projectLock: ProjectFileLock;
}

/**
 * GUI 与 CLI 共用此组合根装配业务服务及其状态拥有者。
 */
export class BackendServices {
  public readonly acp: AcpService; // GUI、CLI 和 Agent 共用的本机 Antigravity ACP 生命周期。
  public readonly modelAuth: ChatGPTAuthService; // GUI、CLI 和 Agent 共用账户生命周期。
  public readonly modelCatalog: PiModelCatalog; // GUI 与 CLI 共用的模型能力事实。
  private catalog_check: Promise<void> | null = null; // 唯一启动守卫，关闭时等待已取消的检查收束。
  private readonly publish_event: BackendServicesOptions["publishEvent"]; // 目录应用完成后才通知消费方。
  private readonly app_setting_service: AppSettingService; // 引用 Bootstrap 提供的唯一设置服务
  private readonly cache_manager: CacheManager; // 所有领域服务共用的项目热读缓存
  private readonly game_prepare_worker: GamePrepareWorker;
  private readonly pdf_worker: PDFWorker; // 独立文档计算与取消，随业务根释放
  private readonly compute_worker_client: ComputeWorkerClient; // 缓存的校对与质量统计共享，随业务根释放
  private readonly project_status_counts_worker: ProjectStatusCountsWorkerClient; // 工作台统计独立线程，避免被校对长作业阻塞
  private readonly task_runtime: BatchTranslationRuntime; // 关闭时先等待任务收束，再释放执行池
  private readonly game_directory_operations: GameDirectoryOperations; // 所有文件服务共用目录占用，独立于模型运行。
  private readonly runtime_gate = new RuntimeOperationGate(); // 执行占用与工程写入共享的唯一门禁
  private readonly work_unit_worker_pool: TranslationWorkerPool;
  private readonly planning_worker_pool: PlanningWorkerPool;
  private task_stream_unsubscribe: (() => void) | null; // dispose 时先切断任务事件发布
  private runtime_stream_unsubscribe: (() => void) | null; // dispose 时停止发布已关闭业务根的事件
  private remote_stream_unsubscribe: (() => void) | null; // 工作区提交进度只发布完整快照
  private remote_auth_stream_unsubscribe: (() => void) | null; // 凭据与登录状态只发布完整快照

  public readonly app: BackendAppServices;
  public readonly runtime: BackendRuntimeServices;
  public readonly project: BackendProjectServices;
  public readonly proofreading: BackendProofreadingServices;
  public readonly quality: BackendQualityServices;
  public readonly files: BackendFileServices;
  public readonly remote: BackendRemoteServices;
  public readonly instances: InstanceRegistryService;
  public readonly model: ModelService;
  public readonly batchTranslation: BatchTranslationService;
  public readonly logManager: LogManager;
  public readonly state: BackendServiceState;

  /**
   * 只在这里装配状态拥有者与服务依赖，调用方不得二次 new 同类服务。
   */
  public constructor(options: BackendServicesOptions) {
    if (options.workspaceRuntimeDirectory) {
      configure_javascript_parser(options.workspaceRuntimeDirectory);
      configure_rgss_parser(options.workspaceRuntimeDirectory);
      configure_python_parser(options.workspaceRuntimeDirectory);
    }
    this.publish_event = options.publishEvent;
    const paths = options.paths;
    const metadata = options.metadata;
    const user_agent = metadata.build_linguagacha_user_agent();
    const session_state = new ProjectSessionState();
    const database = options.database;

    this.app_setting_service = options.appSettingService;
    this.logManager = options.logManager;
    this.game_directory_operations = new GameDirectoryOperations(undefined, this.logManager);
    this.modelCatalog = new PiModelCatalog(paths, this.logManager);
    this.modelAuth = new ChatGPTAuthService(paths, this.runtime_gate, options.publishEvent);
    this.acp = new AcpService(
      () => paths.get_acp_dir(),
      () => metadata.read_version_or_default(),
      (error) => this.logManager.warning("Antigravity ACP 运行异常。", { error }),
      options.publishEvent,
    );
    const llm_client = new LLMClient({
      acp: this.acp,
      userAgent: user_agent,
      catalog: this.modelCatalog,
      auth: this.modelAuth,
    });
    if (options.workerExecution.kind === "worker_threads" && !options.workspaceRuntimeDirectory)
      throw new Error("PDF runtime directory is required for worker execution.");
    this.pdf_worker = new PDFWorker(
      options.workerExecution.kind === "in_process"
        ? null
        : pathToFileURL(
            resolve_workspace_runtime_entry(options.workspaceRuntimeDirectory!, "@lg/pdf/worker"),
          ),
      options.pdfHost,
    );
    this.game_prepare_worker = new GamePrepareWorker(
      options.workerExecution.kind === "in_process"
        ? null
        : options.workerExecution.gamePrepareWorkerEntryUrl,
      undefined,
      this.logManager,
      options.workspaceRuntimeDirectory,
    );
    this.compute_worker_client = new ComputeWorkerClient({
      execution: options.workerExecution,
    });
    this.project_status_counts_worker = new ProjectStatusCountsWorkerClient({
      execution: options.workerExecution,
    });
    this.cache_manager = new CacheManager({
      database: options.database,
      logManager: this.logManager,
      workerClient: this.compute_worker_client,
      queryCacheRootDir: () => paths.get_query_cache_root_dir(),
    });
    const apply_committed_change = this.cache_manager.applyCommittedChange.bind(this.cache_manager);
    /** 缓存提交后生成公开工程事件，空变更结束本次发布。 */
    const publish_project_change = (request: Parameters<typeof adapt_project_change>[1]) => {
      const event = adapt_project_change(session_state, request);
      if (event !== null) {
        options.publishEvent(PROJECT_CHANGE_EVENT_TOPIC, event as unknown as JsonRecord);
      }
      return event;
    };
    const write_store = new ProjectWriteStore(
      options.database,
      apply_committed_change,
      publish_project_change,
    );

    const novelia_credentials = new NoveliaCredentialStore({ paths });
    const remote_snapshots = new RemoteSnapshotStore({ paths });
    const project_lock = new ProjectFileLock();
    const project_content = new ProjectContentService(
      this.game_directory_operations,
      options.database,
      this.runtime_gate,
      session_state,
      write_store,
      this.pdf_worker.run,
      undefined,
      this.logManager,
      this.game_prepare_worker.run,
      this.app_setting_service,
    );
    const novelia_client = new NoveliaClient(
      { fetch: options.noveliaFetch ?? globalThis.fetch },
      (origin) => novelia_credentials.read_credential(origin),
    );
    const remote_auth = new RemoteAuthService({
      credentials: novelia_credentials,
      bridge: new NoveliaAuthBridge({
        credentials: novelia_credentials,
        log: this.logManager,
        on_credentials_changed: () => remote_auth.notify_credentials_changed(),
      }),
      settings: this.app_setting_service,
      auth_host: options.remoteAuthHost,
    });
    const refresh_credentials = async (origin: string): Promise<boolean> =>
      await remote_auth.try_refresh(origin, { force: true });
    const remote_sources = new NovelSourceService({
      paths,
      database,
      session_state,
      client: novelia_client,
      snapshots: remote_snapshots,
      writer: project_content,
      project_lock,
      refresh_credentials,
    });
    this.remote = {
      auth: remote_auth,
      sources: remote_sources,
      chapters: new RemoteChapterService({
        sources: remote_sources,
        client: novelia_client,
        importer: project_content,
        refresh_credentials,
      }),
      metadata: new RemoteMetadataService({
        sources: remote_sources,
        client: novelia_client,
        refresh_credentials,
      }),
      workspace: new RemoteWorkspaceSubmissionService({
        database,
        session_state,
        runtime_gate: this.runtime_gate,
        client: novelia_client,
        refresh_credentials,
      }),
      snapshots: remote_snapshots,
      projectLock: project_lock,
    };
    this.instances = new InstanceRegistryService({
      paths,
      session_state,
      app_version: metadata.read_version_or_default(),
      ...(options.focusWindow === undefined ? {} : { focus_window: options.focusWindow }),
      ...(options.openProjectWindow === undefined
        ? {}
        : { open_project_window: options.openProjectWindow }),
      ...(options.openNewProjectWindow === undefined
        ? {}
        : { open_new_project_window: options.openNewProjectWindow }),
    });

    this.task_runtime = new BatchTranslationRuntime(session_state, database, this.runtime_gate);
    let release_project_resources: (project_path: string) => Promise<void> = async () => undefined;
    const lifecycle = new ProjectLifecycleService(
      this.game_directory_operations,
      options.database,
      this.runtime_gate,
      session_state,
      this.app_setting_service,
      paths,
      this.logManager,
      this.cache_manager,
      write_store,
      this.pdf_worker.run,
      undefined,
      this.game_prepare_worker.run,
      remote_sources,
      (project_path) => release_project_resources(project_path),
      {
        project_lock,
        remote_snapshots,
        find_project_owner: (project_path) => this.instances.find_project_owner(project_path),
        ...(options.instanceTempDir === undefined
          ? {}
          : { instance_temp_dir: options.instanceTempDir }),
      },
    );
    this.work_unit_worker_pool = new TranslationWorkerPool({
      builtinRoot: paths.get_builtin_root(),
      execution: options.workerExecution,
    });
    this.planning_worker_pool = new PlanningWorkerPool({
      execution: options.workerExecution,
    });
    const task_engine = new BatchTranslationRunner({
      auth: this.modelAuth,
      llmClient: llm_client,
      builtinRoot: paths.get_builtin_root(),
      taskStore: new BatchTranslationProjectStore(session_state, this.cache_manager, write_store),
      taskRuntime: this.task_runtime,
      executorClient: this.work_unit_worker_pool,
      taskPlanner: new TranslationPlanner({
        planningWorkerPool: this.planning_worker_pool,
      }),
      logManager: this.logManager,
    });

    this.runtime = {
      // 只暴露公开快照，不把 gate 或 lease 交给 API 层。
      getSnapshot: () => ({ runtime: this.runtime_gate.get_snapshot() }),
    };
    const project_summary = new ProjectSummaryService(
      session_state,
      options.database,
      this.project_status_counts_worker,
    );
    release_project_resources = project_summary.release_project_resources.bind(project_summary);
    this.project = {
      lifecycle,
      readManifest: async () => {
        const state = session_state.snapshot();
        if (!state.loaded) {
          return {
            projectPath: "",
            project: { path: state.projectPath, loaded: state.loaded, temporary: false },
            projectRevision: 0,
            sectionRevisions: build_section_revisions_from_meta({}),
            counts: { files: 0, items: 0 },
          };
        }
        const session = session_state.require_loaded_project_session();
        session_state.assert_can_read_current_session(
          session.projectPath,
          session.sessionRevision,
          "project_manifest",
        );
        const manifest = await database.read(session.projectPath, (reader) =>
          new ProjectDataReader(reader).build_manifest({
            loaded: true,
            projectPath: session.projectPath,
            temporary: session.temporary,
          }),
        );
        session_state.assert_can_read_current_session(
          session.projectPath,
          session.sessionRevision,
          "project_manifest",
        );
        return manifest;
      },

      summary: project_summary,
      content: project_content,
      knowledge: new ProjectKnowledgeService(
        options.database,
        session_state,
        write_store,
        this.runtime_gate,
        this.app_setting_service,
      ),
      translationTransfer: new ProjectTranslationTransferService(
        options.database,
        this.runtime_gate,
        session_state,
      ),
    };
    const settings_commands = new AppSettingsCommandService(
      this.app_setting_service,
      this.runtime_gate,
      session_state,
      this.project.content,
    );
    this.app = {
      paths,
      metadata,
      settings: this.app_setting_service,
      updateSettings: async (request) => {
        const response = await settings_commands.update(request);
        // 桥接开关是运行态副作用，设置已落盘后再按新值启停。
        await this.remote.auth.apply_setting();
        return response;
      },
    };
    this.proofreading = {
      preview: new ProofreadingPagePreview(options.database, session_state, this.pdf_worker.run),
      query: new ProofreadingQueryService({
        sessionState: session_state,
        cache: this.cache_manager.proofreading,
      }),
      commands: new ProofreadingService(this.runtime_gate, session_state, write_store),
    };
    this.quality = {
      rules: new QualityRuleService(
        paths,
        this.app_setting_service,
        session_state,
        write_store,
        this.runtime_gate,
        this.cache_manager,
      ),
      prompts: new QualityPromptService(
        paths,
        this.app_setting_service,
        options.database,
        session_state,
        write_store,
        this.runtime_gate,
        this.cache_manager,
      ),
      statistics: new QualityStatisticsService({
        sessionState: session_state,
        cache: this.cache_manager.qualityStatistics,
      }),
    };
    this.files = {
      translationGeneration: new TranslationFileGenerationService(
        this.game_directory_operations,
        options.database,
        this.app_setting_service,
        session_state,
        options.openOutputFolder,
        this.pdf_worker.run,
        this.logManager,
      ),
      gameFont: new GameFontService(this.game_directory_operations, this.game_prepare_worker.run),
    };
    this.model = new ModelService(
      paths,
      this.app_setting_service,
      llm_client,
      this.runtime_gate,
      this.modelCatalog,
      this.logManager,
      this.modelAuth,
      this.acp,
    );
    this.batchTranslation = new BatchTranslationService(
      task_engine,
      this.task_runtime,
      session_state,
      this.app_setting_service,
      this.cache_manager.languages,
    );
    this.state = {
      session: session_state,
      runtimeGate: this.runtime_gate,
      cache: this.cache_manager,
      writes: write_store,
    };
    this.task_stream_unsubscribe = this.batchTranslation.subscribe((snapshot) => {
      options.publishEvent(BATCH_TRANSLATION_SNAPSHOT_EVENT_TOPIC, {
        batch_translation: snapshot as unknown as JsonRecord,
      });
    });
    this.runtime_stream_unsubscribe = this.runtime_gate.subscribe((snapshot) => {
      options.publishEvent(RUNTIME_ACTIVITY_EVENT_TOPIC, {
        runtime: snapshot,
      });
    });
    this.remote_stream_unsubscribe = this.remote.workspace.subscribe((snapshot) => {
      options.publishEvent("remote_workspace.snapshot_changed", {
        remote_workspace: snapshot as unknown as JsonRecord,
      });
    });
    this.remote_auth_stream_unsubscribe = this.remote.auth.subscribe((snapshot) => {
      options.publishEvent(REMOTE_AUTH_SNAPSHOT_EVENT_TOPIC, {
        auth: snapshot as unknown as JsonRecord,
      });
    });
  }

  /** GUI 启动后按设置启动本地凭据桥接；CLI 不监听端口。 */
  public async start_remote_services(): Promise<void> {
    await this.remote.auth.start();
  }

  /** API 端口就绪后开启窗口注册心跳；CLI 入口不注册窗口实例。 */
  public async start_instances(api_base_url: string): Promise<void> {
    await this.instances.start(api_base_url);
  }

  /** GUI 启动后检查一次。CLI 使用已加载缓存。 */
  public start_model_catalog_check(): void {
    if (this.catalog_check !== null) return;
    this.catalog_check = this.modelCatalog.check((catalog, commit, signal) =>
      this.model.apply_catalog(catalog, commit, signal, () =>
        this.publish_event(MODEL_CATALOG_UPDATED_EVENT_TOPIC, this.modelCatalog.get_snapshot()),
      ),
    );
  }

  /** Gateway 排空请求前，取消并等待工程写入与游戏目录操作收尾。 */
  public async stop_file_operations(): Promise<void> {
    await Promise.all([
      this.runtime_gate.stop_project_writes(),
      this.game_directory_operations.stop(),
    ]);
  }

  /**
   * 组合根释放运行态资源。Bootstrap 关闭数据库和日志。
   */
  public async dispose(options: { checkpointLoadedProject?: boolean } = {}): Promise<void> {
    const errors: unknown[] = [];
    const file_operations = this.stop_file_operations();
    const remote_workspace = this.remote.workspace.dispose().catch((error: unknown) => {
      errors.push(error);
    });
    this.modelCatalog.dispose();
    try {
      await this.catalog_check;
    } catch (error) {
      errors.push(error);
    }
    // 先移除工作台统计订阅并等待其只读连接结算，避免卸载后仍有扫描持有工程文件。
    try {
      await this.project.summary.dispose();
    } catch (error) {
      errors.push(error);
    }
    this.proofreading.preview.dispose();
    this.task_stream_unsubscribe?.();
    this.task_stream_unsubscribe = null;
    this.runtime_stream_unsubscribe?.();
    this.runtime_stream_unsubscribe = null;
    this.remote_stream_unsubscribe?.();
    this.remote_stream_unsubscribe = null;
    this.remote_auth_stream_unsubscribe?.();
    this.remote_auth_stream_unsubscribe = null;
    await remote_workspace;
    try {
      await this.task_runtime.dispose();
    } catch (error) {
      errors.push(error);
    }
    try {
      await file_operations; // 目录恢复和业务收尾完成后才能释放准备线程。
    } catch (error) {
      errors.push(error);
    }
    try {
      await this.cache_manager.dispose();
      if (options.checkpointLoadedProject && errors.length === 0) {
        await this.project.lifecycle.checkpoint_project_on_shutdown();
      }
    } catch (error) {
      errors.push(error);
    }
    try {
      await this.instances.stop();
    } catch (error) {
      errors.push(error);
    }
    const worker_results = await Promise.allSettled([
      this.model.dispose(),
      this.work_unit_worker_pool.dispose(),
      this.planning_worker_pool.dispose(),
      this.compute_worker_client.dispose(),
      this.project_status_counts_worker.dispose(),
      this.pdf_worker.dispose(),
      this.game_prepare_worker.dispose(),
    ]);
    for (const result of worker_results) {
      if (result.status === "rejected") {
        errors.push(result.reason);
      }
    }
    try {
      await this.remote.auth.dispose();
    } catch (error) {
      errors.push(error);
    }
    for (const result of await Promise.allSettled([
      this.acp.dispose(),
      this.modelAuth.dispose(),
    ])) {
      if (result.status === "rejected") {
        errors.push(result.reason);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, "Failed to close BackendServices resources.");
    }
  }
}
