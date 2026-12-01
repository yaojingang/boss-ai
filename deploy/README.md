# 生产部署与采集器分发

首次独立安装可使用 [Compose 安装指南](../guide/installation.md)；本文说明蓝绿发布、受控回切与恢复演练。

猎看 GEO 的配置与接口约定见 [猎看 GEO 接入](../guide/liekan.md)。

单机运行一个应用镜像，分别启动 API 与 Worker；PostgreSQL 18、Redis 8 和 HTTPS Nginx 独立运行。部署命令在目标服务器执行，需要 Node.js 24、npm 11、Docker 和 Docker Compose。基础镜像按摘要固定，更新摘要后重新验收。

## 首次部署

准备与站点域名匹配、有效且私钥配对的 TLS 证书。配置 DNS 后执行：

```bash
npm ci
npm run deploy -- build --image boss-ai:release-1
npm run deploy -- init --directory /srv/boss-ai \
  --public-url https://boss.example.com \
  --certificate /etc/letsencrypt/live/boss.example.com/fullchain.pem \
  --key /etc/letsencrypt/live/boss.example.com/privkey.pem \
  --email owner@example.com --org 猎看科技 --name 管理员
npm run deploy -- up --directory /srv/boss-ai --image boss-ai:release-1
npm run deploy -- status --directory /srv/boss-ai
```

`init` 仅接受空目录，检查 HTTPS 地址、证书和私钥后生成数据库、Redis 与首管理员口令。部署目录权限为 0700，运行时配置及初始管理员口令受本机文件权限保护。首管理员初始密码保存在 `bootstrap-password`，通过 HTTPS 页面登录。开发环境的账号、口令和本机持久会话不进入生产配置。

`api.env` 仅含业务与凭据运行时连接；`worker.env` 仅含业务运行时连接；`owner.env` 仅供一次性迁移、运行时账号配置和首管理员创建容器使用。应用以非 root 用户运行，不持有数据库所有者凭据，启动时不执行迁移。数据库、Redis 没有宿主机公开端口；站点仅发布 HTTP 跳转与 HTTPS 入口。

飞书、SMTP、模型等可选配置需同时写入 `api.env` 与 `worker.env`，再发布镜像或重新启动当前槽位，使页面状态与后台任务保持一致。飞书卡片回调的变量、请求地址和后台订阅步骤见[接入指南](../guide/integrations.md#飞书私聊卡片交互)；回调需在 API 与 worker 同步启用，并执行数据库迁移。配置值留在部署目录，避免写入 Git、命令行参数或日志。证书续期后更新 `tls/fullchain.pem` 与 `tls/privkey.pem`，检查 Nginx 配置后重载。

## 发布和回切

```bash
npm run deploy -- build --image boss-ai:release-2
npm run deploy -- up --directory /srv/boss-ai --image boss-ai:release-2
npm run deploy -- rollback --directory /srv/boss-ai
```

命令将镜像解析为本机不可变摘要，候选网页和采集器安装包写入独立槽位。候选就绪后切换 Nginx，等待旧请求排空，再停止旧 API。旧 Worker 收到 SIGTERM 后完成当前任务，新 Worker 随后接管队列。交接等待任务退出，不自动强杀；慢模型可能延长发布耗时。上一镜像和数据库、Redis 数据卷保留。

自动蓝绿发布与回切要求候选、当前镜像的编译迁移清单相同。不同清单的升级会在写数据库前拒绝，需另外制定维护发布步骤；初次部署仍通过一次性容器执行完整迁移。回切沿用当前数据库，不回灌旧备份。

发布中断时先查看 `status` 中的 `pending`，再执行 `rollback` 恢复上一个已发布槽位。`deployment.lock` 在异常退出后可能保留，检查原进程和服务状态后由操作人处理；自动命令保留未知状态供核对。固定部署 ID 随记录保留，迁移目录时一并保留配置和口令。

## 备份与恢复演练

备份容器启动后立即执行一次完整 `pg_dump`，之后每 24 小时执行；备份与日志都不包含明文数据库口令。备份保存在部署目录的 `backups/`，权限为 0600。备份包含业务数据、账号摘要和访问凭据摘要，需按敏感资料保管。当前不自动删除历史备份。

```bash
npm run deploy -- backup --directory /srv/boss-ai
npm run deploy -- restore-check --directory /srv/boss-ai \
  --file /srv/boss-ai/backups/boss-20261112T010000Z-ABC123.dump
```

将 `--file` 替换为本部署备份命令输出的实际文件路径。恢复演练创建无网络的临时 PostgreSQL 容器和专属数据卷，导入后核对迁移、成员与用量记录并报告耗时，随后删除本次临时容器和卷。生产数据库和原备份文件保留。首次上线前与备份策略调整后，运行一次恢复演练。

## 成员安装

成员在 HTTPS 站点的“AI 工作台采集”页下载安装包或复制安装命令，需先具备 Node.js 24：

```bash
npm install -g "https://boss.example.com/downloads/boss-ai-collector-0.1.0.tgz"
boss-collector pair <本人网页配对码> --server https://boss.example.com
boss-collector projects add "/完整/工作项目目录"
boss-collector skill install codex
boss-collector skill install claude
boss-collector scan
boss-collector start --every 15m
boss-collector status
boss-collector logs
boss-collector stop
```

macOS 注册用户 LaunchAgent；Windows 注册当前用户的计划任务，登录后运行。任务按顺序同步，停止时撤销启动许可，等待当前同步结束并移除自启。`start --session` 仅在本次会话后台运行；Linux 采用本次后台运行。Windows 的系统级任务行为需在 Windows 设备验收，本机测试覆盖 XML、命令参数与停止契约。

升级时重新执行安装命令，配对令牌和项目清单保留。Node 安装路径变化时先 `stop`，再重新 `start` 注册新的可执行路径。任务文件被修改或存在未经确认归属的同名任务时，命令保留文件并给出原因。

## 本机验收

```bash
npm run test:deployment
npm run verify:quick -- tests/web/usage.spec.mjs
npm run verify:daily
```

部署验收在 `.local/dev/d1-*` 生成测试口令与自签名证书，使用独立 Docker 项目、端口和卷；完成后清理本次容器、卷和原生任务。覆盖真实 HTTPS、受限数据库账号、两名测试成员安装与上传、配对保留、macOS 原生自启、Edge 下载及移动布局、蓝绿切换回切、完整备份恢复。实际服务器的 DNS、证书续期、Windows 原生运行和真人成员试用在对应环境继续验收。

## Git 提交与 PR 产出

系统管理员在“系统接入”的 Gitee / GitHub 卡片点击“配置”，登记平台、`owner/repository` 和项目名。项目名须与工作台采集的项目目录名一致。每个仓库使用独立接入源。

展开该源的“服务端配置”，将源 ID、组织 ID 和至少 32 字符的随机签名密钥写入 `BOSS_GIT_WEBHOOKS`。本机配置保存在 `.local/dev/env`；生产配置保存在部署目录的 `api.env`。变量值是绑定对象数组，例如：

```text
BOSS_GIT_WEBHOOKS=[{"sourceId":"<源ID>","orgId":"<组织ID>","secret":"<随机签名密钥>"}]
```

重新启动 API 后页面显示“已配置”。Worker 继续使用自己的数据库和模型配置，Git 签名密钥仅由 API 持有。将页面的 Webhook 地址填写到 Git 仓库，公网地址使用 HTTPS；`127.0.0.1` 地址用于本机验收。GitHub 选择 JSON、Push 和 Pull request 事件并填写 Secret。Gitee 选择 Push、Pull Request 和“签名密钥”模式。协议依据：[GitHub 签名验证](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)、[Gitee 签名验证](https://help.gitee.com/webhook/how-to-verify-webhook-keys)。Gitee 的时间戳签名需要 HTTPS 保护报文，并要求服务器时钟误差在一小时内。

收到提交或 PR 后，系统按组织内主邮箱与已认领的 Git 邮箱/平台账号匹配在职成员。未知作者保留为待认领；管理员选择成员后，映射会用于同身份的历史和后续产出。来源产出列表按成员可见范围和任务隐私过滤。任务表显示真实产出链接；PR 创建与合并保留各自的阶段记录。

证据仅保存标题、类型、标识、作者、项目、时间与链接；完整提交正文、文件路径、代码和原始 Webhook 报文不落库。标题先脱敏，模型只接收标题与类型。Webhook 请求上限为 2 MB；超限返回 413。

接收事务同时写入去重记录、产出和重评请求。现有 Worker 每 30 分钟处理当天用量及历史业务日的重评请求。重评版本持续保留并递增，提交评分前检查版本；新证据在模型运行期间到达时，旧模型结果跳过更新，新的重评请求保留到下一轮；模型不可用时保留请求和既有结果，首次评分显示“待评估”。已确认日报保持冻结，人工复核分保留。此轮实现不需要额外 Git API Token。

## Skill、Agent 与 boss-report

在“成员与权限”创建 Agent 成员并选择负责人。负责人在“Skill 接入”创建本人或所负责 Agent 的个人令牌，令牌只在创建时返回明文，数据库保存 SHA-256 摘要；默认 90 天有效，可指定有效期或吊销。成员停用、Agent 负责人转移、发行人停用、令牌到期或吊销后，下一次请求失效。个人令牌仅提供绑定成员的主动汇报和本人日报查询。

系统管理员在“系统接入”登记系统，发放仅需的 `skills:register`、`skills:run`、`tasks:report` API Key scope 与成员白名单。“Skill 接入”可注册清单，也可通过 `PUT /v1/skills/{name}` 注册，清单包含名称、版本、负责人邮箱或 UUID、描述、输入输出说明及价值标签；只登记描述性元数据。`POST /v1/skill-runs` 需要稳定 `Idempotency-Key`，记录名称和版本、成员 UUID、项目、开始时间、耗时、十进制字符串 Token、成功或失败、结果摘要、产出链接，可带 `session_id`。运行与对应任务同事务提交，重试不重复计数。

运行 Token 使用 bigint 保存，运行列表返回十进制字符串；任务看板继续使用已有缩略数值显示。提供会话 UUID 时复用采集用量，独立运行记录上报 Token，暂不估算未提供模型价目的费用。运行明细及今日次数先按本人、部门或组织查看范围过滤，私人任务关联的运行只向本人显示。迟到运行可入账，已确认日报保持冻结。

`POST /v1/tasks/report` 接受个人令牌或带 `tasks:report` scope 的 API Key。个人令牌省略 `member_id` 或只填绑定成员；API Key 必须填白名单成员 UUID。汇报包含稳定 `external_id`、标题、项目、状态，可带发生时间、采集会话 UUID、产出链接和下一步，并使用独立稳定的 `Idempotency-Key` 标识每次更新。同一更新重试保持原内容和幂等键。关联采集会话时主动标题和状态优先于推断；员工修改、人工复核和已确认日报保留。会话已被其他汇报占用返回 `REPORT_CONFLICT`，继续使用原任务标识；人工修改后的任务拒绝主动覆盖。

产出链接仅接受无账号密码的 HTTP/HTTPS 地址，保存时移除查询串和片段；标题与结果先脱敏。模型仅接收摘要、产出标题与类型。现有 Worker 每 30 分钟刷新待处理日期的任务与日报；未配置模型时显示待评估，保留重评请求。

项目根目录执行 `npm run boss-report -- --help` 查看 CLI。令牌保存到权限 `0600` 的文件，通过 `BOSS_REPORT_TOKEN_FILE` 指定；也支持 `BOSS_REPORT_TOKEN`，两者选一个。本机开发口令文件保存在 `.local/dev/`。`BOSS_REPORT_API_URL` 默认 `http://127.0.0.1:5198`，远程服务要求 HTTPS，客户端禁止跟随重定向。

`npm run build` 同时构建 CLI 并携带 `dist/skills/boss-report` 配套 Skill。MCP 客户端使用 `node` 启动 `dist/apps/report/src/cli.js mcp`，传入上述环境变量；开发时使用 `npm run --silent boss-report -- mcp`。MCP 工具为 `report_task` 与 `get_my_digest`；后者调用 `GET /v1/me/digest?date=`。stdio 的 stdout 仅包含 MCP 消息。配套 Skill 及详细字段见 [boss-report](../skills/boss-report/SKILL.md)。协议使用官方 [TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)，本项目锁定 `@modelcontextprotocol/server` 2.4.0。
