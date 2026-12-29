-- 扩展本机采集器支持的主流 AI 工作台与客户端工具集合（Top 10 + 业务系统 API）。
ALTER TABLE boss.ai_sessions DROP CONSTRAINT ai_sessions_tool_valid;
ALTER TABLE boss.ai_sessions ADD CONSTRAINT ai_sessions_tool_valid CHECK (
  tool IN (
    'codex',
    'claude_code',
    'antigravity',
    'gemini_cli',
    'cursor',
    'workbuddy',
    'opencode',
    'cline',
    'qwen_code',
    'kimi_code',
    'api'
  )
);
