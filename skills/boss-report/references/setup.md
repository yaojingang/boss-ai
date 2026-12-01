# 接入说明

在 BOSS AI“Skill 接入”页创建个人令牌，选择本人或本人负责的 Agent。令牌只在创建时显示一次；默认有效期 90 天，可以提前吊销。将令牌保存为当前用户可读的文件，权限设为 `0600`；本机项目开发凭据保存在 `.local/dev/`。服务器地址使用 `BOSS_REPORT_API_URL`，默认 `http://127.0.0.1:5198`；远程连接使用 HTTPS。

项目根目录安装依赖后，CLI 可通过 `npm run boss-report -- --help` 查看用法。`report` 从标准输入或 `--file` 指定的 JSON 文件读取任务；`digest --date YYYY-MM-DD` 查询本人日报。

JSON 字段：`external_id`、`idempotency_key`、`title`、`project`、`status`（`done` 或 `doing`），可选 `occurred_at`、`session_id`、`artifacts`、`next`。`artifacts` 每项为 `title`、`kind`（`doc`、`deploy`、`report`、`file`）、`url`；`next` 最多 5 条。无 `occurred_at` 时使用首次接收时间；重试保持原 JSON。服务端移除链接中的查询串和片段，避免保存访问凭据。

MCP 使用 stdio，客户端命令配置为 `node`，参数为已构建项目的绝对路径 `dist/apps/report/src/cli.js` 和 `mcp`，环境变量设置 `BOSS_REPORT_API_URL` 与 `BOSS_REPORT_TOKEN_FILE`。开发时也可使用 `npm run --silent boss-report -- mcp`，工作目录设为项目根目录。stdout 只传 MCP 消息，错误写入 stderr。

令牌绑定的 Agent 更换负责人、本人或发行人被停用、令牌到期或吊销后，后续请求立即失效。个人令牌仅允许主动汇报与查询绑定成员的日报，团队查询继续使用 Web 中已有权限。
