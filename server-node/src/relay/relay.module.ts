import { MiddlewareConsumer, Module, OnModuleInit, NestModule, RequestMethod } from '@nestjs/common';

import { AuthModule } from '../auth.module';
import { AuditController, AuditReadGuard } from '../controller/audit';
import { ChannelAffinityCacheController } from '../controller/channel-affinity-cache';
import { ChannelBalanceController } from '../controller/channel-balance';
import { ChannelController } from '../controller/channel';
import { ChannelOpsController } from '../controller/channel-ops';
import { ChannelPluginController } from '../controller/channel-plugin';
import { ChannelTestController } from '../controller/channel-test';
import { DataController } from '../controller/data';
import { LogController } from '../controller/log';
import { PerfMetricsController } from '../controller/perf-metrics';
import { PlaygroundController } from '../controller/playground';
import { ChannelUpstreamUpdateController } from '../controller/channel-upstream-update';
import { RelayClaudeController } from '../controller/relay-claude';
import { RelayGeminiController } from '../controller/relay-gemini';
import { RelayModelController } from '../controller/relay-model';
import { RelayOpenAIController } from '../controller/relay-openai';
import { RequestPluginController } from '../controller/request-plugin';
import { SystemTaskController } from '../controller/system-task';
import { DashboardTaskController, TaskArtifactContentController, TaskController } from '../controller/task';
import { TaskPluginController, TaskPluginOptionsController } from '../controller/task-plugin';
import { VideoController, LegacyVideoController } from '../controller/video';
import { loadEnv } from '../config/env';
import { DatabaseService } from '../db/database';
import { AuditLogService } from '../service/audit-log';
import { BillingService } from '../service/billing-session';
import { ChannelAffinityService } from '../service/channel-affinity';
import { ChannelBalanceService } from '../service/channel-balance';
import { ChannelHealthService } from '../service/channel-health';
import { ChannelManagementService } from '../service/channel-management';
import { ChannelPriorityService } from '../service/channel-priority';
import { ChannelTestService } from '../service/channel-test';
import { ChannelUpstreamUpdateService } from '../service/channel-upstream-update';
import { CodexModelsService } from '../service/codex-models';
import { CodexCredentialRefreshService } from '../service/codex-credential-refresh';
import { BatchUpdateService } from '../service/batch-update';
import { CodexOpsService } from '../service/codex-ops';
import { InferenceStatusService } from '../service/inference-status';
import { OllamaOpsService } from '../service/ollama-ops';
import { ConsumeLogService, LogQueryService } from '../service/consume-log';
import { QuotaDataQueryService } from '../service/data-quota';
import { ModelRequestRateLimitService } from '../service/model-rate-limit';
import { NodeSyncService, SYNC_TOPIC_CHANNELS, SYNC_TOPIC_PLUGINS } from '../service/node-sync';
import { RelayAccessService } from '../service/relay-access';
import { RelayModelService } from '../service/relay-model';
import { RequestPluginService } from '../service/request-plugin';
import { RequestPluginRelayService } from '../service/request-plugin-relay';
import { SystemTaskService } from '../service/system-task';
import { AsyncTaskPollingService, TASK_POLLING_METRICS, TASK_POLLING_REPORTER } from '../service/async-task-polling';
import { TaskMetricsService } from '../service/task-metrics';
import { TaskReportService } from '../service/task-report';
import { MidjourneyBillingService } from '../service/midjourney';
import { MidjourneyPollService } from '../service/midjourney-poll';
import { QuotaDataService } from '../service/quota-data';
import { TaskAdaptorRegistry, TaskPollingHttp, TASK_POLLING_ADAPTOR_FACTORY } from '../service/task-adaptor';
import { TaskPluginAdaptorFactory } from '../service/task-plugin-adaptor';
import { PluginCredentialService } from '../service/plugin-credential';
import { ProviderPluginManagementService } from '../service/provider-plugin-management';
import { TaskBillingService } from '../service/task-billing';
import { TaskPricingService } from '../service/task-pricing';
import { TaskSubmissionService } from '../service/task-submission';
import { TaskArtifactAccessService } from '../service/task-artifact-access';
import { TaskArtifactService } from '../service/task-artifact';
import { TaskProtocolService } from '../service/task-protocol';
import { TaskArtifactAccessGuard } from './task-artifact-access.guard';
import { PluginRuntime } from '../plugin-runtime/runtime';
import { TaskTokenRatioResolver } from '../service/task-token-ratios';
import { TaskRepository } from '../model/task';
import { TaskNativeRouteService } from '../service/task-native-route';
import { TaskModelAliasService } from '../service/task-model-alias';
import { TaskPluginManagementService } from '../service/task-plugin-management';
import { TaskPluginPricingService } from '../service/task-plugin-pricing';
import { ClaudeOpenAIUpstreamService } from './upstream/claude-openai-transport';
import { ClaudeUpstreamService } from './upstream/claude-transport';
import { GeminiUpstreamService } from './upstream/gemini-transport';
import { OpenAIUpstreamService } from './upstream/openai-transport';
import { RelayAuthGuard } from './relay-auth.guard';
import { ChannelOperateGuard, ChannelReadGuard, ChannelSensitiveWriteGuard, ChannelWriteGuard, TaskPluginBindGuard } from '../middleware/permission.guard';
import { MidjourneyRelayService } from '../service/midjourney-relay';
import { SystemMonitorService } from '../service/system-monitor';
import { createSystemPerformanceCheck } from '../middleware/system-performance';
import { disableCache } from '../middleware/disable-cache';
import { DashboardMjController, RelayMjController, RelayMjImageController } from '../controller/relay-mj';

@Module({
  imports: [AuthModule],
  controllers: [AuditController, ChannelAffinityCacheController, ChannelBalanceController, ChannelController, ChannelOpsController, ChannelPluginController, ChannelTestController, ChannelUpstreamUpdateController, DataController, LogController, PerfMetricsController, PlaygroundController, SystemTaskController, TaskController, TaskArtifactContentController, DashboardTaskController, VideoController, LegacyVideoController, RelayModelController, RelayOpenAIController, RelayClaudeController, RelayGeminiController, RelayMjController, RelayMjImageController, DashboardMjController, RequestPluginController, TaskPluginController, TaskPluginOptionsController],
  providers: [
    MidjourneyRelayService,
    AuditLogService,
    AuditReadGuard,
    ChannelOperateGuard,
    ChannelReadGuard,
    ChannelSensitiveWriteGuard,
    ChannelWriteGuard,
    TaskPluginBindGuard,
    RelayAuthGuard,
    RelayAccessService,
    RelayModelService,
    BillingService,
    BatchUpdateService,
    ChannelAffinityService,
    ChannelBalanceService,
    ChannelHealthService,
    ChannelManagementService,
    ChannelPriorityService,
    ChannelTestService,
    ChannelUpstreamUpdateService,
    CodexModelsService,
    CodexOpsService,
    CodexCredentialRefreshService,
    InferenceStatusService,
    OllamaOpsService,
    ConsumeLogService,
    LogQueryService,
    QuotaDataQueryService,
    ModelRequestRateLimitService,
    SystemTaskService,
    QuotaDataService,
    MidjourneyBillingService,
    MidjourneyPollService,
    TaskRepository,
    TaskNativeRouteService,
    TaskModelAliasService,
    TaskPluginPricingService,
    TaskPluginManagementService,
    TaskBillingService,
    TaskMetricsService,
    TaskReportService,
    { provide: TASK_POLLING_METRICS, useExisting: TaskMetricsService },
    { provide: TASK_POLLING_REPORTER, useExisting: TaskReportService },
    TaskSubmissionService,
    TaskArtifactAccessService,
    TaskArtifactService,
    TaskProtocolService,
    RequestPluginService,
    RequestPluginRelayService,
    TaskArtifactAccessGuard,
    {
      provide: TaskPricingService,
      inject: [DatabaseService],
      useFactory: (database: DatabaseService) => new TaskPricingService(database, loadEnv().tasks.taskPricePatch),
    },
    TaskPollingHttp,
    TaskTokenRatioResolver,
    TaskAdaptorRegistry,
    PluginRuntime,
    PluginCredentialService,
    ProviderPluginManagementService,
    TaskPluginAdaptorFactory,
    {
      provide: TASK_POLLING_ADAPTOR_FACTORY,
      inject: [TaskPluginAdaptorFactory],
      useFactory: (factory: TaskPluginAdaptorFactory) => (platform: string, plugin?: import('../plugin-runtime/runtime').LoadedPlugin) => factory.create(platform, plugin),
    },
    AsyncTaskPollingService,
    ClaudeUpstreamService,
    ClaudeOpenAIUpstreamService,
    GeminiUpstreamService,
    OpenAIUpstreamService,
    SystemMonitorService,
  ],
  exports: [RelayAccessService, PluginRuntime, TaskModelAliasService, TaskPluginPricingService, TaskNativeRouteService],
})
export class RelayModule implements OnModuleInit, NestModule {
  constructor(
    private readonly nodeSync: NodeSyncService,
    private readonly credentials: PluginCredentialService,
    private readonly runtime: PluginRuntime,
    private readonly database: DatabaseService,
    private readonly systemMonitor: SystemMonitorService,
  ) {}

  /**
   * The original implementation 挂 `middleware.SystemPerformanceCheck` 的五个组
   * （`/pg`、`/v1`、`/mj`、`/:mode/mj`、`/v1beta`）：按控制器类对齐，让
   * `v1/models`（the original implementation 无检查）与插件原生任务路由保持不带检查。
   */
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(createSystemPerformanceCheck(this.systemMonitor)).forRoutes(
      PlaygroundController,
      RelayOpenAIController,
      RelayClaudeController,
      RelayGeminiController,
      RelayMjController,
      RelayMjImageController,
    );
    // `apiRouter.Group("", DisableCache(), AdminAuth())` for `/audit` and the
    // matching `DisableCache(), UserAuth()` for `/audit/self`.
    consumer.apply(disableCache).forRoutes(
      { path: 'api/audit', method: RequestMethod.GET },
      { path: 'api/audit/self', method: RequestMethod.GET },
    );
  }

  onModuleInit(): void {
    this.nodeSync.register(SYNC_TOPIC_CHANNELS, async () => {
      await this.credentials.synchronizeChannels();
    });
    this.nodeSync.register(SYNC_TOPIC_PLUGINS, async () => {
      await this.runtime.reload();
      const errors: Record<string, string> = {};
      const rows = await this.database.main.taskPlugin.findMany({ where: { active: true, enabled: true }, select: { key: true } });
      const runtimeErrors = this.runtime.pluginErrors();
      const unloaded = this.runtime.unloadedOverrideErrors();
      for (const row of rows) {
        const message = runtimeErrors[row.key] ?? unloaded.get(row.key) ?? '';
        if (this.runtime.getIgnoringMasterSwitch(row.key) === null || message !== '') errors[row.key] = message;
      }
      this.nodeSync.setTopicErrors(SYNC_TOPIC_PLUGINS, errors);
    });
  }
}
