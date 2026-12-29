import { loadFeishuCallbackConfig } from '../../../packages/push/src/feishu-callback-protocol.js';
import { DigestCardService } from '../../../packages/work/src/digest-cards.js';
import { Redis } from 'ioredis';
import pg from 'pg';
import { LlmSettingsService } from '../../../packages/work/src/llm-settings.js';
import { loadLlmConfig, OpenAiDigestModel } from '../../../packages/work/src/openai.js';
import { DigestPipeline } from '../../../packages/work/src/pipeline.js';
import { refreshDigests } from '../../../packages/work/src/scheduler.js';
import { ReassessmentService } from '../../../packages/work/src/reassessments.js';
import { FeishuApp, loadFeishuAppConfig } from '../../../packages/push/src/feishu-app.js';
import { MemberDigestService } from '../../../packages/push/src/member-digests.js';
import { FeishuBot, loadFeishuBotConfig } from '../../../packages/push/src/feishu.js';
import { runPushCycle } from '../../../packages/push/src/service.js';
import { SmtpChannel, loadSmtpConfig } from '../../../packages/push/src/email.js';
import { WeeklyReviewService } from '../../../packages/push/src/weekly-review.js';
import { loadConfig } from './config.js';
import { startSystemWorker } from './system-worker.js';
import { loadLiekanConfig } from '../../../packages/integrations/src/liekan/protocol.js';
import { LiekanService } from '../../../packages/integrations/src/liekan/service.js';
import { integrationSource,touchIntegration } from '../../../packages/ingest/src/sources.js';
import { EvidenceService } from '../../../packages/work/src/evidence.js';
import { SiteSettingsService } from '../../../packages/iam/src/site-settings.js';

const config = loadConfig(process.env);
const liekanConfig=loadLiekanConfig(process.env);
// BullMQ 的阻塞连接要求 maxRetriesPerRequest 为 null。
const connection = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 4 });
const site = new SiteSettingsService(pool, { defaultAdminPath: config.adminPath, locked: config.adminPathLocked });
const llm = loadLlmConfig(process.env);
const llmSettings = new LlmSettingsService(pool, {
  encryptionSecret: process.env.BOSS_LLM_SETTINGS_SECRET || config.databaseUrl,
  envFallback: llm,
});
const pipeline = new DigestPipeline(pool, llm ? new OpenAiDigestModel(llm) : null, { llmResolver: orgId => llmSettings.resolveForOrg(orgId) });
const feishu = loadFeishuBotConfig(process.env);
const feishuAppConfig = loadFeishuAppConfig(process.env);
const feishuCallbackConfig = loadFeishuCallbackConfig(process.env);
const digestCards = new DigestCardService();
const memberDigests = feishuAppConfig ? new MemberDigestService(pool, new FeishuApp(feishuAppConfig, connection), feishuCallbackConfig ? { orgId: feishuCallbackConfig.orgId, read: (client, actor, date) => digestCards.read(client, actor, date) } : undefined) : null;
const smtp = loadSmtpConfig(process.env);
const weeklyReview = smtp ? new WeeklyReviewService(new SmtpChannel(smtp)) : null;
const bot = feishu ? new FeishuBot(feishu) : null;
const appUrl = process.env.BOSS_PUBLIC_URL?.replace(/\/+$/, '') || null;
const log = (message: string) => process.stderr.write(`${new Date().toISOString()} ${message}\n`);
const liekan=new LiekanService(pool,liekanConfig,{integrationSource,touchIntegration},new EvidenceService(pool));
const worker = await startSystemWorker(connection, {
  ...(liekanConfig?.gateway?{sources:{pull:()=>liekan.pullDue()}}:{}),
  reassessments: { process: () => new ReassessmentService(pool, pipeline).processNext() },
  digests: {
    refresh: async () => {
      const result = await refreshDigests(pool, pipeline, new Date(), log);
      process.stdout.write(`${new Date().toISOString()} digest refresh: ${result.runs} runs, ${result.failures} failures\n`);
      return result;
    },
  },
  push: {
    cycle: async () => {
      const result = await runPushCycle(pool, bot, appUrl, new Date(), memberDigests, weeklyReview, liekan, () => site.getAdminPath());
      if (result.queued || result.delivered) process.stdout.write(`${new Date().toISOString()} push: ${result.queued} queued, ${result.delivered} delivered\n`);
      return result;
    },
  },
});

let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  await worker.close();
  await Promise.allSettled([connection.quit(), pool.end()]);
};
process.once('SIGTERM', () => void shutdown());
process.once('SIGINT', () => void shutdown());
process.stdout.write(`BOSS AI worker started（任务识别：${llm ? `模型 ${llm.model}` : '规则，未配置模型'}；飞书群机器人：${bot ? '已接通' : '未接通'}）\n`);
