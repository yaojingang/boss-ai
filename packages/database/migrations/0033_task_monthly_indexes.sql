-- 加速自然月全员工作任务求和统计、按项目分组日志与任务会话明细下钻。

CREATE INDEX tasks_org_date_member_status_public_idx
  ON boss.tasks (org_id, local_date, member_id, status)
  WHERE NOT private;

CREATE INDEX tasks_org_member_date_project_public_idx
  ON boss.tasks (org_id, member_id, local_date, project)
  WHERE NOT private;

CREATE INDEX task_sessions_org_task_idx
  ON boss.task_sessions (org_id, task_id);
