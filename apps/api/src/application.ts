import type { FeishuCardCallbacks } from '../../../packages/push/src/feishu-card-callbacks.js';
import { createFeishuCardController } from './http/feishu-card.controller.js';
import type { SystemUsageService } from '../../../packages/ingest/src/system-usage.js';
import { createUsageIngestController } from './http/usage-ingest.controller.js';
import type { PriceBookService } from '../../../packages/pricing/src/books.js';
import { createPriceBooksController } from './http/price-books.controller.js';
import 'reflect-metadata';
import { Controller, Get, Header, Module, ServiceUnavailableException, type INestApplication, type Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { DashboardService } from '../../../packages/analytics/src/dashboard.js';
import type { OverviewService } from '../../../packages/analytics/src/overview.js';
import type { PushService } from '../../../packages/push/src/service.js';
import type { AuthService } from '../../../packages/authn/src/auth-service.js';
import { readinessOf, type Readiness } from '../../../packages/contracts/src/health.js';
import type { MemberService } from '../../../packages/iam/src/members.js';
import type { DeviceService } from '../../../packages/ingest/src/devices.js';
import type { IngestService } from '../../../packages/ingest/src/ingest.js';
import type { LocalSyncService } from '../../../packages/ingest/src/local-sync.js';
import type { UsageService } from '../../../packages/ingest/src/usage.js';
import type { GitWebhookService } from '../../../packages/ingest/src/git-webhooks.js';
import type { EvidenceService } from '../../../packages/work/src/evidence.js';
import { createGitControllers } from './http/git.controller.js';
import type { SourceService } from '../../../packages/ingest/src/sources.js';
import type { DigestService } from '../../../packages/work/src/digests.js';
import type { ValueModelService } from '../../../packages/work/src/value-models.js';
import type { ReassessmentService } from '../../../packages/work/src/reassessments.js';
import { createReassessmentsController } from './http/reassessments.controller.js';
import { createValueModelsController } from './http/value-models.controller.js';
import { createAuthController } from './http/auth.controller.js';
import { createCollectorControllers } from './http/collector.controller.js';
import { createDashboardController, createOverviewController } from './http/dashboard.controller.js';
import { createPushController } from './http/push.controller.js';
import { createDigestsController } from './http/digests.controller.js';
import { createLocalSyncController } from './http/local-sync.controller.js';
import { DomainErrorFilter } from './http/errors.js';
import { createMembersController } from './http/members.controller.js';
import { createSourceControllers } from './http/sources.controller.js';
import type { RateLimiter } from './http/rate-limit.js';
import type { SkillsService } from '../../../packages/skills/src/service.js';
import type { ReportService } from '../../../packages/work/src/reports.js';
import type { PersonalAccessService } from '../../../packages/iam/src/personal-access.js';
import { createSkillsControllers } from './http/skills.controller.js';
import { cookieNames, RequestAuth } from './http/request-auth.js';
import type { LiekanService } from '../../../packages/integrations/src/liekan/service.js';
import { createLiekanControllers } from './http/liekan.controller.js';
import type { LiekanOidc } from '../../../packages/integrations/src/liekan/oidc.js';
import { createOidcController } from './http/oidc.controller.js';
import type { OkrService } from '../../../packages/okr/src/service.js';
import { createOkrController } from './http/okr.controller.js';

export interface ReadinessProbes {
  database(): Promise<Readiness['database']>;
  redis(): Promise<Readiness['redis']>;
  worker(): Promise<Readiness['worker']>;
}

export interface ApplicationOptions {
  readonly okr?: OkrService;
  readonly feishuCallbacks?: FeishuCardCallbacks;
  readonly liekan?: LiekanService;
  readonly oidc?: LiekanOidc;
  readonly probes: ReadinessProbes;
  readonly auth?: AuthService;
  readonly members?: MemberService;
  /** 生产与 HTTPS 必须为 true；仅本机 HTTP 开发可关闭。 */
  readonly cookieSecure?: boolean;
  readonly devices?: DeviceService;
  readonly ingest?: IngestService;
  readonly systemUsage?: SystemUsageService;
  readonly localSync?: LocalSyncService;
  readonly usage?: UsageService;
  readonly limiter?: RateLimiter;
  readonly trustProxy?: boolean;
  readonly dashboard?: DashboardService;
  readonly overview?: OverviewService;
  readonly push?: PushService;
  readonly digests?: DigestService;
  readonly sources?: SourceService;
  readonly valueModels?: ValueModelService;
  readonly priceBooks?: PriceBookService;
  readonly reassessments?: ReassessmentService;
  readonly git?: GitWebhookService;
  readonly evidence?: EvidenceService;
  readonly skills?: SkillsService;
  readonly reports?: ReportService;
  readonly personalAccess?: PersonalAccessService;
}

export function createHealthController(probes: ReadinessProbes) {
  @Controller()
  class HealthController {
    @Get('healthz')
    @Header('Cache-Control', 'no-store')
    live() {
      return { status: 'ok' as const };
    }

    @Get('readyz')
    @Header('Cache-Control', 'no-store')
    async ready(): Promise<Readiness> {
      const [database, redis, worker] = await Promise.all([probes.database(), probes.redis(), probes.worker()]);
      const report = readinessOf({ database, redis, worker });
      if (report.status !== 'ready') throw new ServiceUnavailableException(report);
      return report;
    }
  }
  return HealthController;
}

/** 控制器由工厂注入端口，装配集中在这里；各业务模块按同样方式接入。 */
export async function createApplication(options: ApplicationOptions): Promise<INestApplication> {
  const controllers: Type[] = [createHealthController(options.probes)];
  if (options.feishuCallbacks) controllers.push(createFeishuCardController({ callbacks: options.feishuCallbacks }));
  if (options.auth && options.members) {
    const request = new RequestAuth(options.auth, options.members, cookieNames(options.cookieSecure ?? true));
    controllers.push(createAuthController({ auth: options.auth, members: options.members, request,oidc:options.oidc }));
    if(options.oidc)controllers.push(createOidcController({oidc:options.oidc,auth:options.auth,members:options.members,request,limiter:options.limiter}));
    controllers.push(createMembersController({ members: options.members, request }));
    if(options.okr)controllers.push(createOkrController({okr:options.okr,request}));
    if(options.liekan)controllers.push(...createLiekanControllers({liekan:options.liekan,request}));
    if (options.devices && options.ingest && options.usage) {
      controllers.push(...createCollectorControllers({
        devices: options.devices, ingest: options.ingest, usage: options.usage, request, ...(options.limiter ? { limiter: options.limiter } : {}),
      }));
    }
    if ((options.devices && options.ingest) || (options.sources && options.systemUsage)) controllers.push(createUsageIngestController({devices: options.devices, ingest: options.ingest, sources: options.sources, systemUsage: options.systemUsage, limiter: options.limiter}));
    if (options.dashboard) controllers.push(createDashboardController({ dashboard: options.dashboard, request }));
    if (options.localSync) controllers.push(createLocalSyncController({ localSync: options.localSync, request, limiter: options.limiter }));
    if (options.overview) controllers.push(createOverviewController({ overview: options.overview, request }));
    if (options.push) controllers.push(createPushController({ push: options.push, request }));
    if (options.digests) controllers.push(createDigestsController({ digests: options.digests, request, limiter: options.limiter }));
    if (options.git && options.evidence) controllers.push(...createGitControllers({ git: options.git, evidence: options.evidence, request }));
    if (options.sources) controllers.push(...createSourceControllers({ sources: options.sources, request, limiter: options.limiter }));
    if (options.priceBooks) controllers.push(createPriceBooksController({priceBooks:options.priceBooks,request,limiter:options.limiter}));
    if (options.valueModels) controllers.push(createValueModelsController({ valueModels: options.valueModels, request }));
    if (options.skills && options.reports && options.personalAccess && options.sources && options.digests) controllers.push(...createSkillsControllers({ skills: options.skills, reports: options.reports, personalAccess: options.personalAccess, sources: options.sources, digests: options.digests, request, limiter: options.limiter }));
    if (options.reassessments) controllers.push(createReassessmentsController({ reassessments: options.reassessments, request, limiter: options.limiter }));
  }

  @Module({ controllers })
  class ApplicationModule {}

  const app = await NestFactory.create<NestExpressApplication>(ApplicationModule, { logger: ['error', 'warn'], rawBody: true });
  // 采集器一次最多上报 2000 条用量，放宽到 2MB。
  app.useBodyParser('json', { limit: '2mb' });
  app.disable('x-powered-by');
  if (options.trustProxy) app.set('trust proxy', 1);
  app.useGlobalFilters(new DomainErrorFilter());
  app.use((request: { path: string }, response: { setHeader(name: string, value: string): void }, next: () => void) => {
    if (request.path.startsWith('/api/')) response.setHeader('Cache-Control', 'no-store');
    next();
  });
  return app;
}
