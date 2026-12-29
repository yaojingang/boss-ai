import { z } from 'zod';

export type WorkbenchRegion = 'global' | 'cn';
export type WorkbenchCategory = 'cli' | 'ide' | 'desktop' | 'extension';
export type WorkbenchProtocol = 'jsonl' | 'json' | 'sqlite' | 'markdown';
export type CustomWorkbenchPreset = 'jsonl_generic' | 'json_chat' | 'sqlite_generic';
export type TokenFidelity = 'exact' | 'session_total' | 'estimated';

export interface BuiltinWorkbenchSpec {
  readonly key: BuiltinTool;
  readonly name: string;
  readonly vendor: string;
  readonly region: WorkbenchRegion;
  readonly category: WorkbenchCategory;
  readonly color: string;
  readonly protocol: WorkbenchProtocol;
  readonly tokenFidelity: TokenFidelity;
  readonly models: readonly string[];
  readonly pathHint: string;
  readonly logPaths: readonly string[];
  readonly docsUrl: string;
  readonly changelogUrl: string;
  readonly updateMechanism: string;
  readonly connectivityPrinciple: string;
}

export const BUILTIN_TOOLS = [
  'codex',
  'claude_code',
  'antigravity',
  'gemini_cli',
  'cursor',
  'workbuddy',
  'opencode',
  'cline',
  'roo_code',
  'qwen_code',
  'kimi_code',
  'windsurf',
  'trae',
  'github_copilot',
  'goose',
  'augment',
  'aider',
  'continue_dev',
  'amp',
  'cherry_studio',
] as const;

export type BuiltinTool = (typeof BUILTIN_TOOLS)[number];

export const BUILTIN_WORKBENCHES: readonly BuiltinWorkbenchSpec[] = [
  {
    key: 'codex',
    name: 'Codex',
    vendor: 'OpenAI',
    region: 'global',
    category: 'cli',
    color: '#0f62fe',
    protocol: 'jsonl',
    tokenFidelity: 'exact',
    models: ['GPT-6 / GPT-5', 'o3 / o4-mini', 'Codex'],
    pathHint: '~/.codex/sessions',
    logPaths: ['~/.codex/sessions/YYYY/MM/DD/*.jsonl(.zst)'],
    docsUrl: 'https://developers.openai.com/codex',
    changelogUrl: 'https://github.com/openai/codex/releases',
    updateMechanism: '跟踪 GitHub Releases 的 rollout JSONL 事件格式（session_meta / turn_context / token_count）；解析异常时自动上报 parseErrors 并保留原始文件待兼容版本重扫。',
    connectivityPrinciple: '按修改时间扫描 ~/.codex/sessions（支持 Node 内置 zstd 解压 .jsonl.zst），对累计 token_count 做相邻差值切分到整点小时桶，并按 parent_thread_id 关联子 Agent 会话。',
  },
  {
    key: 'claude_code',
    name: 'Claude Code',
    vendor: 'Anthropic',
    region: 'global',
    category: 'cli',
    color: '#eb6834',
    protocol: 'jsonl',
    tokenFidelity: 'exact',
    models: ['Claude Opus', 'Claude Sonnet', 'Claude Haiku'],
    pathHint: '~/.claude/projects',
    logPaths: ['~/.claude/projects/<project>/*.jsonl', '~/.claude/projects/<project>/<session>/subagents/*.jsonl'],
    docsUrl: 'https://docs.anthropic.com/en/docs/claude-code/overview',
    changelogUrl: 'https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md',
    updateMechanism: '跟踪 Anthropic 官方 CHANGELOG 的 transcript JSONL 字段变更；流式事件按 message.id + requestId 幂等去重，新增字段向后兼容。',
    connectivityPrinciple: '将主会话 JSONL 与 subagents/*.jsonl 合并为同一文件组解析，提取 input / output / cache_read / cache_creation 精确 Token，按项目目录与三层隐私策略本机过滤后上报。',
  },
  {
    key: 'antigravity',
    name: 'Antigravity',
    vendor: 'Google DeepMind',
    region: 'global',
    category: 'ide',
    color: '#4285f4',
    protocol: 'jsonl',
    tokenFidelity: 'exact',
    models: ['Gemini 4', 'Gemini 3 / 2.5', 'Claude / 多模型'],
    pathHint: '~/.gemini/antigravity/brain',
    logPaths: ['~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl'],
    docsUrl: 'https://antigravity.google/docs',
    changelogUrl: 'https://antigravity.google/changelog',
    updateMechanism: '关注 Antigravity 官方更新日志中的 transcript.jsonl 结构演进（USER_INPUT / PLANNER_RESPONSE / tool_calls）；严格按 LF/CRLF 切行防止特殊 Unicode 分隔符断行。',
    connectivityPrinciple: '读取 transcript.jsonl 的 PLANNER_RESPONSE 精确 input_tokens / output_tokens / cache_read_tokens，解包 <USER_REQUEST> 摘要，并从 tool_calls 文件路径向上回溯 .git 根目录自动归属项目。',
  },
  {
    key: 'gemini_cli',
    name: 'Gemini CLI',
    vendor: 'Google',
    region: 'global',
    category: 'cli',
    color: '#1a73e8',
    protocol: 'jsonl',
    tokenFidelity: 'exact',
    models: ['Gemini 2.5 Pro', 'Gemini 2.5 Flash', 'Gemini 3'],
    pathHint: '~/.gemini/tmp/*/chats',
    logPaths: ['~/.gemini/tmp/<project>/chats/*.json', '~/.gemini/tmp/<project>/chats/*.jsonl'],
    docsUrl: 'https://github.com/google-gemini/gemini-cli#readme',
    changelogUrl: 'https://github.com/google-gemini/gemini-cli/releases',
    updateMechanism: '跟踪 google-gemini/gemini-cli Releases，同时兼容旧版全量 session-*.json 与新版增量 $set 快照 .jsonl，按消息 id 去重避免重复计数。',
    connectivityPrinciple: '读取 chats 会话日志与同级 .project_root 映射真实项目目录，将 tokens.input（扣减 cached）、output、thoughts、tool、cached 汇总到小时桶。',
  },
  {
    key: 'cursor',
    name: 'Cursor',
    vendor: 'Anysphere',
    region: 'global',
    category: 'ide',
    color: '#111827',
    protocol: 'sqlite',
    tokenFidelity: 'exact',
    models: ['Claude', 'GPT', 'Gemini', 'DeepSeek'],
    pathHint: 'Cursor/User/globalStorage/state.vscdb',
    logPaths: [
      '~/Library/Application Support/Cursor/User/globalStorage/state.vscdb',
      '~/.config/Cursor/User/globalStorage/state.vscdb',
      '~/AppData/Roaming/Cursor/User/globalStorage/state.vscdb',
    ],
    docsUrl: 'https://docs.cursor.com',
    changelogUrl: 'https://www.cursor.com/changelog',
    updateMechanism: '跟踪 Cursor Changelog 的 state.vscdb（cursorDiskKV）键值变更；采用 Node 内置 node:sqlite 只读模式并监听 -wal 文件变化，绝不锁库。',
    connectivityPrinciple: '只读关联 cursorDiskKV 中的 composerData:<id> 与 bubbleId:<id>:*，提取每轮对话的 tokenCount（inputTokens / outputTokens）、modelInfo 与工作区路径。',
  },
  {
    key: 'workbuddy',
    name: 'WorkBuddy',
    vendor: '腾讯',
    region: 'cn',
    category: 'desktop',
    color: '#07c160',
    protocol: 'sqlite',
    tokenFidelity: 'session_total',
    models: ['混元 Hunyuan', 'DeepSeek', 'Kimi', 'GLM'],
    pathHint: '~/.workbuddy/workbuddy.db',
    logPaths: ['~/.workbuddy/workbuddy.db', '~/.workbuddy-ai/workbuddy.db', '~/AppData/Roaming/WorkBuddy/workbuddy.db'],
    docsUrl: 'https://www.workbuddy.ai',
    changelogUrl: 'https://www.workbuddy.ai/changelog',
    updateMechanism: '同步兼容 ~/.workbuddy 与新版 ~/.workbuddy-ai 的 Drizzle SQLite 表结构，动态检测 sessions 列定义防止客户端升级后缺列报错。',
    connectivityPrinciple: '只读关联 workbuddy.db 的 sessions 与 session_usage 表，提取模型名、cwd 工作目录、会话标题、credit_json 轮次与 used 总 Token 汇总入库。',
  },
  {
    key: 'opencode',
    name: 'OpenCode',
    vendor: 'OpenCode / SST',
    region: 'global',
    category: 'cli',
    color: '#7c3aed',
    protocol: 'json',
    tokenFidelity: 'exact',
    models: ['Claude', 'GPT', 'Gemini', 'DeepSeek', '本地模型'],
    pathHint: '~/.local/share/opencode/storage',
    logPaths: ['~/.local/share/opencode/storage/session/**/*.json', '~/.local/share/opencode/storage/message/<sessionId>/*.json'],
    docsUrl: 'https://opencode.ai/docs',
    changelogUrl: 'https://github.com/sst/opencode/releases',
    updateMechanism: '跟踪 sst/opencode Releases 的 storage/session 与 storage/message JSON 结构更新，保留 parentID 子会话层级。',
    connectivityPrinciple: '按 sessionId 聚合 session 元数据与 message/*.json，精确提取 tokens.input / output / reasoning / cache.read / cache.write 与项目目录。',
  },
  {
    key: 'cline',
    name: 'Cline',
    vendor: 'Cline Bot Inc.',
    region: 'global',
    category: 'extension',
    color: '#d97706',
    protocol: 'json',
    tokenFidelity: 'exact',
    models: ['Claude', 'GPT', 'Gemini', 'DeepSeek', 'OpenRouter'],
    pathHint: '~/.cline/data/tasks · globalStorage/saoudrizwan.claude-dev',
    logPaths: [
      '~/.cline/data/tasks/*/ui_messages.json',
      '~/Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev/tasks/*/ui_messages.json',
      '~/Library/Application Support/Cursor/User/globalStorage/saoudrizwan.claude-dev/tasks/*/ui_messages.json',
      '~/Library/Application Support/Trae/User/globalStorage/saoudrizwan.claude-dev/tasks/*/ui_messages.json',
    ],
    docsUrl: 'https://docs.cline.bot',
    changelogUrl: 'https://github.com/cline/cline/releases',
    updateMechanism: '跟踪 cline/cline Releases 的 ui_messages.json 与 task_metadata.json 字段，跨 VS Code / Cursor / Windsurf / Trae 自动探测插件目录。',
    connectivityPrinciple: '解析 ui_messages.json 中 api_req_started 事件的 tokensIn / tokensOut / cacheReads / cacheWrites，并提取 <task> 与工作目录上下文。',
  },
  {
    key: 'roo_code',
    name: 'Roo Code',
    vendor: 'Roo Code',
    region: 'global',
    category: 'extension',
    color: '#e11d48',
    protocol: 'json',
    tokenFidelity: 'exact',
    models: ['Claude', 'GPT', 'Gemini', 'DeepSeek', 'Qwen'],
    pathHint: '~/.roo/data/tasks · globalStorage/rooveterinaryinc.roo-cline',
    logPaths: [
      '~/.roo/data/tasks/*/ui_messages.json',
      '~/Library/Application Support/Code/User/globalStorage/rooveterinaryinc.roo-cline/tasks/*/ui_messages.json',
      '~/Library/Application Support/Cursor/User/globalStorage/rooveterinaryinc.roo-cline/tasks/*/ui_messages.json',
    ],
    docsUrl: 'https://docs.roocode.com',
    changelogUrl: 'https://github.com/RooCodeInc/Roo-Code/releases',
    updateMechanism: '独立跟踪 RooCodeInc/Roo-Code Releases，与 Cline 分开计量归因，兼容 task_metadata.json 模型用量字段。',
    connectivityPrinciple: '自动发现多 IDE 下的 rooveterinaryinc.roo-cline/tasks 目录，解析 api_req_started 的输入、输出与缓存读写 Token。',
  },
  {
    key: 'qwen_code',
    name: 'Qwen Code',
    vendor: '阿里通义',
    region: 'cn',
    category: 'cli',
    color: '#6366f1',
    protocol: 'jsonl',
    tokenFidelity: 'exact',
    models: ['Qwen3-Coder', 'Qwen-Max', 'Qwen-Plus'],
    pathHint: '~/.qwen/projects · ~/.qwen/tmp',
    logPaths: ['~/.qwen/projects/<cwd>/chats/*.jsonl', '~/.qwen/tmp/<project>/chats/*.json'],
    docsUrl: 'https://qwenlm.github.io/qwen-code-docs/',
    changelogUrl: 'https://github.com/QwenLM/qwen-code/releases',
    updateMechanism: '跟踪 QwenLM/qwen-code Releases，同时支持新版 projects/*/chats/*.jsonl 与旧版 tmp/*/chats/*.json 双格式。',
    connectivityPrinciple: '读取会话中的 usage / usageMetadata / tokens 字段及 cwd 目录信息，按模型与小时桶聚合上传。',
  },
  {
    key: 'kimi_code',
    name: 'Kimi Code',
    vendor: '月之暗面',
    region: 'cn',
    category: 'cli',
    color: '#0891b2',
    protocol: 'jsonl',
    tokenFidelity: 'exact',
    models: ['Kimi K2', 'Kimi K2 Thinking', 'Kimi K3'],
    pathHint: '~/.kimi-code/sessions · ~/.kimi/sessions',
    logPaths: ['~/.kimi-code/sessions/**/wire.jsonl', '~/.kimi/sessions/**/wire.jsonl'],
    docsUrl: 'https://www.kimi.com/coding/docs',
    changelogUrl: 'https://github.com/MoonshotAI/kimi-cli/releases',
    updateMechanism: '跟踪 MoonshotAI/kimi-cli Releases，同时扫描 ~/.kimi-code 与 ~/.kimi 目录下的 wire.jsonl / context.jsonl 及 state.json。',
    connectivityPrinciple: '结合会话级 state.json（work_dir / model / title）与 wire.jsonl 逐条事件中的 prompt_tokens / completion_tokens / cached_tokens 汇总上报。',
  },
  {
    key: 'windsurf',
    name: 'Windsurf',
    vendor: 'Codeium',
    region: 'global',
    category: 'ide',
    color: '#0ea5e9',
    protocol: 'sqlite',
    tokenFidelity: 'estimated',
    models: ['SWE-1', 'Claude', 'GPT', 'Gemini'],
    pathHint: '~/.codeium/windsurf · Windsurf/User/globalStorage/state.vscdb',
    logPaths: [
      '~/Library/Application Support/Windsurf/User/globalStorage/state.vscdb',
      '~/.config/Windsurf/User/globalStorage/state.vscdb',
      '~/.codeium/windsurf/cascade/*.json',
    ],
    docsUrl: 'https://docs.windsurf.com',
    changelogUrl: 'https://windsurf.com/changelog',
    updateMechanism: '跟踪 Windsurf Changelog 的 Cascade 存储结构变化；优先解析本地 SQLite/JSON 中的 token 字段，若走云端加密 .pb 建议联动网关补齐精确 Token。',
    connectivityPrinciple: '只读扫描 Windsurf state.vscdb 与 ~/.codeium/windsurf 下的 JSON 会话记录，提取可解析的会话用量、模型与工作目录。',
  },
  {
    key: 'trae',
    name: 'Trae',
    vendor: '字节跳动',
    region: 'cn',
    category: 'ide',
    color: '#14b8a6',
    protocol: 'sqlite',
    tokenFidelity: 'estimated',
    models: ['豆包 Doubao', 'DeepSeek', 'Claude', 'GPT'],
    pathHint: 'Trae/User/globalStorage/state.vscdb · ~/.trae',
    logPaths: [
      '~/Library/Application Support/Trae/User/globalStorage/state.vscdb',
      '~/.config/Trae/User/globalStorage/state.vscdb',
      '~/AppData/Roaming/Trae/User/globalStorage/state.vscdb',
    ],
    docsUrl: 'https://docs.trae.ai',
    changelogUrl: 'https://www.trae.ai/changelog',
    updateMechanism: '跟踪 Trae 官方更新日志的 AI Chat / Solo Coder 存储键演变；对本地未落盘精确 Token 的云端托管模式建议同时接入统一 API 网关。',
    connectivityPrinciple: '只读读取 Trae state.vscdb 的 ItemTable 聊天/Agent 会话键与工作区记录，提取结构化会话用量与模型信息。',
  },
  {
    key: 'github_copilot',
    name: 'GitHub Copilot',
    vendor: 'GitHub / Microsoft',
    region: 'global',
    category: 'extension',
    color: '#334155',
    protocol: 'json',
    tokenFidelity: 'estimated',
    models: ['GPT-4.1 / GPT-5', 'Claude Sonnet', 'Gemini', 'o3'],
    pathHint: 'Code/User/workspaceStorage/*/chatSessions · ~/.copilot',
    logPaths: [
      '~/Library/Application Support/Code/User/workspaceStorage/*/chatSessions/*.json',
      '~/.config/Code/User/workspaceStorage/*/chatSessions/*.json',
      '~/.copilot/session-state/**/*.jsonl',
    ],
    docsUrl: 'https://docs.github.com/en/copilot',
    changelogUrl: 'https://github.blog/changelog/label/copilot/',
    updateMechanism: '跟踪 GitHub Copilot Changelog 与 VS Code Chat Session 格式版本，同步支持 VS Code 工作区 chatSessions 与 Copilot CLI session-state。',
    connectivityPrinciple: '解析 chatSessions/*.json 的 requests[]（modelId、timestamp、result.metadata.usage）与工作区 workspace.json 路径；无显式 usage 字段时按请求/响应字符安全估算。',
  },
  {
    key: 'goose',
    name: 'Goose',
    vendor: 'Block',
    region: 'global',
    category: 'cli',
    color: '#475569',
    protocol: 'sqlite',
    tokenFidelity: 'exact',
    models: ['Claude', 'GPT', 'Gemini', 'DeepSeek', 'Ollama'],
    pathHint: '~/.local/share/goose/sessions/sessions.db',
    logPaths: ['~/.local/share/goose/sessions/sessions.db', '~/.local/share/goose/sessions/*.jsonl'],
    docsUrl: 'https://block.github.io/goose/docs/quickstart/',
    changelogUrl: 'https://github.com/block/goose/releases',
    updateMechanism: '跟踪 block/goose Releases 的 SQLite schema_version 迁移；同时兼容新版 sessions.db 与旧版 *.jsonl 会话文件。',
    connectivityPrinciple: '只读查询 sessions.db 的 sessions（working_dir / input_tokens / output_tokens / total_tokens）与 messages 表，精准按项目与小时桶汇总。',
  },
  {
    key: 'augment',
    name: 'Augment Code',
    vendor: 'Augment',
    region: 'global',
    category: 'cli',
    color: '#8b5cf6',
    protocol: 'json',
    tokenFidelity: 'estimated',
    models: ['Claude Sonnet', 'GPT', 'Augment Context Engine'],
    pathHint: '~/.augment/sessions',
    logPaths: ['~/.augment/sessions/*.json'],
    docsUrl: 'https://docs.augmentcode.com',
    changelogUrl: 'https://www.augmentcode.com/changelog',
    updateMechanism: '跟踪 Augment Code / Auggie 更新日志的 ~/.augment/sessions/*.json 会话结构与 chatHistory 字段演进。',
    connectivityPrinciple: '读取 ~/.augment/sessions/*.json 的 sessionId、created/modified 与 chatHistory，优先读取显式 usage 字段，缺失时按对话载荷估算并记录项目路径。',
  },
  {
    key: 'aider',
    name: 'Aider',
    vendor: 'Aider',
    region: 'global',
    category: 'cli',
    color: '#16a34a',
    protocol: 'jsonl',
    tokenFidelity: 'exact',
    models: ['DeepSeek', 'Claude', 'GPT', 'Gemini', 'Qwen'],
    pathHint: '~/.aider.analytics.jsonl',
    logPaths: ['~/.aider.analytics.jsonl', '~/.aider/analytics.jsonl'],
    docsUrl: 'https://aider.chat/docs/',
    changelogUrl: 'https://aider.chat/HISTORY.html',
    updateMechanism: '跟踪 Aider HISTORY.html 的分析日志与 LLM 统计事件格式，自动识别 analytics.jsonl 中的 prompt/completion tokens。',
    connectivityPrinciple: '逐行解析 ~/.aider.analytics.jsonl 的 message_send / llm 事件，按日期会话与模型聚合成小时桶上传。',
  },
  {
    key: 'continue_dev',
    name: 'Continue',
    vendor: 'Continue.dev',
    region: 'global',
    category: 'extension',
    color: '#2563eb',
    protocol: 'json',
    tokenFidelity: 'estimated',
    models: ['Claude', 'GPT', 'DeepSeek', 'Qwen', 'Ollama'],
    pathHint: '~/.continue/sessions · ~/.continue/dev_data',
    logPaths: ['~/.continue/sessions/*.json', '~/.continue/dev_data/**/*.jsonl'],
    docsUrl: 'https://docs.continue.dev',
    changelogUrl: 'https://github.com/continuedev/continue/releases',
    updateMechanism: '跟踪 continuedev/continue Releases 的 sessions JSON 与 dev_data 遥测 JSONL 结构。',
    connectivityPrinciple: '读取 ~/.continue/sessions/*.json 与 dev_data/*.jsonl 中的会话历史、model、workspaceDirectory 与 usage/tokens 指标。',
  },
  {
    key: 'amp',
    name: 'Amp',
    vendor: 'Sourcegraph',
    region: 'global',
    category: 'cli',
    color: '#ea580c',
    protocol: 'json',
    tokenFidelity: 'exact',
    models: ['Claude', 'GPT', 'Gemini'],
    pathHint: '~/.local/share/amp/threads · ~/.amp/threads',
    logPaths: ['~/.local/share/amp/threads/*.json', '~/.amp/threads/*.json'],
    docsUrl: 'https://ampcode.com/manual',
    changelogUrl: 'https://ampcode.com/news',
    updateMechanism: '跟踪 Sourcegraph Amp 更新动态的本地 threads JSON 线程存储与 usageLedger 字段。',
    connectivityPrinciple: '解析本地 threads/*.json 的线程 ID、工作目录、消息列表与 usage/tokenUsage 字段，按模型与小时桶聚合。',
  },
  {
    key: 'cherry_studio',
    name: 'Cherry Studio',
    vendor: 'CherryHQ',
    region: 'cn',
    category: 'desktop',
    color: '#db2777',
    protocol: 'json',
    tokenFidelity: 'exact',
    models: ['DeepSeek', '豆包', 'Kimi', '通义千问', 'GLM', 'MiniMax', 'OpenAI / Claude / Gemini'],
    pathHint: 'CherryStudio/Data/logs · ~/.cherrystudio',
    logPaths: [
      '~/Library/Application Support/CherryStudio/Data/**/*.json',
      '~/.cherrystudio/sessions/*.json',
      '~/.cherrystudio/logs/*.jsonl',
    ],
    docsUrl: 'https://docs.cherry-ai.com',
    changelogUrl: 'https://github.com/CherryHQ/cherry-studio/releases',
    updateMechanism: '跟踪 CherryHQ/cherry-studio Releases 的本地备份与会话导出格式；作为国内主流全模型客户端，支持导出 JSON/JSONL 自动采集或联动网关汇总。',
    connectivityPrinciple: '扫描 Cherry Studio 本地会话导出 JSON / JSONL 日志中的 usage（prompt_tokens / completion_tokens）与模型名，自动映射为统一小时桶用量。',
  },
];

export const BUILTIN_WORKBENCH_MAP: Readonly<Record<BuiltinTool, BuiltinWorkbenchSpec>> = Object.fromEntries(
  BUILTIN_WORKBENCHES.map(item => [item.key, item]),
) as Record<BuiltinTool, BuiltinWorkbenchSpec>;

/** 工具标识：小写字母开头，仅含小写字母/数字/下划线，长度 2–32；保留 api 给业务系统。 */
export const toolKeySchema = z.string().trim().regex(/^[a-z][a-z0-9_]{1,31}$/, '工具标识须以小写字母开头，仅含小写字母、数字和下划线（2–32 字符）');
export const customToolKeySchema = toolKeySchema.refine(
  value => value !== 'api' && !(BUILTIN_TOOLS as readonly string[]).includes(value),
  '该标识与内置工作台或保留字冲突，请换用其他标识',
);

const FORBIDDEN_PATH_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.docker', 'keychains', '.env', '.npmrc', '.pypirc', '.netrc']);

/** 校验用户主目录下的安全相对路径：禁止 .. 越界、禁止系统绝对路径与敏感凭据目录。 */
export function isSafeHomeLogPath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 220) return false;
  if (/[\0\r\n|;&$`]/.test(trimmed)) return false;
  if (/^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) return false;
  const normalized = trimmed.startsWith('~/') ? trimmed.slice(2) : trimmed;
  if (!normalized) return false;
  const segments = normalized.split(/[\\/]+/).filter(Boolean);
  if (!segments.length) return false;
  for (const seg of segments) {
    if (seg === '.' || seg === '..') return false;
    if (FORBIDDEN_PATH_SEGMENTS.has(seg.toLowerCase())) return false;
  }
  return true;
}

export const safeHomePathSchema = z.string().trim().min(2).max(220).refine(
  isSafeHomeLogPath,
  '路径必须以 ~/ 开头（相对用户主目录），且不能包含 .. 或敏感凭据目录',
);

const httpsUrlSchema = z.string().trim().max(300).refine(value => {
  if (!value) return true;
  try {
    const url = new URL(value);
    return url.protocol === 'https:';
  } catch {
    return false;
  }
}, '文档与更新链接必须为有效的 HTTPS 地址');

export const customWorkbenchPresetSchema = z.enum(['jsonl_generic', 'json_chat', 'sqlite_generic']);
export const workbenchRegionSchema = z.enum(['global', 'cn']);
export const workbenchCategorySchema = z.enum(['cli', 'ide', 'desktop', 'extension']);

export const createWorkbenchSchema = z.object({
  key: customToolKeySchema,
  name: z.string().trim().min(1).max(60),
  vendor: z.string().trim().min(1).max(60),
  region: workbenchRegionSchema.default('global'),
  category: workbenchCategorySchema.default('cli'),
  color: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/).default('#4f46e5'),
  preset: customWorkbenchPresetSchema.default('jsonl_generic'),
  logPaths: z.array(safeHomePathSchema).min(1).max(8),
  fileExtensions: z.array(z.string().trim().regex(/^\.[a-z0-9.]{1,12}$/)).min(1).max(6).default(['.jsonl', '.json']),
  docsUrl: httpsUrlSchema.default(''),
  changelogUrl: httpsUrlSchema.default(''),
  updateMechanism: z.string().trim().max(500).default(''),
  connectivityPrinciple: z.string().trim().max(500).default(''),
  models: z.array(z.string().trim().min(1).max(40)).max(10).default([]),
  enabled: z.boolean().default(true),
}).strict();

export const updateWorkbenchSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  vendor: z.string().trim().min(1).max(60).optional(),
  region: workbenchRegionSchema.optional(),
  category: workbenchCategorySchema.optional(),
  color: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  preset: customWorkbenchPresetSchema.optional(),
  logPaths: z.array(safeHomePathSchema).min(1).max(8).optional(),
  fileExtensions: z.array(z.string().trim().regex(/^\.[a-z0-9.]{1,12}$/)).min(1).max(6).optional(),
  docsUrl: httpsUrlSchema.optional(),
  changelogUrl: httpsUrlSchema.optional(),
  updateMechanism: z.string().trim().max(500).optional(),
  connectivityPrinciple: z.string().trim().max(500).optional(),
  models: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
  enabled: z.boolean().optional(),
}).strict();

export type CreateWorkbenchInput = z.infer<typeof createWorkbenchSchema>;
export type UpdateWorkbenchInput = z.infer<typeof updateWorkbenchSchema>;

export interface CustomWorkbenchConfig {
  readonly key: string;
  readonly name: string;
  readonly vendor: string;
  readonly region: WorkbenchRegion;
  readonly category: WorkbenchCategory;
  readonly color: string;
  readonly preset: CustomWorkbenchPreset;
  readonly logPaths: readonly string[];
  readonly fileExtensions: readonly string[];
  readonly docsUrl: string;
  readonly changelogUrl: string;
  readonly updateMechanism: string;
  readonly connectivityPrinciple: string;
  readonly models: readonly string[];
  readonly enabled: boolean;
}

export interface WorkbenchItemView {
  readonly key: string;
  readonly name: string;
  readonly vendor: string;
  readonly region: WorkbenchRegion;
  readonly category: WorkbenchCategory;
  readonly color: string;
  readonly protocol: WorkbenchProtocol;
  readonly preset?: CustomWorkbenchPreset | undefined;
  readonly tokenFidelity: TokenFidelity;
  readonly models: readonly string[];
  readonly pathHint: string;
  readonly logPaths: readonly string[];
  readonly fileExtensions?: readonly string[] | undefined;
  readonly docsUrl: string;
  readonly changelogUrl: string;
  readonly updateMechanism: string;
  readonly connectivityPrinciple: string;
  readonly builtin: boolean;
  readonly enabled: boolean;
  readonly orgStats: {
    readonly sessions30d: number;
    readonly tokens30d: number;
    readonly lastActivityAt: string | null;
  };
}

export interface WorkbenchTestResult {
  readonly key: string;
  readonly name: string;
  readonly status: 'ok' | 'empty' | 'not_found' | 'error';
  readonly matchedPaths: readonly string[];
  readonly discoveredGroups: number;
  readonly parsedSessions: number;
  readonly usageRows: number;
  readonly totalTokens: number;
  readonly parseErrors: number;
  readonly models: readonly string[];
  readonly projects: readonly string[];
  readonly latestActivityAt: string | null;
  readonly elapsedMs: number;
  readonly message: string;
}

export interface ConnectivityStage {
  readonly step: string;
  readonly title: string;
  readonly summary: string;
  readonly detail: string;
}

export const CONNECTIVITY_PIPELINE: readonly ConnectivityStage[] = [
  {
    step: '01',
    title: '本机自动发现与增量签名',
    summary: '按各工作台默认目录 + 管理员自定义路径扫描近 30 天（增量 24 小时）变更文件',
    detail: '支持 JSONL / Zstd / JSON / SQLite（Node 内置 node:sqlite 只读，同步监测 -wal 文件），通过「路径+字节+mtime」签名避免重复解析。',
  },
  {
    step: '02',
    title: '本机只读解析与三层隐私过滤',
    summary: '在员工本机完成 Token 提取、脱敏与白名单/关键词筛选，原始对话永不离开电脑',
    detail: '先拦排除词黑名单，再放行工作项目目录白名单，最后校验混杂目录关键词；指令摘要脱敏密钥/手机号/邮箱并截断至 90 字。',
  },
  {
    step: '03',
    title: '设备令牌鉴权与幂等上报',
    summary: '通过配对换取的个人设备令牌调用 /v1/devices/status、/v1/sessions、/v1/usage',
    detail: '每次心跳自动拉取最新策略与管理员新增的自定义 AI 工具配置；按「工具:会话:模型:整点小时桶」幂等写入，断网暂存本地队列自动重试。',
  },
  {
    step: '04',
    title: '官方格式演进与异常自愈机制',
    summary: '解析错误不写入签名并上报 parseErrors，配合官方文档与 Changelog 持续适配',
    detail: '客户端升级导致字段变更时，采集器保持零崩溃降级并保留文件待新版补采；管理员可随时在后台查看官方文档/更新机制并一键测试日志获取。',
  },
];
