# BOSS AI 前端页面在线迭代升级与热发布 SOP

## 1. 架构原理（CAS 增量 + 超管预览 + 零停机切流）

- **3 步 CAS 增量上传**：`prepare` 清单握手去重 → `uploads/:uploadId/blobs/:sha256` 仅传变更文件（自动 ≤512KB 分片，穿透任意反代/WAF 体积限制）→ `commit` 校验完整 Vite 依赖闭包与防外部脚本注入后落盘不可变版本 `WEB-YYYYMMDD-HHMMSS-xxxx`。
- **超管专属在线预览（Preview）**：默认发布为 `staged` 预览态，不改变现网 `current.json`；超管凭 15 分钟 Redis 预览令牌在真实线上数据下验收（响应头 `X-Boss-Web-Preview: true`），普通用户完全无感。
- **零停机原子切流与秒级回滚**：`web promote` 原子更新 `current.json` 并输出 `X-Boss-Web-Release: WEB-...` 响应头；发现任何异常，`web rollback` 秒级无损回退至上一版、指定版本或镜像内置基线 `builtin`。
- **全栈发版自动协同**：后续执行全量 Docker 蓝绿发布（`release deploy`）时，部署引擎会自动将 `web-live` 复位为新镜像 `builtin`，避免旧热更包覆盖新版本。

## 2. 15 个业务页面源码与测试映射矩阵

当用户要求迭代、优化或修复任意页面时，按此表精准定位文件与门禁测试：

| `--pages` 标识 | 页面名称 | 路由 | 核心源码文件 | 组件测试 | Edge 主操作用例 |
| --- | --- | --- | --- | --- | --- |
| `overview` | 团队总览 | `/overview` | `apps/web/src/overview.tsx` | `apps/web/tests/shell.test.tsx` | `tests/web/shell.spec.mjs` |
| `dashboard` | 数据看板 | `/dashboard` | `apps/web/src/dashboard.tsx`, `dashboard-data.ts`, `dashboard-insights.ts`, `dashboard-okr.tsx`, `dashboard.css` | `apps/web/tests/dashboard.test.tsx` | `tests/web/dashboard.spec.mjs` |
| `digest` | 员工日报 | `/digest` | `apps/web/src/digest.tsx`, `sync-refresh.tsx`, `digest-sync-modal.tsx`, `digest-sync.css` | `apps/web/tests/digest.test.tsx` | `tests/web/digest.spec.mjs` |
| `usage` | Token 用量 | `/usage` | `apps/web/src/usage.tsx`, `stack-bars.tsx` | `apps/web/tests/usage.test.tsx` | `tests/web/usage.spec.mjs` |
| `tasks` | 任务与价值 | `/tasks` | `apps/web/src/tasks.tsx`, `task-table.tsx`, `review-history.tsx` | `apps/web/tests/tasks.test.tsx`, `task-evidence.test.tsx`, `review-history.test.tsx` | `tests/web/tasks.spec.mjs` |
| `okr` | OKR 管理 | `/okr` | `apps/web/src/okr.tsx`, `okr-forms.tsx`, `okr-shared.tsx`, `okr-gantt.tsx`, `okr.css` | `apps/web/tests/okr.test.tsx`, `okr-forms.test.tsx`, `okr-conflicts.test.tsx` | `tests/web/okr.spec.mjs` |
| `projects` | 关键项目 | `/projects` | `apps/web/src/okr.tsx`, `okr-gantt.tsx`, `okr.css` | `apps/web/tests/okr.test.tsx`, `okr-gantt.test.tsx` | `tests/web/okr.spec.mjs` |
| `key-tasks` | 关键任务 | `/key-tasks` | `apps/web/src/okr.tsx`, `okr-forms.tsx`, `okr.css` | `apps/web/tests/okr.test.tsx`, `okr-forms.test.tsx` | `tests/web/okr.spec.mjs` |
| `systems` | 系统接入 | `/systems` | `apps/web/src/systems.tsx`, `systems.css`, `git-source.tsx`, `liekan.tsx` | `apps/web/tests/systems.test.tsx`, `git-source.test.tsx`, `liekan.test.tsx` | `tests/web/systems.spec.mjs` |
| `skills` | Skill 接入 | `/skills` | `apps/web/src/skills.tsx` | `apps/web/tests/skills.test.tsx` | `tests/web/skills.spec.mjs` |
| `collectors` | AI 工作台采集 | `/collectors` | `apps/web/src/collector.tsx` | `apps/web/tests/collector.test.tsx` | `tests/web/collector.spec.mjs` |
| `workbenches` | AI 工作台 | `/workbenches` | `apps/web/src/workbenches.tsx` | `apps/web/tests/workbenches.test.tsx` | `tests/web/workbenches.spec.mjs` |
| `push` | 推送与总结 | `/push` | `apps/web/src/push.tsx` | `apps/web/tests/push.test.tsx` | `tests/web/push.spec.mjs` |
| `model` | 价值模型 | `/model` | `apps/web/src/value-models.tsx`, `price-books.tsx`, `reassessments.tsx` | `apps/web/tests/value-models.test.tsx`, `price-books.test.tsx`, `reassessments.test.tsx` | `tests/web/model.spec.mjs` |
| `members` | 成员与权限 | `/members` | `apps/web/src/members.tsx` | `apps/web/tests/members.test.tsx` | `tests/web/members.spec.mjs` |

> 公共壳层与样式位于 `apps/web/src/app.tsx`、`routes.ts`、`styles.css`、`icons.tsx`、`charts/*`。改动时须保持与 `prototype/` 一致的视觉风格与 1440px / 375px 响应式布局，不引入假数据，所有按钮必须接通真实接口或禁用说明原因。

## 3. 6 步标准页面迭代升级流程

### Step 1：核对超管身份与线上当前基线

```bash
CLI="node ~/.agents/skills/boss-admin/scripts/boss-admin.mjs"
$CLI auth whoami --json
$CLI web status --json
```

核对返回中的 `enabled: true`、`effectiveSource`、`activeReleaseNo` 与 `schemaVersion`。

### Step 2：修改页面源码并补充/更新组件测试

根据第 2 节映射表修改对应页面代码及测试（遵循先测试后实现）。

### Step 3：运行本地一键质量门禁

```bash
$CLI web verify --pages dashboard,overview --json
# 若涉及关键交互或布局大改，追加 --e2e 跑对应 Edge 用例：
$CLI web verify --pages dashboard --e2e --json
```

门禁自动依次执行：`typecheck` → 对应页面组件测试 → `vite build` → Vite 依赖闭包与外部脚本安全检查。

### Step 4：CAS 增量上传至超管隔离预览槽位（默认模式）

```bash
REQ_ID="$(uuidgen | tr '[:upper:]' '[:lower:]')"
$CLI web deploy \
  --preview \
  --skip-build \
  --pages dashboard,overview \
  --note "优化数据看板筛选交互与移动端排版" \
  --request-id "$REQ_ID" \
  --json
```

- 返回结果包含新版本 `release.releaseNo`、增量复用统计 `uploadStats`（`reusedBlobs`/`uploadedBlobs`）以及 15 分钟有效的 `previewUrl`。
- 将 `previewUrl` 提供给超级管理员在浏览器验收（退出预览只需访问 `?__boss_web_preview=off`）。
- 也可先用 `$CLI web diff builtin <releaseNo> --json` 或 `$CLI web diff <oldNo> <newNo> --json` 核对文件与体积变更。

### Step 5：验收通过后原子切流上线

获超级管理员确认后执行切流（若用户一开始明确要求直接上线，可在 Step 4 直接传 `--prod`）：

```bash
PROMOTE_ID="$(uuidgen | tr '[:upper:]' '[:lower:]')"
$CLI web promote <releaseNo> --request-id "$PROMOTE_ID" --json
```

核对返回中的 `active: true` 与自动探测的 `liveReleaseHeader === <releaseNo>`。

### Step 6：异常秒级回滚与定期清理

```bash
# 立即回滚至上一稳定版本
$CLI web rollback --request-id "$(uuidgen | tr '[:upper:]' '[:lower:]')" --json

# 精确回滚至指定版本或镜像内置基线
$CLI web rollback WEB-20261212-160000-abcd --json
$CLI web rollback builtin --json

# 预览并清理超过保留窗口的旧版本与孤立资产（默认保留最近 10 版 + 活跃版 + 24h 预览版）
$CLI web prune --keep 10 --dry-run --json
$CLI web prune --keep 10 --json
```
