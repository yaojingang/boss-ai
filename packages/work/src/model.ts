import type { DigestOutput } from '../../contracts/src/tasks.js';
import type { ValueModel } from '../../contracts/src/value-models.js';

/** 交给模型的候选任务：只有项目名、脱敏的指令摘要/会话一句话总结和统计数字，没有对话原文。 */
export interface CandidateInput {
  readonly index: number;
  readonly events?: readonly { readonly action: string; readonly title: string }[];
  readonly project: string;
  readonly prompts: readonly string[];
  /** 采集器本机按会话逐条生成的一句话任务总结。 */
  readonly sessionSummaries?: readonly string[];
  /** 采集器本机按会话提取的后续待办。 */
  readonly sessionNextSteps?: readonly string[];
  readonly sessions: number;
  readonly subAgentSessions: number;
  readonly turns: number;
  readonly tokens: number;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly evidence?: readonly { readonly title: string; readonly kind: 'commit' | 'pr' | 'doc' | 'deploy' | 'report' | 'file' | 'collection' | 'publish' }[];
}

export interface DigestInput {
  readonly date: string;
  readonly member: string;
  readonly candidates: readonly CandidateInput[];
  readonly valueModel: ValueModel;
}

export interface ModelResult {
  readonly externalRequestId?: string;
  readonly output: DigestOutput;
  readonly promptTokens?: number;
  readonly completionTokens?: number;
}

/** 任务识别与价值评估模型：P0 使用自配的 OpenAI 兼容端点，测试使用假实现。 */
export interface DigestModel {
  readonly name: string;
  readonly promptVersion: string;
  complete(input: DigestInput): Promise<ModelResult>;
}
