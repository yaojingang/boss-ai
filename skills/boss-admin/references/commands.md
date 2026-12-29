# BOSS AI 超级管理员全量 CLI 命令速查（与 Web 管理后台 1:1 对齐）

假设 `CLI="node ~/.agents/skills/boss-admin/scripts/boss-admin.mjs"`（仓库内亦可用 `npm run boss-admin --`）。所有命令支持 `--profile <name>`、`--project-root <dir>`、`--json`。

## 1. 认证与凭据

```bash
$CLI auth storage-check --json
$CLI auth login --server https://boss.example.com [--admin-path /ops] [--name "MacBook"] [--scopes ...]
$CLI auth whoami --json
$CLI auth status --json
$CLI auth tokens list --json
$CLI auth tokens revoke <tokenId> --json
printf '%s\n%s\n' "$OLD_PASS" "$NEW_PASS" | $CLI auth passwd --password-stdin --json
$CLI auth logout [--local-only] --json
```

## 2. 前端页面在线迭代与热发布（纯 HTTPS，无需 SSH，秒级预览与切流）

```bash
$CLI web status --json
$CLI web verify [--pages overview,dashboard,workbenches] [--e2e] [--skip-build] --json
$CLI web deploy [--preview|--prod] [--skip-build] [--pages ...] [--note "..."] [--request-id <uuid>] [--dry-run] --json
$CLI web preview <releaseNo|releaseId> --json
$CLI web promote <releaseNo|releaseId> [--request-id <uuid>] [--dry-run] --json
$CLI web releases [--limit 30] --json
$CLI web inspect <releaseNo|releaseId> --json
$CLI web diff <from|builtin> <to> --json
$CLI web rollback [releaseNo|releaseId|builtin] [--request-id <uuid>] [--dry-run] --json
$CLI web prune [--keep 10] [--dry-run] --json
```

## 3. 全栈代码线上更新、蓝绿发布、备份与恢复演练（本机或 SSH 远端一键执行）

```bash
# 远端服务器一键拉取最新 Git 代码 + 构建新镜像 + 蓝绿零停机切流（要求数据库迁移清单不变）
$CLI release deploy \
  --target ssh://deploy@prod.example.com/srv/boss-prod \
  --repo /opt/boss-ai \
  --image boss-ai:0.2.0 \
  --git-pull --build

# 单独在本机或远端构建镜像
$CLI release build --tag boss-ai:0.2.0
$CLI release build --tag boss-ai:0.2.0 --target ssh://deploy@prod.example.com/srv/boss-prod --repo /opt/boss-ai --git-pull

# 查看部署槽位状态、秒级回切上一槽位、立即触发备份与隔离恢复演练
$CLI release status --target ssh://deploy@prod.example.com/srv/boss-prod --repo /opt/boss-ai
$CLI release rollback --target ssh://deploy@prod.example.com/srv/boss-prod --repo /opt/boss-ai
$CLI release backup --target ssh://deploy@prod.example.com/srv/boss-prod --repo /opt/boss-ai
$CLI release restore-check --target ssh://deploy@prod.example.com/srv/boss-prod --repo /opt/boss-ai --file /srv/boss-prod/backups/boss-xxx.dump
```

## 4. 成员、角色与部门管理

```bash
$CLI users list [--q "关键词"] [--limit 50] --json
printf '%s\n' "$INIT_PASS" | $CLI users create --kind human --name "姓名" --email staff@example.com [--dept <deptId>] --password-stdin --json
$CLI users create --kind agent --name "交付 Agent" --owner <ownerMemberId> --json
$CLI users update <memberId> [--name "新姓名"] [--dept <deptId>] [--owner <ownerId>] [--status active|disabled] --json
printf '%s\n' "$NEW_PASS" | $CLI users reset-password <memberId> --password-stdin --json
$CLI users delete <memberId> --dry-run --json
$CLI users delete <memberId> --confirm <memberId> --json

$CLI grants list <memberId> --json
$CLI grants add <memberId> --role system_admin|boss|department_lead [--dept <deptId>] --json
$CLI grants revoke <grantId> --json

$CLI departments list --json
$CLI departments create --name "研发部" [--parent <parentDeptId>] --json
$CLI departments delete <deptId> --confirm <deptId> --json
```

## 5. AI 工作台、本机采集设备策略、系统接入、Skill 与个人令牌管理

```bash
# AI 工作台（Top 20 + 自定义工具 CRUD 与本机探测）
$CLI workbenches list --json
$CLI workbenches create --key kiro_ide --name "AWS Kiro" --vendor "AWS" --log-paths "~/.kiro/sessions" [--preset jsonl_generic] --json
$CLI workbenches update kiro_ide --enabled false --json
$CLI workbenches test codex --json
$CLI workbenches delete kiro_ide --confirm kiro_ide --json

# 采集器设备、配对码、组织摘要隐私开关与单设备采集规则
$CLI devices list [--member <memberId>] --json
$CLI devices pair-code --json
$CLI devices privacy --upload-prompts false --json
$CLI devices policy <deviceId> --file policy.json --json
$CLI devices remove <deviceId> --json

# 系统接入源、API Key、Git 产出认领与猎看 GEO 对账
$CLI sources list --json
$CLI sources create --kind system --name "CRM 系统" --json
$CLI sources create --kind github --name "核心仓库" --repository org/repo --project boss-ai --json
$CLI sources keys <sourceId> --json
$CLI sources issue-key <sourceId> --name "生产上报" --scopes events:write,usage:write [--members id1,id2] --json
$CLI sources revoke-key <keyId> --json
$CLI sources artifacts <sourceId> [--unclaimed] --json
$CLI sources claim-artifact <sourceId> <artifactId> --member <memberId> --json
$CLI sources liekan-status --json
$CLI sources liekan-reconcile --date 2026-12-12 --json
$CLI sources liekan-pull [--date 2026-12-12] --json

# Skill 注册表与个人访问令牌
$CLI skills list --json
$CLI skills register --source <sourceId> --file manifest.json --json
$CLI skills runs <skillId> --json
$CLI skills tokens --json
$CLI skills create-token --name "Codex 汇报" [--member <agentId>] --json
$CLI skills revoke-token <tokenId> --json
```

## 6. 消息推送、价值模型、价目表、任务复核、日报、OKR、审计与后台路径

```bash
# 消息推送规则、预算阈值、测试发送、重发与飞书通讯录同步
$CLI push status --json
$CLI push rule daily_digest --enabled true --time 18:30 --json
$CLI push budget --limit 5000 --json   # 单位：整数分；传 none 取消阈值
$CLI push test --json
$CLI push retry <outboxId> --json
$CLI push feishu-sync --json

# 价值模型、模型价目表与历史范围重评
$CLI model list --json
$CLI model create --file value-model.json --json
$CLI model activate <version> --base-version <currentVersion> --json
$CLI model prices --json
$CLI model create-price-book --file price-book.json --json
$CLI model reassessments --json
$CLI model reassess --from 2026-12-01 --to 2026-12-07 --json

# 团队总览、用量、任务人工复核、日报生成确认、OKR 管理与审计查询
$CLI overview --days 7 --json
$CLI usage summary --days 7 [--tool codex|claude_code|api] --json
$CLI usage sessions --days 7 --limit 30 --json
$CLI tasks list --days 7 [--grade A|B|C|D] [--member <memberId>] --json
$CLI tasks review <taskId> --grade A --score 92 --reason "核心架构交付" --json
$CLI tasks reviews <taskId> --json
$CLI digests get [--date YYYY-MM-DD] [--member <memberId>] --json
$CLI digests generate --date YYYY-MM-DD [--member <memberId>] --json
$CLI digests confirm --date YYYY-MM-DD [--member <memberId>] --json
$CLI okr list [--period "2026 Q4"] --json
$CLI okr create-objective --file objective.json --json
$CLI okr update-objective <id> --file patch.json --json
$CLI okr create-kr <objectiveId> --file kr.json --json
$CLI okr check-in <krId> --file checkin.json --json
$CLI okr create-project --file project.json --json
$CLI okr create-task --file task.json --json
$CLI audit list [--action web_release.promoted] [--actor <memberId>] [--limit 50] --json

# 自定义后台访问路径
$CLI site status --json
$CLI site set-admin-path /ops-console --dry-run --json
$CLI site set-admin-path /ops-console --json
# 宿主机/容器紧急重置：npm run ops -- site:reset-admin-path /
```
