-- 管理员 CLI 令牌支持永不过期（expires_at 为 NULL 表示长期有效，直至手动吊销、改密、停用或降权）。
ALTER TABLE boss_auth.admin_cli_tokens
  ALTER COLUMN expires_at DROP NOT NULL,
  DROP CONSTRAINT admin_cli_tokens_expiry_valid,
  ADD CONSTRAINT admin_cli_tokens_expiry_valid CHECK (expires_at IS NULL OR expires_at > created_at);
