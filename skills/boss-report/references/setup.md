# BOSS AI 员工主动汇报 Skill（`boss-report`）部署与接入指南

## 第 1 步：下载并安装 `boss-report` Skill

在 BOSS AI 网页 **「Skill 接入」** 页面点击 **「下载 boss-report.zip」** 解压至本机工作台技能目录，或直接在终端运行一行命令从线上服务器安装：

```bash
# Codex / Cursor / Antigravity 通用目录
mkdir -p ~/.agents/skills && curl -fsSL "https://<你的BOSS-AI域名>/api/skills/packages/boss-report.tgz" | tar -xz -C ~/.agents/skills

# Claude Code 目录（可选）
mkdir -p ~/.claude/skills && curl -fsSL "https://<你的BOSS-AI域名>/api/skills/packages/boss-report.tgz" | tar -xz -C ~/.claude/skills
```

Skill 包内已内置零依赖独立脚本 `scripts/boss-report.mjs`（需要 Node.js 24），**员工电脑无需克隆服务端代码或执行 `npm install`**。

## 第 2 步：创建并保存本人（或所负责 Agent）的个人访问令牌

1. 登录 BOSS AI 网页 **「Skill 接入 → 个人访问令牌」**，输入名称并选择绑定成员（本人或本人负责的 Agent），点击「创建个人令牌」。
2. 将仅显示一次的令牌保存为本机仅当前用户可读的 `0600` 权限文件：
   ```bash
   mkdir -p ~/.boss-report && chmod 700 ~/.boss-report
   printf '%s\n' '<粘贴你的个人令牌>' > ~/.boss-report/token
   chmod 600 ~/.boss-report/token
   ```

## 第 3 步：配置 MCP 服务或直接通过独立 CLI 调用

### 方式 A：接入 MCP（推荐 Claude Code / Cursor / Codex 使用）

在客户端的 `mcpServers` 配置中加入：

```json
{
  "mcpServers": {
    "boss-report": {
      "command": "node",
      "args": ["/Users/dev/.agents/skills/boss-report/scripts/boss-report.mjs", "mcp"],
      "env": {
        "BOSS_REPORT_API_URL": "https://<你的BOSS-AI域名>",
        "BOSS_REPORT_TOKEN_FILE": "/Users/dev/.boss-report/token"
      }
    }
  }
}
```

> 将 `/Users/dev` 替换为你本机的用户主目录绝对路径。`stdout` 仅传输标准 MCP 消息，错误输出至 `stderr`。远程生产地址必须使用 HTTPS。

### 方式 B：独立 CLI 直接调用

```bash
export BOSS_REPORT_API_URL="https://<你的BOSS-AI域名>"
export BOSS_REPORT_TOKEN_FILE="$HOME/.boss-report/token"

# 查看帮助
node ~/.agents/skills/boss-report/scripts/boss-report.mjs --help

# 查询本人今日或指定日期日报
node ~/.agents/skills/boss-report/scripts/boss-report.mjs digest --date 2026-12-13

# 主动汇报任务（从文件或标准输入读取 JSON）
node ~/.agents/skills/boss-report/scripts/boss-report.mjs report --file task.json
```

## 第 4 步：汇报字段与安全边界

- JSON 字段：`external_id`（同一任务保持稳定）、`idempotency_key`（每次更新独立稳定，重试保持不变）、`title`、`project`、`status`（`done` 或 `doing`），可选 `occurred_at`、`session_id`、`artifacts`（`{ title, kind: "doc"|"deploy"|"report"|"file", url }[]`）、`next`（最多 5 条）。
- 服务端自动剥离产出链接中的查询串与片段，避免误存临时访问凭据。
- 令牌仅允许绑定成员的主动汇报与本人日报查询；成员停用、Agent 更换负责人、令牌到期或吊销后立即失效。已确认日报保持冻结。
