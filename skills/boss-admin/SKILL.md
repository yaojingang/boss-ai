---
name: boss-admin
display_name: BOSS AI 超级管理员助手与页面在线迭代
description: 通过 boss-admin CLI 执行 BOSS AI 超级管理员专属全量后台管理、全栈远程代码发版与前端页面快速在线迭代升级。支持超级管理员设备码授权（OS Keychain 凭据保护与多环境 Profile）、15 个业务页面源码精准定位、本地门禁校验（web verify）、CAS 增量分片热发布、超管专属在线预览（Preview）、零停机原子切流（Promote）、差异对比（Diff）、秒级回滚与安全清理，以及与管理员 Web 后台完全对齐的成员/部门/角色/AI 工作台/设备策略/接入源与密钥/Skill 与个人令牌/消息推送/价值模型与价目重评/任务复核/日报/OKR/审计/后台路径/SSH 远端拉代码构建蓝绿发版管理。仅限组织级超级管理员（system_admin）使用；普通员工日常汇报交由 boss-report，非超管角色一律拦截。
version: "2.1.0"
---

# BOSS AI 超级管理员 CLI 与页面在线迭代助手（`boss-admin`）

面向 BOSS AI 超级管理员（组织级 `system_admin`，持有 `boss.cli.admin` 与 `boss.web.deploy`）的统一运维与页面快速迭代技能。内含零依赖独立 CLI（`scripts/boss-admin.mjs`），在仓库内也可使用 `npm run boss-admin -- ...`。

## 1. 意图路由

| 用户诉求 | 必读参考 | 核心命令 |
| --- | --- | --- |
| 超管设备码登录、OS 凭据自检、多环境 Profile、查看/吊销令牌、本人改密 | [接入与安全授权](references/onboarding.md) | `auth storage-check / login / whoami / tokens / passwd / logout` |
| **修改/优化/升级 BOSS AI 页面并通过 CLI 快速热发布上线、预览、切流、对比或回滚** | [页面在线迭代与发布 SOP](references/page-iteration-workflow.md) | `web status / verify / deploy / preview / promote / releases / inspect / diff / rollback / prune` |
| 成员/部门/角色、工作台/推送/价值模型/接入源/Skill/设备策略、任务复核/OKR/审计、后台路径、**SSH 远端拉代码构建与全栈蓝绿发版** | [全量管理员命令参考](references/commands.md) | `users / grants / departments / workbenches / devices / sources / skills / push / model / overview / usage / tasks / digests / okr / audit / site / release` |

## 2. 执行与安全红线

1. **仅限超级管理员**：`boss-admin` 全链路（设备码核对/审批、令牌签发、鉴权、前端热发布）严格限定组织级 `system_admin`；普通员工、部门负责人、纯老板账号会被服务端与 `/cli-auth` 页面直接拦截（`403`）。
2. **先查状态再操作**：执行页面发布、切流或写操作前，先运行：
   ```bash
   node scripts/boss-admin.mjs auth whoami --json
   node scripts/boss-admin.mjs web status --json
   ```
   确认目标环境（`--profile` / `server`）、超管身份、`admin:deploy` Scope 与线上当前版本。
3. **预览先行、确认后切流**：`web deploy` 默认提交至**超管隔离预览槽位（`staged`）**并输出专属在线预览链接，对现网普通用户零影响；经预览验收或获用户明确确认后，再执行 `web promote <releaseNo>` 切流上线（仅当用户明确要求直发时才传 `--prod`）。
4. **严禁明文密码与凭据泄露**：所有设密/改密必须走 `--password-stdin`；绝不读取、打印或上传本机 Keychain、`~/.boss-admin/credentials.json` 或 `--token-file` 内容。
5. **高危操作二次确认与幂等**：`web promote`、`web rollback`、`web prune`、`site set-admin-path`、`users delete`、`departments delete`、`release deploy/rollback` 执行前必须确认目标对象并附带独立 `--request-id <UUID>`（删除操作先 `--dry-run` 再传 `--confirm <ID>`）。
6. **防前后端漂移**：若 `web deploy` 提示 `BOSS_ADMIN_SCHEMA_SKEW`，说明本地仓库含尚未上线的新数据库迁移，**禁止盲目 `--allow-schema-skew`**，应先走全栈蓝绿/维护发版升级后端后再热更前端。
