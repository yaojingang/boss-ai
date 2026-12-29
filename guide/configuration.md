# 配置参考

本指南适用于根目录 compose.yaml 的独立安装。蓝绿部署使用独立目录和项目，其服务名与命令见仓库 deploy/README.md。

## 文件与生效方式

| 文件 | 用途 | 生效方式 |
| --- | --- | --- |
| 根目录 .env | 安装身份、域名、证书、端口、镜像与目录 | deploy:setup、Compose 读取 |
| 安装目录 api.env | API 连接、会话与集成 | 重建 API |
| 安装目录 worker.env | Worker 连接、模型与消息 | 重建 Worker |
| 安装目录 owner.env | 初始化与迁移凭据 | 仅独立运维容器读取 |
| 成员电脑 ~/.boss-collector | 配对、项目清单和同步状态 | CLI 维护，后台按轮读取 |

deploy:setup 生成随机口令并保留已有凭据，根 .env 不自动覆盖已生成的运行文件。组织、管理员和地址与已有安装身份不一致时会拒绝。

模型、SMTP、飞书应用与回调等共享配置同步写入 api.env 和 worker.env，再执行：

```bash
docker compose up -d --force-recreate api worker
```

蓝绿实例使用当前槽位服务名或重新发布，不混用根 Compose 命令。配置值留在受限文件中，不写入命令行、Git、公开截图或日志。

## 首次安装变量

| 变量 | 模板默认值或要求 |
| --- | --- |
| BOSS_COMPOSE_PROJECT | boss-ai；不同独立实例使用不同项目名 |
| BOSS_INSTALL_DIR | .local/dev/standalone；首次使用空目录 |
| BOSS_PUBLIC_URL | 用户访问的 HTTPS 站点，包含实际非标准端口 |
| BOSS_TLS_CERT | 覆盖域名的证书完整链文件 |
| BOSS_TLS_KEY | 配对私钥，限制读取权限 |
| BOSS_ADMIN_EMAIL | 首管理员登录账号，默认 `admin`（可为用户名或邮箱） |
| BOSS_ORG_NAME | 示例团队，替换为本公司名称 |
| BOSS_ADMIN_NAME | 管理员 |
| BOSS_BIND_ADDRESS | 127.0.0.1；公网部署按需使用 0.0.0.0 |
| BOSS_HTTP_PORT | 8080；标准公网入口可设 80 |
| BOSS_HTTPS_PORT | 8443；标准 HTTPS 可设 443 |
| BOSS_IMAGE | boss-ai:0.1.0，自建镜像名与标签 |
| BOSS_DEMO_DATA | off；全新演示实例可设 on |

URL 端口和实际入口保持一致。443 通常不写入 URL，8443 需显式包含。默认回环监听仅主机本地可访问，证书由安装者准备与续期。

演示只允许只有首管理员且无业务记录的组织。设为 off 不清除已有演示数据，正式团队使用独立空实例。

## 自动生成的运行参数

- BOSS_DATABASE_URL：业务受限运行账号连接。
- BOSS_AUTH_DATABASE_URL：仅 API 使用的凭据账号连接。
- BOSS_REDIS_URL：Redis 连接与口令。
- BOSS_MIGRATION_DATABASE_URL：仅独立运维容器使用的所有者连接。
- BOSS_API_HOST、BOSS_API_PORT：生产容器监听 0.0.0.0:18600。
- NODE_ENV=production、BOSS_COOKIE_SECURE=true：生产与安全 Cookie。

API、Worker 不使用迁移账号，Worker 不需要凭据连接。数据库与 Redis 无需公开宿主机端口。

## 模型

```dotenv
BOSS_LLM_BASE_URL=https://model.example.com/v1
BOSS_LLM_API_KEY=<供应商提供的密钥>
BOSS_LLM_MODEL=<模型标识>
BOSS_LLM_TIMEOUT_MS=120000
```

前三项缺少任何一项时按规则生成，价值显示“待评估”。地址为兼容 Chat Completions 的 API 前缀，应用追加 /chat/completions；生产端点用 HTTPS，本机回环端点可用 HTTP。

模型需支持 JSON 输出，接收项目名、脱敏摘要、产出标题与类型和统计。默认每组织每天 300 次调用，日报与范围重评共用，在途预留占用当日额度。

端点和密钥在运行配置中填写，权重、重点项目、等级线和价目在网页“价值模型”维护。发布模型版本不直接改写历史评估，范围重评另行提交。

## 飞书群机器人

```dotenv
BOSS_FEISHU_BOT_WEBHOOK=<本公司的机器人Webhook>
BOSS_FEISHU_BOT_SECRET=<启用签名时的密钥>
BOSS_FEISHU_TIMEOUT_MS=10000
```

用于群汇总、预算告警和测试消息。重启后在“推送与总结”设置规则，实际发送测试消息。

## 飞书私聊与卡片交互

```dotenv
BOSS_FEISHU_APP_ID=<本公司的自建应用AppID>
BOSS_FEISHU_APP_SECRET=<本公司的应用密钥>
```

在飞书应用启用机器人，开通 contact:user.id:readonly、im:message:send_as_bot，配置可用范围并发布。在“推送与总结”按企业邮箱同步成员。

卡片内修改与确认另需四项：

- BOSS_FEISHU_CALLBACK_ORG_ID：绑定的 BOSS 组织 UUID。
- BOSS_FEISHU_CALLBACK_TENANT_KEY：飞书租户标识。
- BOSS_FEISHU_VERIFICATION_TOKEN：事件与回调面板的 Verification Token。
- BOSS_FEISHU_ENCRYPT_KEY：同一应用面板的 Encrypt Key。

四项全空时关闭交互，部分填写会启动校验失败。API、Worker 填写同一组值，公网回调示例为 https://boss.example.com/hooks/feishu/card，替换为自己的域名。当前每个部署绑定一个应用、租户和组织，完整步骤见 [系统接入](integrations.md)。

## SMTP

```dotenv
BOSS_SMTP_HOST=smtp.example.com
BOSS_SMTP_PORT=587
BOSS_SMTP_USER=<SMTP账号>
BOSS_SMTP_PASSWORD=<SMTP授权码>
BOSS_SMTP_FROM=report@example.com
```

默认端口 587，非 465 端口要求 STARTTLS，465 使用直接 TLS，本机回环 SMTP 可用于验收。填写任意一项后，其余必需项也需完整。

在“推送与总结”启用“周度价值复盘”，收件人需具有有效老板角色和邮箱。规则默认关闭，默认组织业务时间周一 09:30，汇总上一自然周公开任务。

## Git 与业务接口

管理员登记 GitHub/Gitee 仓库来源，项目名与采集项目目录名一致。BOSS_GIT_WEBHOOKS 只写 API 配置，值为绑定数组：

```json
[{"sourceId":"<来源UUID>","orgId":"<组织UUID>","secret":"<至少32字符的独立随机密钥>"}]
```

重启 API，在 Git 平台配置本站 /hooks/git/来源 UUID 与同一密钥。未知提交身份在来源中认领，每个仓库使用独立来源与密钥。

业务活动、Skill、用量通过网页创建 API Key，按 scope、成员白名单与有效期授权，示例见 [系统接入](integrations.md)。

## 个人汇报与 MCP

- BOSS_REPORT_API_URL：自己的 HTTPS 站点，本机开发默认 http://127.0.0.1:5198。
- BOSS_REPORT_TOKEN_FILE：权限 0600 的个人令牌文件。
- BOSS_REPORT_TOKEN：替代文件配置，两者只选一个。

成员在“Skill 接入”创建本人或负责 Agent 的令牌。入口为 node dist/apps/report/src/cli.js，MCP 在后面加 mcp。个人令牌只允许绑定成员的汇报与日报查询。

## 会话与开发

| 参数 | 默认值与用途 |
| --- | --- |
| BOSS_SESSION_PERSISTENCE | 默认 true（未显式设时长时生效）；启用 400 天自动滑动续期 Cookie，活跃访问自动顺延，退出/改密/停用立即失效；设 false 可切回固定时长 |
| BOSS_SESSION_HOURS | 8，关闭持久会话时的绝对有效小时数 |
| BOSS_SESSION_IDLE_MINUTES | 30，关闭持久会话时的空闲失效分钟数 |
| BOSS_LOCAL_SESSION_PERSISTENCE | 本机 HTTP 开发兼容参数，生产禁止 true |
| BOSS_LOCAL_COLLECTOR_HOME | 本机开发 API 使用的绝对采集配置目录，生产禁止 |
| BOSS_COLLECTOR_HOME | 成员电脑采集目录，默认 ~/.boss-collector |
| BOSS_COLLECTOR_TOKEN_STORE | 默认平台钥匙串或受限文件；file 显式用文件 |

开发配置位于 .local/dev/env。同机开发可接通 API 本机同步；远程生产由成员电脑 CLI 采集，网页刷新使用已上传数据。

## 可选 GEO

LIEKAN_INTEGRATION=off 关闭整个模块。整合时配置 on 和 LIEKAN_CONFIG，按 [猎看 GEO](liekan.md) 提供接口、来源、只读令牌和 OIDC 配置。

其他公司可独立使用核心采集、日报、OKR 和业务接入，无需 GEO 账号。
