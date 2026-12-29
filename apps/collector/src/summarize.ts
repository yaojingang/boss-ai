import { createHash } from 'node:crypto';
import { redactText } from '../../../packages/contracts/src/collector.js';
import type { CollectorSessionSnippet } from '../../../packages/contracts/src/llm-settings.js';
import type { SessionAggregate } from './parse.js';

export interface SessionSummaryPayload {
  readonly taskSummary: string;
  readonly taskStatus: 'done' | 'doing';
  readonly nextSteps: readonly string[];
  readonly summarySource: 'collector_llm' | 'collector_rule';
}

const DOING_WITHIN_MS = 2 * 3_600_000;
const SHORT_ACK = /^(好|好的|可以|继续|行|嗯|收到|明白|谢谢|感谢|ok|okay|yes|yep|sure|go|continue|done|thanks|thx)[!！。.~～?？]*$/i;
const CONVERSATIONAL_PREFIX = /^(?:(?:好的|嗯|那个|然后|接着|另外|顺便|还有|首先|现在)[，,、\s]*)*(?:(?:以这个为例|参考这个|按这个|在这个基础上|针对这个|关于这个)[，,：:\s]*)*(?:(?:你把|请你把|帮我把|请帮我把|麻烦把|请|帮我|请帮我|麻烦帮我|我觉得可以|我觉得|我想|需要|麻烦|看一下|帮忙看一下|帮忙)[，,：:\s]*)*/;
const VAGUE_OPENING = /^(?:把这个|这个|它|上面这个|这个模块呢?|解决一下|处理一下|改一下|优化一下|看看)[吧呢呀吗啊，,。.\s]*$/;
const DONE_CUES = /(已完成|已修复|已解决|已实现|已更新|已补齐|已部署|已提交|全部通过|测试通过|验证通过|已生成|已创建|已清理|已迁移|done|completed|fixed)/i;
const DOING_CUES = /(下一步|待办|待处理|待补齐|尚未|还未|还需要|进行中|待确认|待验证|阻塞|todo|next step|remaining)/i;
const NEXT_STEP_RE = /(?:下一步|后续待办|待办|后续需要|还需要|接下来(?:需要|可以)?)[:：]?\s*([^\n。！？;；]{4,60})/;

/** 去掉围栏代码块，只保留自然语言结论，防止代码片段混入摘要。 */
export function stripCodeBlocks(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]{1,80}`/g, match => match.slice(1, -1))
    .replace(/\s+/g, ' ')
    .trim();
}

/** 挑选最具信息量的用户消息（首条 + 最多 3 条非寒暄的后续输入），脱敏并限长。 */
export function selectSubstantiveMessages(messages: readonly string[], maxCount = 4): string[] {
  const picked: string[] = [];
  const seen = new Set<string>();
  for (const raw of messages) {
    const cleaned = redactText(stripCodeBlocks(raw), 220);
    if (!cleaned) continue;
    if (picked.length > 0 && (cleaned.length < 4 || SHORT_ACK.test(cleaned))) continue;
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    picked.push(cleaned);
    if (picked.length >= maxCount) break;
  }
  return picked;
}

export function cleanAssistantConclusion(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const stripped = stripCodeBlocks(raw);
  return redactText(stripped, 320);
}

export function buildSessionSnippet(session: SessionAggregate): CollectorSessionSnippet {
  const userMessages = session.userMessages && session.userMessages.length > 0
    ? session.userMessages.slice(0, 4).map(text => redactText(text, 220)).filter((text): text is string => Boolean(text))
    : session.promptSummary ? [redactText(session.promptSummary, 220)!].filter(Boolean) : [];
  const assistantConclusion = cleanAssistantConclusion(session.assistantConclusion);
  return {
    externalId: session.externalId,
    tool: session.tool,
    project: session.project,
    turns: session.turns,
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    userMessages,
    ...(assistantConclusion ? { assistantConclusion } : {}),
  };
}

export function snippetHash(snippet: CollectorSessionSnippet, revision: string): string {
  return createHash('sha256').update(JSON.stringify({ revision, snippet })).digest('hex').slice(0, 32);
}

function cleanClause(raw: string): string {
  return raw
    .replace(/\[([^\]]*)\]\([^)]*\)/g, (_, label: string) => (/^https?:\/\//.test(label.trim()) ? '' : label))
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\[\s*\]|\[(?=\s|$)|\]\(?/g, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/^[#>*\-–—•·\d.、\s]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function trimSentence(text: string, maxLen = 36): string {
  const chars = [...text];
  if (chars.length <= maxLen) return text.replace(/[，,、：:；;]+$/, '');
  const slice = chars.slice(0, maxLen).join('');
  // 优先在句末或逗号处自然收口，避免把词截成半截
  for (const sep of ['。', '！', '？', '；', '，', ',']) {
    const idx = slice.lastIndexOf(sep);
    if (idx >= 12) return slice.slice(0, idx);
  }
  return slice.replace(/[，,、：:；;]+$/, '');
}

function extractSentenceFromText(raw: string): string | null {
  const cleaned = cleanClause(raw);
  if (!cleaned) return null;
  const sentences = cleaned.split(/[。！？!?\n]+/).map(part => part.trim()).filter(Boolean);
  for (const sentence of sentences) {
    const stripped = sentence.replace(CONVERSATIONAL_PREFIX, '').trim();
    if (!stripped || stripped.length < 4 || VAGUE_OPENING.test(stripped) || SHORT_ACK.test(stripped)) continue;
    return trimSentence(stripped, 36);
  }
  const fallback = cleaned.replace(CONVERSATIONAL_PREFIX, '').trim();
  if (!fallback || VAGUE_OPENING.test(fallback)) return null;
  return trimSentence(fallback, 36);
}

/** 团队模型不可用时的本机规则一句话总结：优先用助手结论，其次清洗用户核心诉求并按完整分句收口。 */
export function summarizeSessionLocally(session: SessionAggregate, now: Date = new Date()): SessionSummaryPayload {
  const conclusion = cleanAssistantConclusion(session.assistantConclusion);
  const candidates: string[] = [];
  if (conclusion) {
    // 去掉“下一步：...”之后的主结果句
    const mainConclusion = conclusion.split(/(?:下一步|后续待办|待办)[:：]/)[0] ?? conclusion;
    const fromConclusion = extractSentenceFromText(mainConclusion);
    if (fromConclusion) candidates.push(fromConclusion);
  }
  for (const msg of session.userMessages ?? []) {
    const fromUser = extractSentenceFromText(msg);
    if (fromUser) candidates.push(fromUser);
  }
  if (session.promptSummary) {
    const fromPrompt = extractSentenceFromText(session.promptSummary);
    if (fromPrompt) candidates.push(fromPrompt);
  }

  const taskSummary = candidates[0] ?? `${session.project} 会话处理`;
  const nextSteps: string[] = [];
  if (conclusion) {
    const match = conclusion.match(NEXT_STEP_RE);
    if (match?.[1]) {
      const cleanNext = redactText(cleanClause(match[1]), 40);
      if (cleanNext && cleanNext.length >= 4) nextSteps.push(cleanNext);
    }
  }

  const endedMs = Date.parse(session.endedAt);
  const recentlyActive = Number.isFinite(endedMs) && now.getTime() - endedMs < DOING_WITHIN_MS;
  const hasDoingCue = Boolean(conclusion && DOING_CUES.test(conclusion)) || nextSteps.length > 0;
  const hasDoneCue = Boolean(conclusion && DONE_CUES.test(conclusion));
  const taskStatus: 'done' | 'doing' = hasDoingCue
    ? 'doing'
    : hasDoneCue
      ? 'done'
      : recentlyActive ? 'doing' : 'done';

  return {
    taskSummary,
    taskStatus,
    nextSteps,
    summarySource: 'collector_rule',
  };
}
