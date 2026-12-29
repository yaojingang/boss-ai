import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { matchAdminPath } from '../../../packages/contracts/src/site.js';
import type { AdminCliService } from '../../../packages/iam/src/admin-cli.js';
import type { SiteSettingsService } from '../../../packages/iam/src/site-settings.js';
import type { WebReleaseService } from '../../../packages/iam/src/web-releases.js';
import { createAdminCliController } from './http/admin-cli.controller.js';
import { createSiteController } from './http/site.controller.js';
import { createWebReleasesController } from './http/web-releases.controller.js';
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
import type { WorkbenchService } from '../../../packages/ingest/src/workbenches.js';
import type { UsageService } from '../../../packages/ingest/src/usage.js';
import type { GitWebhookService } from '../../../packages/ingest/src/git-webhooks.js';
import type { EvidenceService } from '../../../packages/work/src/evidence.js';
import { createGitControllers } from './http/git.controller.js';
import type { SourceService } from '../../../packages/ingest/src/sources.js';
import type { DigestService } from '../../../packages/work/src/digests.js';
import type { LlmSettingsService } from '../../../packages/work/src/llm-settings.js';
import type { SessionSummarizerService } from '../../../packages/work/src/session-summarizer.js';
import type { ValueModelService } from '../../../packages/work/src/value-models.js';
import type { ReassessmentService } from '../../../packages/work/src/reassessments.js';
import { createLlmSettingsController } from './http/llm-settings.controller.js';
import { createReassessmentsController } from './http/reassessments.controller.js';
import { createValueModelsController } from './http/value-models.controller.js';
import { createAuthController } from './http/auth.controller.js';
import { createCollectorControllers } from './http/collector.controller.js';
import { createDashboardController, createOverviewController } from './http/dashboard.controller.js';
import { createPushController } from './http/push.controller.js';
import { createDigestsController } from './http/digests.controller.js';
import { createLocalSyncController } from './http/local-sync.controller.js';
import { createWorkbenchesController } from './http/workbenches.controller.js';
import { DomainErrorFilter } from './http/errors.js';
import { createMembersController } from './http/members.controller.js';
import { createSourceControllers } from './http/sources.controller.js';
import type { RateLimiter } from './http/rate-limit.js';
import type { SkillsService } from '../../../packages/skills/src/service.js';
import type { ReportService } from '../../../packages/work/src/reports.js';
import type { PersonalAccessService } from '../../../packages/iam/src/personal-access.js';
import { createSkillsControllers } from './http/skills.controller.js';
import { cookieNames, readCookies, RequestAuth } from './http/request-auth.js';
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
  readonly site?: SiteSettingsService;
  readonly adminCli?: AdminCliService;
  readonly webReleases?: WebReleaseService;
  readonly webDistDir?: string;
  readonly resolveWebIndexHtml?: () => string | null;
  readonly feishuCallbacks?: FeishuCardCallbacks;
  readonly liekan?: LiekanService;
  readonly oidc?: LiekanOidc;
  readonly probes: ReadinessProbes;
  readonly auth?: AuthService;
  readonly members?: MemberService;
  readonly now?: () => Date;
  /** 生产与 HTTPS 必须为 true；仅本机 HTTP 开发可关闭。 */
  readonly cookieSecure?: boolean;
  readonly devices?: DeviceService;
  readonly ingest?: IngestService;
  readonly systemUsage?: SystemUsageService;
  readonly localSync?: LocalSyncService;
  readonly workbenches?: WorkbenchService;
  readonly usage?: UsageService;
  readonly limiter?: RateLimiter;
  readonly trustProxy?: boolean;
  readonly dashboard?: DashboardService;
  readonly overview?: OverviewService;
  readonly push?: PushService;
  readonly digests?: DigestService;
  readonly llmSettings?: LlmSettingsService;
  readonly sessionSummarizer?: SessionSummarizerService;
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
    const request = new RequestAuth(options.auth, options.members, cookieNames(options.cookieSecure ?? true), options.adminCli, options.now);
    const adminPath = options.site ? () => options.site!.getAdminPath() : undefined;
    controllers.push(createAuthController({ auth: options.auth, members: options.members, request, oidc: options.oidc, limiter: options.limiter, ...(options.now ? { now: options.now } : {}) }));
    if (options.oidc) controllers.push(createOidcController({ oidc: options.oidc, auth: options.auth, members: options.members, request, limiter: options.limiter, adminPath }));
    controllers.push(createMembersController({ members: options.members, request }));
    if (options.site) controllers.push(createSiteController({ site: options.site, request }));
    if (options.adminCli) controllers.push(createAdminCliController({ adminCli: options.adminCli, request, limiter: options.limiter }));
    if (options.webReleases) controllers.push(createWebReleasesController({ webReleases: options.webReleases, request, limiter: options.limiter }));
    if(options.okr)controllers.push(createOkrController({okr:options.okr,request}));
    if(options.liekan)controllers.push(...createLiekanControllers({liekan:options.liekan,request}));
    if (options.devices && options.ingest && options.usage) {
      controllers.push(...createCollectorControllers({
        devices: options.devices, ingest: options.ingest, usage: options.usage,
        sessionSummarizer: options.sessionSummarizer,
        request, ...(options.limiter ? { limiter: options.limiter } : {}),
      }));
    }
    if ((options.devices && options.ingest) || (options.sources && options.systemUsage)) controllers.push(createUsageIngestController({devices: options.devices, ingest: options.ingest, sources: options.sources, systemUsage: options.systemUsage, limiter: options.limiter}));
    if (options.dashboard) controllers.push(createDashboardController({ dashboard: options.dashboard, request }));
    if (options.localSync) controllers.push(createLocalSyncController({ localSync: options.localSync, request, limiter: options.limiter }));
    if (options.workbenches) controllers.push(createWorkbenchesController({ workbenches: options.workbenches, request, limiter: options.limiter }));
    if (options.overview) controllers.push(createOverviewController({ overview: options.overview, request }));
    if (options.push) controllers.push(createPushController({ push: options.push, request }));
    if (options.digests) controllers.push(createDigestsController({ digests: options.digests, request, limiter: options.limiter }));
    if (options.llmSettings) controllers.push(createLlmSettingsController({ llmSettings: options.llmSettings, request, limiter: options.limiter }));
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
  // 采集器一次最多上报 2000 条用量，放宽到 2MB；前端发布包使用受限 application/gzip 原始流（≤10MB）。
  app.useBodyParser('json', { limit: '2mb' });
  app.useBodyParser('raw', { type: ['application/gzip', 'application/octet-stream'], limit: '10mb' });
  app.disable('x-powered-by');
  if (options.trustProxy) app.set('trust proxy', 1);
  app.useGlobalFilters(new DomainErrorFilter());
  app.use((request: { path: string }, response: { setHeader(name: string, value: string): void }, next: () => void) => {
    if (request.path.startsWith('/api/')) response.setHeader('Cache-Control', 'no-store');
    next();
  });
  if (options.webDistDir || options.resolveWebIndexHtml || options.webReleases) {
    const defaultIndex = options.webDistDir ? join(options.webDistDir, 'index.html') : null;
    const secureCookie = options.cookieSecure ?? true;
    const names = cookieNames(secureCookie);
    const previewCookieName = secureCookie ? '__Host-boss_web_preview' : 'boss_web_preview';
    const previewCookie = (value: string, maxAge: number) =>
      `${previewCookieName}=${value}; Path=/; Max-Age=${maxAge}; SameSite=Strict; HttpOnly${secureCookie ? '; Secure' : ''}`;

    const resolveSessionActor = async (headers: Record<string, string | string[] | undefined>) => {
      if (!options.auth || !options.members) return null;
      const sessionToken = readCookies(headers).get(names.session);
      if (!sessionToken) return null;
      const session = await options.auth.authenticate(sessionToken);
      if (!session) return null;
      return options.members.loadActor(session.orgId, session.memberId);
    };

    const readDefaultIndex = () => {
      const live = options.webReleases?.resolveCurrentHtml() ?? null;
      if (live !== null) return { html: live.html, releaseHeader: live.releaseNo };
      const custom = options.resolveWebIndexHtml?.();
      if (custom !== null && custom !== undefined) return { html: custom, releaseHeader: 'builtin' };
      return defaultIndex && existsSync(defaultIndex) ? { html: readFileSync(defaultIndex, 'utf8'), releaseHeader: 'builtin' } : null;
    };

    const ROOT_STATIC_MIME: Readonly<Record<string, string>> = {
      'favicon.ico': 'image/x-icon',
      'manifest.json': 'application/manifest+json; charset=utf-8',
      'robots.txt': 'text/plain; charset=utf-8',
    };

    app.use((
      request: { method: string; path: string; headers: Record<string, string | string[] | undefined>; query?: Record<string, unknown> },
      response: { setHeader(name: string, value: string | readonly string[]): void; status(code: number): { send(body: string | Buffer): void; end(): void } },
      next: () => void,
    ) => {
      if (request.method !== 'GET' && request.method !== 'HEAD') return next();
      if (/^\/(api|v1|hooks|assets|downloads|help)(\/|$)/.test(request.path) || /^\/(healthz|readyz)$/.test(request.path)) return next();
      void (async () => {
        const rootFile = request.path.startsWith('/') ? request.path.slice(1) : '';
        if (rootFile in ROOT_STATIC_MIME && options.webReleases) {
          const content = options.webReleases.resolveLiveRootFile(rootFile);
          if (content) {
            response.setHeader('Content-Type', ROOT_STATIC_MIME[rootFile]!);
            response.setHeader('Cache-Control', 'public, max-age=300');
            response.status(200).send(request.method === 'HEAD' ? Buffer.alloc(0) : content);
            return;
          }
        }
        const currentAdminPath = options.site ? await options.site.getAdminPath() : '/';
        if (!matchAdminPath(request.path, currentAdminPath)) {
          response.setHeader('Cache-Control', 'no-store');
          response.setHeader('Content-Type', 'text/plain; charset=utf-8');
          response.status(404).send('Not Found');
          return;
        }

        // 防御 //evil.com 等协议相对开放重定向，确保 Location 严格保持在单斜杠站内路径
        const safeRedirectPath = /^\/(?!\/)/.test(request.path) ? request.path : currentAdminPath;
        const previewParam = typeof request.query?.__boss_web_preview === 'string' ? request.query.__boss_web_preview.trim() : '';
        if (previewParam === 'off') {
          response.setHeader('Set-Cookie', previewCookie('', 0));
          response.setHeader('Cache-Control', 'no-store');
          response.setHeader('Location', safeRedirectPath);
          response.status(302).end();
          return;
        }
        if (previewParam && options.webReleases) {
          const actor = await resolveSessionActor(request.headers);
          const resolved = actor ? await options.webReleases.resolvePreview(previewParam, actor) : null;
          response.setHeader('Cache-Control', 'no-store');
          response.setHeader('Referrer-Policy', 'no-referrer');
          response.setHeader('Set-Cookie', resolved ? previewCookie(previewParam, 900) : previewCookie('', 0));
          response.setHeader('Location', safeRedirectPath);
          response.status(302).end();
          return;
        }

        let resolvedHtml: { html: string; releaseHeader: string; preview: boolean } | null = null;
        const previewTokenCookie = readCookies(request.headers).get(previewCookieName);
        if (previewTokenCookie && options.webReleases) {
          const actor = await resolveSessionActor(request.headers);
          const preview = actor ? await options.webReleases.resolvePreview(previewTokenCookie, actor) : null;
          if (preview) {
            resolvedHtml = { html: preview.html, releaseHeader: preview.releaseNo, preview: true };
          } else {
            response.setHeader('Set-Cookie', previewCookie('', 0));
          }
        }
        if (!resolvedHtml) {
          const base = readDefaultIndex();
          if (!base) return next();
          resolvedHtml = { ...base, preview: false };
        }

        const tag = `<meta name="boss-admin-path" content="${currentAdminPath}">`;
        const metaRe = /<meta\b[^>]*\bname=["']boss-admin-path["'][^>]*>/i;
        const injected = metaRe.test(resolvedHtml.html)
          ? resolvedHtml.html.replace(metaRe, tag)
          : resolvedHtml.html.replace(/<\/head>/i, `  ${tag}\n</head>`);
        response.setHeader('Cache-Control', 'no-store');
        response.setHeader('Content-Type', 'text/html; charset=utf-8');
        response.setHeader('X-Boss-Web-Release', resolvedHtml.releaseHeader);
        if (resolvedHtml.preview) response.setHeader('X-Boss-Web-Preview', 'true');
        response.status(200).send(request.method === 'HEAD' ? '' : injected);
      })().catch(() => next());
    });
  }
  return app;
}
