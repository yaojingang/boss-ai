# 猎看 GEO 接入

BOSS AI 消费方已实现。GEO 的 OIDC 提供方、只读调用接口、出站 Webhook 和门户卡片登记由 GEO 侧工作包提供。

API 与 worker 环境文件设置 `LIEKAN_INTEGRATION=on`、`LIEKAN_CONFIG`（JSON 对象），仅写入 `.local/dev/env` 或部署目录的环境文件。

| 字段 | 用途 |
| --- | --- |
| `orgId` | 固定的 BOSS AI 组织 UUID |
| `portalUrl` | GEO HTTPS 门户 URL |
| `gateway` | `sourceId`（来源 UUID）、`url`（只读接口 HTTPS URL）、`token`（至少 32 字符的只读令牌） |
| `outputs[]` | 每项含独立 `sourceId`、BOSS 项目名 `project`、至少 32 字符的随机 `secret` |
| `oidc` | `issuer`、`clientId`、`clientSecret`、`redirectUri` |

`gateway`、`oidc` 可省略，`outputs` 默认空数组。来源 UUID 不能重复。首次使用时登记来源，已停用来源保持停用。`LIEKAN_INTEGRATION=off` 关闭全部能力，卡片显示“未启用”，worker 移除调度，历史数据保留。配置变更后重启 API 与 worker。

## Token 只读接口

`GET gateway.url?from=<UTC ISO>&until=<UTC ISO>[&cursor=…]`，带 `Authorization: Bearer <服务令牌>`。区间包含 from、不包含 until；GEO 提供稳定分页，每页最多 500 条：

```json
{"items":[{"externalId":"request-001","memberEmail":"member@example.com","model":"model-id","occurredAt":"2026-11-13T01:00:00Z","input":"100","output":"20","cacheRead":"0","cacheWrite":"0","costCents":"3"}],"nextCursor":null}
```

Token、人民币分均为非负十进制整数字符串。`externalId` 在来源内稳定唯一，同单号不同内容使该日拉取失败。按组织时区每日 02:00 后拉取前一天，失败自动重试，恢复后逐日补齐已有收据起点至昨天之间的空洞。一次最多 100 页、每页 2MB、网络阶段合计 60 秒；上游需在此范围内提供日账单。

全量校验成功后账本与收据一起提交。未匹配在职成员邮箱的调用保留并显示数量。网关金额独立展示，本机 `usage_daily` 保持原有计费。本机数据缺少逐次请求单号，当前按成员 × 模型 × 业务日对账。最新成功日的差额进入可见成员的“需要关注”和团队汇总。

管理接口：`GET /api/integrations/liekan`、`GET /api/integrations/liekan/reconciliation?date=YYYY-MM-DD&limit=50[&cursor=…]`、`POST /api/integrations/liekan/pull`。POST 接受 `{}` 自动恢复，或 `{"date":"YYYY-MM-DD"}` 补拉已结束业务日；需要会话与 CSRF。已完成日期返回收据，重复请求不重复计入账本。

## 产出 Webhook

GEO 在采集任务、报告、发布完成时发送 `POST /hooks/liekan/<sourceId>`：

```json
{"kind":"report","externalId":"report-001","memberEmail":"member@example.com","title":"完成项目报告","url":"https://geo.example.com/reports/001","occurredAt":"2026-11-13T01:00:00Z"}
```

`kind` 为 `collection`、`report`、`publish`；`externalId` 为同类产出稳定编号。组织与项目来自服务端绑定。URL 限门户同源 HTTPS，查询参数与片段丢弃；标题脱敏截断，原始正文不入库。

`X-Liekan-Timestamp` 为 13 位毫秒时间戳，允许 5 分钟时差；`X-Liekan-Delivery` 为稳定投递编号；`X-Liekan-Signature` 为 `sha256=` 加 HMAC-SHA256 十六进制结果。签名输入：`timestamp + "\n" + delivery + "\n" + 原始请求体字节`。重试使用相同投递编号与正文、新时间戳重新签名；同编号不同正文返回 409。每个来源使用独立随机密钥。

按组织内在职成员主邮箱匹配，未知邮箱保留待匹配。相同成员、项目、业务日证据挂到任务并触发重评，历史日同样刷新；已确认日报和人工复核保持冻结。私人任务与成员范围沿用任务台账规则。

## OIDC 与门户

GEO 登记机密客户端：Authorization Code、PKCE S256、`client_secret_basic`、RS256 ID Token、`openid email` scope。issuer 的 discovery、authorization、token、JWKS 端点使用同源 HTTPS。回调精确登记为 `https://<BOSS域名>/api/auth/oidc/callback`。

门户 BOSS AI 卡片链接到 `https://<BOSS域名>/api/auth/oidc/start`。BOSS 校验 state、浏览器 Cookie、PKCE、nonce、签名、issuer、audience、有效期和 `email_verified=true`。首次按已验证邮箱绑定既有 BOSS 登录账号，后续以 issuer + subject 稳定识别。账号和成员均须启用；不自动创建成员或提升角色。临时状态存 Redis，10 分钟过期且一次性消费，GEO access token 不持久化。

保留本地账号入口。成功后建立 BOSS 自有会话，沿用 HttpOnly、Secure 与 CSRF Cookie；临时 OIDC Cookie 使用 SameSite=Lax 支持跨站回调。缺少 GEO 配套服务时保持关闭。
