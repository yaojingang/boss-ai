import { FeishuCardCallbacks } from '../../../packages/push/src/feishu-card-callbacks.js';
import { loadFeishuCallbackConfig } from '../../../packages/push/src/feishu-callback-protocol.js';
import { DigestCardService } from '../../../packages/work/src/digest-cards.js';
import { SystemUsageService } from '../../../packages/ingest/src/system-usage.js';
import { lockWorkDate, requestWorkRefresh } from '../../../packages/work/src/reports.js';
import { PriceBookService } from '../../../packages/pricing/src/books.js';
import { repriceUsage } from '../../../packages/ingest/src/costs.js';
import { repriceTaskCosts } from '../../../packages/work/src/costs.js';
import { loadGitWebhooks } from '../../../packages/ingest/src/git-protocol.js';
import { GitWebhookService } from '../../../packages/ingest/src/git-webhooks.js';
import { EvidenceService } from '../../../packages/work/src/evidence.js';
import { PersonalTokenCredentials } from '../../../packages/authn/src/personal-tokens.js';
import { PersonalAccessService } from '../../../packages/iam/src/personal-access.js';
import { SkillsService } from '../../../packages/skills/src/service.js';
import { ReportService } from '../../../packages/work/src/reports.js';
import { Redis } from 'ioredis';
import pg from 'pg';
import { DashboardService } from '../../../packages/analytics/src/dashboard.js';
import { OverviewService } from '../../../packages/analytics/src/overview.js';
import { FeishuApp, loadFeishuAppConfig } from '../../../packages/push/src/feishu-app.js';
import { MemberDigestService } from '../../../packages/push/src/member-digests.js';
import { FeishuBot, loadFeishuBotConfig } from '../../../packages/push/src/feishu.js';
import { PushService } from '../../../packages/push/src/service.js';
import { SmtpChannel, loadSmtpConfig } from '../../../packages/push/src/email.js';
import { WeeklyReviewService } from '../../../packages/push/src/weekly-review.js';
import { AdminCliTokenCredentials } from '../../../packages/authn/src/admin-cli-tokens.js';
import { AuthService, DEFAULT_AUTH_SETTINGS } from '../../../packages/authn/src/auth-service.js';
import { DeviceCredentials } from '../../../packages/authn/src/devices.js';
import { ApiKeyCredentials } from '../../../packages/authn/src/api-keys.js';
import { SourceService } from '../../../packages/ingest/src/sources.js';
import { AdminCliService } from '../../../packages/iam/src/admin-cli.js';
import { MemberService } from '../../../packages/iam/src/members.js';
import { SiteSettingsService } from '../../../packages/iam/src/site-settings.js';
import { WebReleaseService } from '../../../packages/iam/src/web-releases.js';
import { DeviceService } from '../../../packages/ingest/src/devices.js';
import { IngestService } from '../../../packages/ingest/src/ingest.js';
import { LocalSyncService } from '../../../packages/ingest/src/local-sync.js';
import { WorkbenchService } from '../../../packages/ingest/src/workbenches.js';
import { UsageService } from '../../../packages/ingest/src/usage.js';
import { DigestService } from '../../../packages/work/src/digests.js';
import { LlmSettingsService } from '../../../packages/work/src/llm-settings.js';
import { SessionSummarizerService } from '../../../packages/work/src/session-summarizer.js';
import { ValueModelService } from '../../../packages/work/src/value-models.js';
import { ReassessmentService } from '../../../packages/work/src/reassessments.js';
import { loadLlmConfig, OpenAiDigestModel } from '../../../packages/work/src/openai.js';
import { DigestPipeline } from '../../../packages/work/src/pipeline.js';
import { createApplication } from './application.js';
import { loadApiConfig } from './config.js';
import { RedisRateLimiter } from './http/rate-limit.js';
import { createReadinessProbes } from './readiness.js';
import { createLocalCollectorPort } from './local-collector.js';
import { loadLiekanConfig } from '../../../packages/integrations/src/liekan/protocol.js';
import { LiekanService } from '../../../packages/integrations/src/liekan/service.js';
import { LiekanOidc } from '../../../packages/integrations/src/liekan/oidc.js';
import { OkrService } from '../../../packages/okr/src/service.js';
import { readOkrDirectory } from '../../../packages/iam/src/okr-directory.js';
import { readOkrWork } from '../../../packages/work/src/okr-work.js';

const config = loadApiConfig(process.env);
const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
const authPool = new pg.Pool({ connectionString: config.authDatabaseUrl, max: 5 });
const redis = new Redis(config.redisUrl, { lazyConnect: false, maxRetriesPerRequest: 2 });
const auth = new AuthService(authPool, { ...DEFAULT_AUTH_SETTINGS, ...config.session });
const adminCliCredentials = new AdminCliTokenCredentials(authPool);
const members = new MemberService(pool, auth, adminCliCredentials);
const site = new SiteSettingsService(pool, { defaultAdminPath: config.adminPath, locked: config.adminPathLocked });
const redisStore = {
  put: async (key: string, value: string, ttl: number) => { await redis.set(key, value, 'EX', ttl); },
  get: (key: string) => redis.get(key),
  take: (key: string) => redis.getdel(key),
};
const webReleases = new WebReleaseService(pool, config.webLiveDir, {
  store: redisStore,
  site,
  webDistDir: config.webDistDir,
  serverAppVersion: process.env.npm_package_version ?? '0.1.0',
  serverRevision: process.env.BOSS_REVISION ?? 'local',
});
const adminCli = new AdminCliService(pool, adminCliCredentials, redisStore);
const llm = loadLlmConfig(process.env);
const llmSettings = new LlmSettingsService(pool, {
  encryptionSecret: process.env.BOSS_LLM_SETTINGS_SECRET || config.databaseUrl,
  envFallback: llm,
});
const sessionSummarizer = new SessionSummarizerService(pool, llmSettings);
const devices = new DeviceService(pool, new DeviceCredentials(authPool), () => new Date(), (client, orgId) => llmSettings.collectorHint(client, orgId));
const localCollector = config.localCollectorHome ? createLocalCollectorPort({
  directory: config.localCollectorHome, port: config.port, authenticate: token => devices.authenticate(token),
}) : null;
const feishu = loadFeishuBotConfig(process.env);
const feishuAppConfig = loadFeishuAppConfig(process.env);
const feishuCallbackConfig = loadFeishuCallbackConfig(process.env);
const digestCards = new DigestCardService();
const memberDigests = feishuAppConfig ? new MemberDigestService(pool, new FeishuApp(feishuAppConfig, redis), feishuCallbackConfig ? { orgId: feishuCallbackConfig.orgId, read: (client, actor, date) => digestCards.read(client, actor, date) } : undefined) : null;
const smtp = loadSmtpConfig(process.env);
const weeklyReview = smtp ? new WeeklyReviewService(new SmtpChannel(smtp)) : null;
const gitRegistry = loadGitWebhooks(process.env);
const evidence = new EvidenceService(pool);
const reports = new ReportService(pool);
const sources=new SourceService(pool,new ApiKeyCredentials(authPool),()=>new Date(),gitRegistry,{lock:lockWorkDate,request:requestWorkRefresh});
const liekanConfig=loadLiekanConfig(process.env);
const liekan=new LiekanService(pool,liekanConfig,sources,evidence);
const oidc=new LiekanOidc(liekanConfig,auth,{
  put:async(key,value,ttl)=>{await redis.set(key,value,'EX',ttl);},
  take:key=>redis.getdel(key),
});
const pipeline = new DigestPipeline(pool, llm ? new OpenAiDigestModel(llm) : null, { llmResolver: orgId => llmSettings.resolveForOrg(orgId) });
const push = new PushService(pool, feishu ? new FeishuBot(feishu) : null, process.env.BOSS_PUBLIC_URL?.replace(/\/+$/, '') || null, () => new Date(), memberDigests, weeklyReview, liekan, (client, orgId) => pipeline.quota(client, orgId), () => site.getAdminPath());
const app = await createApplication({
  okr: new OkrService(pool,{directory:readOkrDirectory,work:readOkrWork}),
  site,
  adminCli,
  webReleases,
  ...(config.webDistDir ? { webDistDir: config.webDistDir } : {}),
  feishuCallbacks: new FeishuCardCallbacks(pool, feishuCallbackConfig, digestCards, process.env.BOSS_PUBLIC_URL?.replace(/\/+$/, '') || null, () => new Date(), (client, orgId) => site.getAdminPathForClient(client, orgId)),
  trustProxy: process.env.NODE_ENV === 'production',
  probes: createReadinessProbes(pool, redis), auth, members, cookieSecure: config.cookieSecure,
  devices,
  liekan,oidc,
  localSync: new LocalSyncService(localCollector),
  workbenches: new WorkbenchService(pool, localCollector),
  ingest: new IngestService(pool),
  usage: new UsageService(pool),
  systemUsage: new SystemUsageService(pool,{lock:lockWorkDate,request:requestWorkRefresh}), sources,
  evidence,
  reports,
  skills: new SkillsService(pool,reports),
  personalAccess: new PersonalAccessService(pool,new PersonalTokenCredentials(authPool)),
  git: new GitWebhookService(pool, gitRegistry, evidence),
  limiter: new RedisRateLimiter(redis),
  dashboard: new DashboardService(pool),
  overview: new OverviewService(pool,()=>new Date(),liekan,(client,memberId)=>push.schedule(client,memberId)),
  push,
  digests: new DigestService(pool, pipeline,()=>new Date(),(client,memberId)=>push.schedule(client,memberId)),
  llmSettings,
  sessionSummarizer,
  valueModels: new ValueModelService(pool),
  priceBooks: new PriceBookService(pool,{reprice:async(tx,scope)=>{await repriceUsage(tx,scope);await repriceTaskCosts(tx,scope);}}),
  reassessments: new ReassessmentService(pool, pipeline),
});

let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  await app.close();
  await Promise.allSettled([pool.end(), authPool.end(), redis.quit()]);
};
process.once('SIGTERM', () => void shutdown());
process.once('SIGINT', () => void shutdown());

await app.listen(config.port, config.host);
process.stdout.write(`BOSS AI API listening on http://${config.host}:${config.port}（任务识别：${llm ? `模型 ${llm.model}` : '规则，未配置模型'}）\n`);
