# 系统接入

系统管理员在“系统接入”创建来源、生成 API Key 并选择成员白名单。密钥仅显示一次。所有请求使用 HTTPS，示例中的凭据通过环境变量或受限文件读取。

## 活动事件

```bash
curl -X POST "$BOSS_SERVER/v1/events" \
  -H "Authorization: Bearer $BOSS_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: report-001" \
  -d '{"member":"member@example.com","occurred_at":"2026-11-13T01:00:00Z","action":"report.created","title":"完成项目报告","project":"Acme 产品","artifact_url":"https://example.com/report/1"}'
```

事件权限为 events:write 或对应 `events:<action>`。成员须在密钥白名单内且在职。相同幂等键与相同内容返回既有结果，不同内容返回 409；每个密钥每分钟最多 120 次。429 响应包含 Retry-After。

活动按成员、项目和组织业务日进入任务识别与重评输入。晚到事件会刷新历史业务日，重复事件保持刷新版本不变；已确认日报和人工复核保留。标题先脱敏，产出 URL 移除查询串和片段。普通活动保持活动类型，模型结合任务判断其意义。

## Git Webhook

在页面登记 GitHub 或 Gitee、完整仓库名和 BOSS 项目名。将源 ID、组织 ID、至少 32 字符随机密钥写入 API 的 BOSS_GIT_WEBHOOKS JSON 数组后重启 API。组织和仓库绑定来自服务端。

GitHub 使用 `/hooks/git/<sourceId>`，Content-Type 为 application/json，配置相同 Secret，选择 push、pull_request。GitHub 签名按原始请求体验证。Gitee 选择签名模式，启用 HTTPS，使用相同地址；系统校验时间戳与签名。

提交、PR 和合并记录按邮箱或已认领外部身份匹配。无法匹配的在来源配置中认领。同一成员、项目和业务日的产出关联任务并触发重评；已确认日报与人工复核结果保留。

## Skill 运行

接口 PUT /v1/skills/名称 登记 skill.json，POST /v1/skill-runs 上报运行。对应 scope 为 skills:register、skills:run。调用均使用 API Key、成员白名单和稳定幂等键。

清单字段为 name、version、owner（成员 UUID 或邮箱）、description、inputs、outputs、value_tags，可选 status。运行字段为 skill、version、member_id、project、started_at、duration_ms、tokens、status、result，可选 session_id 和 artifacts。tokens 使用十进制整数字符串，status 为 succeeded 或 failed。字段以仓库 packages/contracts/src/skills.ts 为准。

```json
{"name":"report-writer","version":"1.0.0","owner":"member@example.com","description":"生成项目报告","inputs":{"project":"项目名"},"outputs":{"report":"报告链接"},"value_tags":["客户交付"]}
```

将清单保存为 skill.json 后执行：

```bash
curl -X PUT "$BOSS_SERVER/v1/skills/report-writer" \
  -H "Authorization: Bearer $BOSS_API_KEY" \
  -H "Content-Type: application/json" \
  --data-binary @skill.json
```


## 主动汇报与 MCP

成员在“Skill 接入”创建个人令牌，选择本人或本人负责的 Agent。将令牌保存在权限 0600 的文件，设置服务地址和文件路径：

```bash
export BOSS_REPORT_API_URL=https://boss.example.com
export BOSS_REPORT_TOKEN_FILE="$HOME/.config/boss-ai/report-token"
node dist/apps/report/src/cli.js --help
node dist/apps/report/src/cli.js report --file task.json
node dist/apps/report/src/cli.js digest --date 2026-11-13
node dist/apps/report/src/cli.js mcp
```

MCP 使用 stdio，提供 report_task、get_my_digest。CLI 需要源码中的 npm ci 和 npm run build 产物；MCP 客户端配置 command 为 node，args 指向构建后的 CLI 并加 mcp，环境中配置上述地址和令牌文件。

CLI 汇报文件 task.json 示例：

```json
{"external_id":"report-001","idempotency_key":"report-update-001","title":"完成项目报告","project":"Acme 产品","status":"done","artifacts":[{"title":"项目报告","kind":"report","url":"https://example.com/report/1"}],"next":["核对反馈"]}
```

external_id 标识任务，idempotency_key 标识这一次更新。重试保持同一幂等键，下一次更新使用新的幂等键。再次汇报更新原任务。关联采集会话时必须属于绑定成员；独立汇报和运行保留自己的统计。私人任务、人工编辑、人工复核和已确认日报沿用既有保护。

## 业务系统 Token 用量

使用 usage:write scope 和成员白名单调用 POST /v1/usage，每批最多 500 条。externalId 为同一来源内稳定的调用编号，完全相同的重试只计一次，同号不同内容逐条返回 IDEMPOTENCY_CONFLICT。

```json
{"usage":[{"member":"member@example.com","externalId":"request-001","project":"Acme 产品","model":"model-a","occurredAt":"2026-11-13T01:15:00Z","input":12000,"output":800,"cacheRead":10000,"cacheWrite":0}]}
```

input、output、cacheRead、cacheWrite 为非负整数，单项最多 10 万亿，缓存字段默认 0。时间需要时区，最多毫秒精度。每条返回 accepted、duplicate 或 rejected；无效成员和字段按项拒绝，金额超出支持范围则整批回滚。来源与组织由密钥确定。

```bash
curl -X POST "$BOSS_SERVER/v1/usage" \
  -H "Authorization: Bearer $BOSS_API_KEY" \
  -H "Content-Type: application/json" \
  --data-binary @usage.json
```

将上述 JSON 保存为 usage.json。业务调用按发生日价目进入原始用量、日汇总和任务刷新，报表以“业务系统”单独列示。重合调用选择一个来源上报；猎看网关账本继续只与本机采集对账。

## 飞书私聊卡片交互

员工日报支持在卡片内确认、修改三类待办及取消修改。保存修改后，员工核对内容并点击“确认”。每类最多 5 项，每项一行、最多 60 字；未改动条目的标签保留，新增和改写条目的标签为空。当天有私人任务时，卡片仅显示公开任务，修改入口提示到网页操作。日报摘要、原始指令和私人待办不进入卡片。

### 配置

先接通飞书自建应用的私聊推送，在“推送与总结”同步成员邮箱绑定。群自定义机器人继续用于团队汇总。

部署人员将下面配置写入部署目录的 `api.env` 和 `worker.env`，本机开发使用 `.local/dev/env`。填写同一组配置后重启 API 和 worker；凭据留在受限配置文件中。

| 变量 | 值的来源 |
| --- | --- |
| `BOSS_FEISHU_APP_ID`、`BOSS_FEISHU_APP_SECRET` | 自建应用的凭证 |
| `BOSS_FEISHU_CALLBACK_ORG_ID` | 本实例接收卡片回调的 BOSS 组织 UUID |
| `BOSS_FEISHU_CALLBACK_TENANT_KEY` | 飞书企业租户标识，与回调中的应用和操作者租户一致 |
| `BOSS_FEISHU_VERIFICATION_TOKEN` | 应用“事件与回调”的 Verification Token |
| `BOSS_FEISHU_ENCRYPT_KEY` | 同一面板的 Encrypt Key |
| `BOSS_PUBLIC_URL` | 用户可访问的 BOSS HTTPS 地址，用于网页入口 |

四个回调变量全部留空时，页面显示“未启用”，日报卡片保留网页链接；部分填写会使启动校验失败。当前每个部署绑定一个应用、一个租户和一个组织，其他组织的卡片保留网页入口。

在飞书开发者后台选择“事件与回调 → 回调配置 → 将回调发送至开发者服务器”，请求地址填写 `https://你的BOSS域名/hooks/feishu/card`，添加新版卡片回传交互 `card.action.trigger`，发布应用配置。URL 校验返回 challenge；动作回调验证原始请求体的 SHA-256 签名、五分钟时间窗口及 Verification Token，并支持 Encrypt Key 的 AES-256-CBC 加密请求。旧版 `card.action.trigger_v1` 不接入此入口。协议依据见飞书官方的[回调接收说明](https://open.feishu.cn/document/event-subscription-guide/callback-subscription/receive-and-handle-callbacks)与[卡片回传交互](https://open.feishu.cn/document/feishu-cards/card-callback-communication)。

“已配置”表示本地配置齐全。上线前由应用管理员在飞书实际完成一轮：收到新日报 → 修改 → 保存 → 确认 → 网页核对。已发出的网页卡片保持原有入口，之后新发送的卡片才带交互按钮。

### 验收与排障

- 同一事件重复送达只写一次日报和审计；更换事件内容却复用事件 ID 返回 409。回执仅保存事件 ID、载荷摘要和时间。
- 转发消息、其他员工点击、成员停用、邮箱或飞书绑定变更均拒绝；组织身份来自服务端配置。
- 网页或流水线更新后，旧卡片先刷新并提示重新核对；已确认的日报保持确认状态。
- 回调只处理已记录发送成功的本人消息，接受发送后 14 天内的卡片。发送结果未知时，管理员先按发送记录核实并处理；没有已记录消息 ID 的卡片不能回写日报。
- “日报正在更新”或响应超时时，可稍后重新点击并核对当前状态。连接等待最多 500 毫秒，整个回调处理最多 2.5 秒；超时会销毁连接并禁止继续发起查询。若提交后响应丢失，重试会按回执刷新当前状态。服务在回调内不调用飞书或模型 API。
- 401 检查签名、时钟及应用／租户／token 配置；404 检查是否启用、实际消息与当前成员绑定；422 检查是否订阅新版回调和卡片格式；503 检查 API 与数据库日志中的固定错误码。不要将请求体、token 或表单原文写入日志。

关闭时同时清空 API 与 worker 的四个回调变量并重启。迁移表可以保留，既有网页确认和编辑继续可用。

## 猎看 GEO

参阅 [猎看 GEO 接入](liekan.md)。Token 只读接口、出站 Webhook 与 OIDC 提供方由 GEO 侧实现。LIEKAN_INTEGRATION=off 可关闭整个模块，独立部署不依赖 GEO。
