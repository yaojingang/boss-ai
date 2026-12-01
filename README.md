# BOSS AI

**面向团队的 AI 工作台账与目标管理系统。** 将 AI 用量、每日工作、产出证据和季度目标放在一起，帮助团队了解：AI 用在了哪些项目上，花费如何，形成了什么产出，接下来该推进什么。

由 **猎看科技** 维护，采用 [Apache-2.0](LICENSE) 许可证。支持企业独立部署、自有账号登录和自有模型配置，猎看 GEO 为可选集成。当前源码版本为 `0.1.0`，建议先用独立演示实例核对采集、权限与配置，再接入正式团队。

## 导航

- [适用场景](#适用场景)
- [功能与亮点](#功能与亮点)
- [系统如何工作](#系统如何工作)
- [系统架构](#系统架构)
- [快速部署](#快速部署)
- [首次使用](#首次使用)
- [配置方式](#配置方式)
- [采集器与命令行](#采集器与命令行)
- [主动汇报、MCP 与 API](#主动汇报mcp-与-api)
- [目标管理与价值评估](#目标管理与价值评估)
- [权限与数据范围](#权限与数据范围)
- [升级与运维](#升级与运维)
- [开发与测试](#开发与测试)
- [完整文档](#完整文档)

## 适用场景

| 场景 | 使用方式 | 得到的结果 |
| --- | --- | --- |
| 研发团队的 AI 使用复盘 | 成员采集 Codex、Claude Code 工作项目，按需接入 GitHub/Gitee | 按成员、项目和模型查看 Token、估算成本、任务与提交/PR 证据 |
| 运营、内容、咨询与交付团队 | 主动汇报任务，或用 Skill、业务接口提交成果链接与下一步 | 将分散的 AI 辅助工作汇入任务台账和员工日报 |
| 公司和部门的目标推进 | 按季度创建公司、部门、个人 OKR，拆解 KR、项目、任务与里程碑 | 在列表和甘特图中查看达成度、进度、依赖与排期 |
| 管理者的团队复盘 | 查看团队总览、数据看板、任务价值、用量和预算关注事项 | 了解 AI 投入与公开产出，结合日报和周报安排工作 |
| Skill 与 Agent 协作 | 登记 Skill、上报运行结果，为 Agent 指定人类负责人 | 追踪自动化工作与责任归属，关联日常任务 |
| 自有系统的模型成本归集 | 使用 API Key 和成员白名单上报逐次模型调用 | 按发生时间、模型和组织价目汇总业务用量 |

自动采集当前支持 **Codex 和 Claude Code 的本机日志**。其他工具通过主动汇报或业务 API 接入，浏览器聊天等使用记录需要接入方提供数据。更多流程见 [使用场景](guide/use-cases.md)。

## 功能与亮点

### 从用量关联到产出

采集器按“会话 × 模型 × 小时”汇总 Token，保留项目名和可关闭的脱敏摘要。任务可以关联 Git 提交、PR、业务活动、Skill 运行和主动汇报的成果链接，便于核对实际产出。提交数量与 PR 数量提供证据线索，评分结合摘要及任务内容判断。

### 日报生成与人工确认

后台每 30 分钟处理当天有用量的成员，并刷新待处理的历史业务日；员工也可手动生成或刷新日报。人工编辑、人工复核和已确认内容有独立保护，私人内容按当前权限过滤。飞书、SMTP 按需启用，用于团队汇总、预算告警、员工私聊或邮件周报。

### 目标、项目与甘特图

季度目标下建立递增型、递减型或交付型 KR，再拆解项目、任务、里程碑与依赖。项目列表和详情支持甘特图。每日工作记录可关联关键任务，帮助负责人核对计划执行。

### 可调整的评估与计价

价值模型支持权重、等级线、重点项目和历史版本，任务支持人工复核及复核记录。价目按模型与生效业务日管理，支持历史成本重算，未覆盖正式价目的记录标注示例估算。

价值评分用于辅助复盘，受摘要、证据和模型判断影响，实际业务收益由团队结合交付结果核对。Token 成本按企业配置价目估算，与供应商最终账单可能存在差异。

### 企业独立运行

企业自行配置组织、成员、域名、模型与消息渠道，核心功能无需猎看 GEO 账号。未配置模型时按规则生成任务，价值显示“待评估”；未配置外部渠道时相应能力保持未启用。

## 系统如何工作

```text
成员电脑：Codex / Claude Code
  → 选择工作项目、汇总日志、脱敏上传
  → 用量台账与估算成本

Git / Skill / Agent / 自有业务系统
  → Webhook、API 或主动汇报
  → 活动、产出证据、任务与业务用量

后台 Worker
  → 按成员、项目和业务日整理工作
  → 规则或模型生成任务与日报
  → 价值评估、人工复核、成员确认
  → 网页展示、飞书推送或邮件周报

季度目标 → KR → 项目 → 关键任务
                        ↳ 关联每日工作及产出证据
```

采集器运行在**实际使用 AI 工具的成员电脑**上。远程部署后，每位成员仍需配对自己的采集器；网页“刷新数据”基于已上传数据更新任务与日报。

任务执行进度、项目进度与 KR 业务结果达成度分别记录。项目执行不会自动替代负责人对 KR 实际结果的更新。

## 系统架构

```mermaid
flowchart TB
  Browser[React 网页] --> Gateway[Nginx HTTPS 网关]
  Collector[成员电脑采集器] --> Gateway
  Sources[Git / Skill / Agent / 业务系统] --> Gateway
  Gateway --> Web[Vite 静态页面与帮助文档]
  Gateway --> API[NestJS API]
  API --> Domain[领域服务与权限校验]
  Domain --> PG[(PostgreSQL)]
  Domain --> Redis[(Redis / BullMQ)]
  Worker[后台 Worker] --> Domain
  Worker --> Redis
  Worker --> LLM[可选：模型端点]
  Worker --> Push[可选：飞书 / SMTP]
  Ops[独立迁移与初始化容器] --> PG
```

| 层次 | 技术与职责 |
| --- | --- |
| 运行时 | Node.js 24、npm 11、TypeScript 严格模式、ESM |
| 前端 | React、Vite，提供工作中心、目标管理、接入与运营设置 |
| API | NestJS 模块化单体，控制器适配协议，Zod 校验请求 |
| 领域层 | 身份、权限、用量、工作、OKR、计价、推送等独立模块 |
| 数据层 | PostgreSQL 18、Drizzle、手写 SQL 迁移；业务表携带组织标识并强制 RLS |
| 后台 | Redis 8、BullMQ、独立 Worker，处理日报、重评与推送 |
| 部署 | 一个应用镜像分别启动 API、Worker，Nginx 提供 HTTPS 与静态资源 |

API 和 Worker 使用受限账号。迁移、角色配置和首管理员创建由独立运维容器执行，应用启动时不自行迁移。模块与数据流见 [系统架构](guide/architecture.md)。

## 快速部署

以下使用根目录 `compose.yaml` 的独立安装流程。蓝绿部署使用独立目录和 Compose 项目，见 [生产部署说明](deploy/README.md)。

### 1. 准备环境

- 可运行 Docker Engine 与 Docker Compose 的主机。
- Node.js 24、npm 11，项目开发版本见 `.node-version`。
- 可访问的域名，以及覆盖域名、有效且与私钥配对的 HTTPS 证书。
- 能下载 npm 依赖和所需容器镜像的网络环境。

服务器构建并运行数据库、Redis、API、Worker 与网关；每台采集电脑也需 Node.js 24。当前没有发布经过容量测试的最低硬件规格，请先用演示实例评估自身负载与构建资源。

### 2. 获取源码

```bash
git clone https://github.com/yaojingang/boss-ai.git
cd boss-ai
cp .env.example .env
npm ci
```

### 3. 编辑部署配置

在 `.env` 中替换域名、证书路径、邮箱与公司名。以下适用于公网标准 HTTPS 端口：

```dotenv
BOSS_PUBLIC_URL=https://boss.example.com
BOSS_TLS_CERT=/etc/letsencrypt/live/boss.example.com/fullchain.pem
BOSS_TLS_KEY=/etc/letsencrypt/live/boss.example.com/privkey.pem
BOSS_ADMIN_EMAIL=owner@example.com
BOSS_ORG_NAME=你的公司名称
BOSS_ADMIN_NAME=管理员
BOSS_BIND_ADDRESS=0.0.0.0
BOSS_HTTP_PORT=80
BOSS_HTTPS_PORT=443
BOSS_DEMO_DATA=off
```

模板默认绑定 `127.0.0.1:8443`，只能从主机本地访问。公网部署需确保域名、URL 端口、监听和防火墙一致；使用非标准端口时，URL 也要包含该端口。证书由安装者提前准备。

### 4. 初始化并启动

```bash
npm run deploy:setup
docker compose config --quiet
docker compose up -d --build --wait
docker compose ps
```

`deploy:setup` 在 `BOSS_INSTALL_DIR` 生成随机数据库、Redis 与管理员口令，默认目录为 `.local/dev/standalone`。重复执行保留凭据，并校验实例身份。

打开 `BOSS_PUBLIC_URL`，使用 `BOSS_ADMIN_EMAIL` 和安装目录 `bootstrap-password` 文件中的初始密码登录。首管理员同时具有老板和系统管理员角色。口令文件仅由安装者读取。

`/readyz` 提供就绪检查，`/help/` 提供使用文档，`/downloads/` 提供本站采集器安装包。详见 [安装与升级](guide/installation.md)。

### 5. 可选演示

在**全新演示实例首次启动前**将 `BOSS_DEMO_DATA=on`，写入虚构成员、最近三天的用量、任务和示例评分。演示成员没有登录密码，演示不调用模型或消息渠道，OKR 初始为空。

正式团队使用新的 Compose 项目、空安装目录与数据卷，设置 `BOSS_DEMO_DATA=off`。关闭参数不会删除已有演示数据，已有业务数据的组织会拒绝演示初始化。

## 首次使用

1. 管理员在“成员与权限”创建部门、人类成员，填写邮箱、部门和初始密码。初始密码留空时暂不开通登录。
2. 按需授予老板、部门负责人或系统管理员角色，部门负责人需选择负责部门。
3. 成员登录“AI 工作台采集”，在自己的电脑安装采集器并用本人配对码绑定。
4. 选择工作项目，先 `scan` 预览，再 `sync` 上传，最后按需开启自动同步。
5. 在“Token 用量”核对记录，在“员工日报”生成任务、编辑待办、设置私人标记并确认。
6. 管理员按需配置模型、价目和消息；管理者核对授权范围内的团队结果。
7. 在“目标管理”建立当前季度目标、KR、项目和任务，关联每日工作。

逐步操作见 [首次上手](guide/getting-started.md) 和 [OKR 操作指南](guide/okr.md)。

## 配置方式

| 位置 | 用途 | 生效方式 |
| --- | --- | --- |
| 根目录 `.env` | 安装身份、域名、证书、端口、目录与演示模式 | 首次 `deploy:setup` 和 Compose 启动 |
| 安装目录 `api.env` | API 运行连接、会话与外部配置 | 重建 API |
| 安装目录 `worker.env` | Worker 连接、模型与消息配置 | 重建 Worker |
| 安装目录 `owner.env` | 迁移与初始化凭据 | 仅独立运维容器使用 |

根目录 `.env` 不会自动改写已有运行文件。共享的模型、SMTP、飞书应用与回调配置同步写入 `api.env`、`worker.env`，再执行：

```bash
docker compose up -d --force-recreate api worker
```

### 模型

```dotenv
BOSS_LLM_BASE_URL=https://model.example.com/v1
BOSS_LLM_API_KEY=<安装者自己的模型密钥>
BOSS_LLM_MODEL=<供应商提供的模型标识>
```

端点需兼容 Chat Completions 并支持 JSON 输出。生产地址用 HTTPS，`BASE_URL` 包含供应商要求的 API 前缀，应用追加 `/chat/completions`。三项未完整配置时按规则生成，价值显示“待评估”。默认每日每组织最多 300 次模型调用，日报与范围重评共用。

### 外部渠道

| 能力 | 主要参数 | 网页后续操作 |
| --- | --- | --- |
| 飞书群汇总与预算告警 | `BOSS_FEISHU_BOT_WEBHOOK`，按需提供 `BOSS_FEISHU_BOT_SECRET` | 设置推送规则并发送测试消息 |
| 飞书私聊 | `BOSS_FEISHU_APP_ID`、`BOSS_FEISHU_APP_SECRET` | 配置应用权限和可用范围，按成员邮箱同步绑定 |
| 飞书卡片交互 | 应用凭据与组织、租户、Verification Token、Encrypt Key | 配置回调并验收修改、保存与确认 |
| 邮件周报 | `BOSS_SMTP_HOST`、`BOSS_SMTP_PORT`、`BOSS_SMTP_USER`、`BOSS_SMTP_PASSWORD`、`BOSS_SMTP_FROM` | 启用周度复盘，核对老板角色和收件邮箱 |
| GitHub / Gitee | API 专用的 `BOSS_GIT_WEBHOOKS` | 登记来源、配置 Webhook、认领身份 |
| 猎看 GEO | `LIEKAN_INTEGRATION`、`LIEKAN_CONFIG` | 按可选协议接入，独立使用可关闭 |

配置值保存在受限文件中，不写入 Git、公开 issue 或日志。填写参数只代表配置存在，模型生成与消息送达分别进行真实验收。完整变量、默认值和步骤见 [配置参考](guide/configuration.md)。

## 采集器与命令行

从自己的采集页复制下载地址与本人配对码，替换示例域名和版本：

```bash
npm install -g "https://boss.example.com/downloads/boss-ai-collector-0.1.0.tgz"
boss-collector pair <本人配对码> --server https://boss.example.com
boss-collector projects add "/完整/工作项目目录"
boss-collector scan
boss-collector sync
boss-collector start --every 15m
boss-collector status
boss-collector logs
boss-collector stop
```

配对绑定本人账号，项目筛选包含子目录并校验真实路径与符号链接目标。首次上传近 30 天，之后增量同步；离线批次在本机保留 7 天。

macOS 使用用户 LaunchAgent，Windows 使用当前用户计划任务，登录后恢复同步；Linux 和 `start --session` 仅本次后台运行。Windows 原生运行与自启需在目标 Windows 设备验收。

```bash
boss-collector projects list
boss-collector projects remove "/完整/工作项目目录"
boss-collector projects clear
boss-collector projects all
boss-collector prompts off
boss-collector skill install codex
boss-collector skill install claude
```

空清单暂停采集，`projects all` 显式允许全部项目，`prompts off` 关闭指令摘要。配套 Skill 帮助 AI 工作台操作 CLI，沿用配对权限和项目清单。安装包由各自站点分发，当前未发布到公共 npm。

| 命令入口 | 能力 |
| --- | --- |
| `boss-collector` | 配对、项目筛选、预览、同步、后台采集和 Skill 安装 |
| `node dist/apps/report/src/cli.js` | 汇报绑定成员任务、查询本人日报、启动 MCP |
| `npm run ops -- ...` | 本机开发服务、迁移、运行时角色与首管理员 |
| `npm run deploy -- ...` | 蓝绿方式构建、发布、状态、回切、备份与恢复演练 |

OKR、成员、价目和日报编辑目前通过网页/API 操作，尚无统一业务管理 CLI。完整命令、升级与卸载见 [采集器](guide/collector.md)。

## 主动汇报、MCP 与 API

成员在“Skill 接入”创建本人或本人负责 Agent 的个人令牌，存到权限 `0600` 的文件。CLI 需要源码执行 `npm ci`、`npm run build` 后的产物：

```bash
export BOSS_REPORT_API_URL=https://boss.example.com
export BOSS_REPORT_TOKEN_FILE="$HOME/.config/boss-ai/report-token"
node dist/apps/report/src/cli.js report --file task.json
node dist/apps/report/src/cli.js digest
node dist/apps/report/src/cli.js mcp
```

开发时可用 `npm run boss-report -- --help`。`task.json` 示例：

```json
{
  "external_id": "customer-report-001",
  "idempotency_key": "customer-report-001-update-1",
  "title": "完成项目报告",
  "project": "Acme 产品",
  "status": "done",
  "artifacts": [{"title": "项目报告", "kind": "report", "url": "https://example.com/reports/1"}],
  "next": ["核对客户反馈"]
}
```

`external_id` 标识任务，后续沿用；`idempotency_key` 标识本次更新，重试保持内容和键不变，下次更新使用新键。人工编辑和已确认内容沿用保护规则。

MCP 客户端以 `node` 启动 CLI 绝对路径并加 `mcp`，环境设置上述地址与令牌文件。stdio 提供 `report_task`、`get_my_digest`，权限限定为令牌绑定成员。

| 接口 | 用途 | 凭据 |
| --- | --- | --- |
| `POST /v1/events` | 业务活动与产出 | 相应事件 scope 的 API Key |
| `POST /v1/usage` | 模型调用用量 | `usage:write` API Key |
| `PUT /v1/skills/{name}` | 注册 Skill 元数据 | `skills:register` API Key |
| `POST /v1/skill-runs` | Skill 运行结果 | `skills:run` API Key |
| `POST /v1/tasks/report` | 主动汇报任务 | 个人令牌或 `tasks:report` API Key |
| `GET /v1/me/digest` | 查询绑定成员日报 | 个人令牌 |

API Key 由管理员在“系统接入”创建，限定来源、scope 和成员白名单。业务用量每批最多 500 条，同来源调用号和载荷用于去重；接入者需选择唯一上报路径，避免多来源重复计入同一调用。

可执行请求、字段、Webhook 见 [系统接入](guide/integrations.md) 和 [boss-report Skill](skills/boss-report/SKILL.md)。

## 目标管理与价值评估

“OKR 管理”“关键项目”“关键任务”共享季度计划。项目关联 KR，任务分配给项目成员；Agent 任务由有效人类负责人推进。任务可记录排期、交付要求、依赖和里程碑。

KR 按实际业务结果更新，目标按 KR 等权汇总。普通任务记录 0% 至 100%，里程碑记录未完成或已完成；项目按有效任务等权汇总，取消任务保留历史并退出有效任务统计。

默认价值模型为商业关联、产出完成度、复用与资产、战略契合、Token 效率，权重 `30/25/20/15/10`，A/B/C 最低分 `80/60/40`。前四项由模型评估，Token 效率按同类任务成本比较计算。版本正文创建后不可修改，配置变化不直接改写旧评估，复核历史只追加。

价目由企业自行填写，按模型名称和生效日期匹配，单位为整数分/百万 Token。系统不会自动填入供应商最新价格。范围重评最多 31 天、20,000 项公开任务，与日报共享每日模型额度。

## 权限与数据范围

| 角色 | 主要职责 |
| --- | --- |
| 员工 | 本人用量、日报、目标与获准参与的项目 |
| 部门负责人 | 明确授权部门的数据、任务复核与范围内计划 |
| 老板 | 组织业务数据、公司目标与团队计划 |
| 系统管理员 | 成员、接入、推送、Skill、模型与价目配置 |

配置权限和业务查看权限分别授权，系统管理员不会自动获得老板的查看范围。首管理员同时具有两个角色。

- 采集器上传 Token、模型、项目名、时间和可关闭的脱敏摘要，原始会话与项目代码保留在成员电脑。
- 启用模型后，配置的模型服务接收项目名、脱敏摘要、产出标题与类型和统计，企业按自身数据要求选择端点及范围。
- 私人任务仅本人可见，关联会话对他人隐藏，Token 与成本汇总保持完整。
- 查看他人指令摘要需要额外权限并记录审计，消息卡片与周报排除私人内容。
- 会话、设备令牌、API Key、个人令牌按各自用途校验，成员停用、负责人变更、过期或吊销后重新检查资格。
- 时间以 UTC 保存，业务日按组织时区划分；金额为整数分，Token 使用 bigint。

详细边界见 [权限与数据](guide/permissions.md)。

## 升级与运维

### 独立 Compose

先保留备份、配置和旧镜像，在维护窗口停止应用写入，更新源码后启动：

```bash
docker compose stop gateway api worker
docker compose up -d --build --wait
docker compose ps
```

bootstrap 执行迁移和初始化，失败时 API、Worker 不启动，持久数据卷保留。普通 `stop`、`down` 保留数据，`down --volumes` 会删除数据卷。

备份容器启动即备份一次，之后每 24 小时执行，文件位于安装目录 `backups/`。另存到独立存储，并安排恢复演练；备份包含业务数据和凭据摘要。

### 蓝绿发布

完成蓝绿方式初始化后，在服务器源码目录执行：

```bash
npm run deploy -- build --image boss-ai:release-2
npm run deploy -- up --directory /srv/boss-ai --image boss-ai:release-2
npm run deploy -- status --directory /srv/boss-ai
npm run deploy -- rollback --directory /srv/boss-ai
```

候选验证就绪后切换网关，上一镜像和持久数据保留。自动升级与回切要求新旧迁移清单相同，含数据库变更的升级需要维护发布。两套流程使用独立目录和项目，不混用命令。

初始化、备份、隔离恢复、证书维护和中断处理见 [生产部署说明](deploy/README.md)，排障见 [常见问题](guide/faq.md)。

## 开发与测试

### 本机开发

```bash
npm ci
npm run ops -- dev:up
npm run ops -- auth:bootstrap --org "示例团队" --name "管理员" --email owner@example.com
npm run dev
```

在另外两个终端分别运行 `npm run dev:worker`、`npm run dev:web`。API 为 `http://127.0.0.1:18600`，前端为 `http://127.0.0.1:5198`。开发口令位于 `.local/dev/`，首管理员密码在 `.local/dev/admin-password`；初始化管理员只执行一次。

### 代码结构

```text
apps/api/          HTTP API、初始化与后台 Worker
apps/web/          React 前端
apps/collector/    成员电脑采集器与配套 Skill
apps/report/       汇报 CLI 与 stdio MCP
packages/          身份、权限、用量、工作、OKR、计价、推送等领域
packages/database/ SQL 迁移、事务、组织上下文与数据库约束
deploy/            Compose、Nginx 与备份
scripts/           构建、运维、发行与门禁
skills/            主动汇报配套 Skill
guide/             使用文档与帮助站点源文件
tests/web/         Edge 主操作测试
```

### 验证

| 命令 | 用途 |
| --- | --- |
| `npm test` | 单元测试 |
| `npm run test:web` | 前端组件测试 |
| `npm run test:integration` | 真实 PostgreSQL/Redis 集成，需要 Docker |
| `npm run test:web:e2e` | 页面主操作，需要 Microsoft Edge |
| `npm run verify:quick` | lint、类型、单元、组件、集成、构建，可追加指定 Edge 用例 |
| `npm run verify:daily` | 日常完整门禁，应用临时隔离清单 |
| `npm run verify` | 推送前门禁，运行全部 Edge 用例 |
| `npm run test:deployment` | HTTPS、采集分发、切换回切、恢复与源码安装 |
| `npm run release:prepare` | 生成源码快照、文件摘要与校验，不执行外部发布 |

参与开发见 [CONTRIBUTING.md](CONTRIBUTING.md)，漏洞报告见 [SECURITY.md](SECURITY.md)。

## 完整文档

| 文档 | 内容 |
| --- | --- |
| [使用入口](guide/index.md) | 按角色选择阅读路径 |
| [使用场景](guide/use-cases.md) | 团队场景、接入方式和能力范围 |
| [首次上手](guide/getting-started.md) | 从创建成员到第一份日报 |
| [OKR 操作指南](guide/okr.md) | 目标、KR、项目、任务与甘特图 |
| [安装与升级](guide/installation.md) | HTTPS、Compose、演示与维护 |
| [配置参考](guide/configuration.md) | 模型、消息、Git、会话和部署参数 |
| [采集器](guide/collector.md) | 配对、目录、同步、升级与卸载 |
| [系统接入](guide/integrations.md) | API、Webhook、Skill、Agent、MCP |
| [权限与数据](guide/permissions.md) | 身份、角色与数据范围 |
| [系统架构](guide/architecture.md) | 模块、部署和处理逻辑 |
| [常见问题](guide/faq.md) | 数据、登录、模型、消息与升级排查 |
| [猎看 GEO](guide/liekan.md) | 可关闭的专用集成 |
| [开源发行](guide/release.md) | 源码快照、校验和发行验收 |

## 许可证与维护

[Apache-2.0](LICENSE)，第三方依赖保留各自许可证，见 [NOTICE](NOTICE)。项目维护：**猎看科技**。

功能问题和改进建议通过本仓库 Issues 提交，请附版本、复现步骤与脱敏错误信息。安全问题按 [安全说明](SECURITY.md) 使用私密渠道反馈。
