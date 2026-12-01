-- 组织统一控制摘要上传；设备仅上报计数和固定诊断码。
ALTER TABLE boss.orgs ADD COLUMN upload_prompt_summaries boolean NOT NULL DEFAULT true;
GRANT UPDATE (upload_prompt_summaries) ON boss.orgs TO boss_runtime;

ALTER TABLE boss.devices
  ADD COLUMN pending_sessions integer NOT NULL DEFAULT 0 CHECK (pending_sessions BETWEEN 0 AND 1000000),
  ADD COLUMN pending_usage_rows integer NOT NULL DEFAULT 0 CHECK (pending_usage_rows BETWEEN 0 AND 100000000),
  ADD COLUMN parse_errors integer NOT NULL DEFAULT 0 CHECK (parse_errors BETWEEN 0 AND 1000000),
  ADD COLUMN last_error varchar(32) CHECK (last_error IN ('upload_failed','rejected')),
  ADD COLUMN diagnostics_at timestamptz;
