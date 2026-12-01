# 系统架构

BOSS AI 使用 Node.js 24、TypeScript 严格模式和模块化单体。一个应用镜像分别运行 API、Worker，Nginx 提供 React 前端与帮助文档，PostgreSQL 与 Redis 独立运行。

## 运行结构

```text
浏览器 / 成员采集器 / 外部系统
             ↓ HTTPS
          Nginx 网关
          ↙       ↘
  前端与帮助文档    NestJS API
                     ↓
              领域服务与权限策略
                ↙          ↘
       PostgreSQL         Redis / BullMQ
                ↖          ↗
                后台 Worker
                  ↓       ↓
              模型端点   飞书 / SMTP
```

API 处理登录、请求校验、协议转换与领域调用，Worker 处理任务、日报、历史业务日刷新、重评和消息。模型及外部渠道由部署者提供。

## 模块职责

| 路径 | 职责 |
| --- | --- |
| apps/api | API、Worker、配置和初始化入口 |
| apps/web | 工作中心、目标管理、接入、运营设置 |
| apps/collector | 日志解析、项目筛选、配对、同步、自启和 Skill |
| apps/report | 汇报 CLI 与 stdio MCP |
| packages/contracts | Zod 请求、响应及公共契约 |
| packages/authn、iam、authz | 认证、成员身份、角色和业务范围 |
| packages/ingest | 采集用量、业务调用、来源、设备和 Git |
| packages/work | 任务、日报、证据、价值模型、重评与汇报 |
| packages/okr | 目标、KR、项目、任务、依赖与计划权限 |
| packages/pricing、analytics | 价目、成本与统计 |
| packages/push | 规则、发件箱、飞书、邮件和卡片回调 |
| packages/database | 迁移、事务、组织上下文与 RLS |
| packages/integrations | 可整体关闭的猎看 GEO 集成 |

控制器通过工厂注入端口，领域逻辑放在 packages，模块通过服务接口交互并维护各自写入边界。

## 数据处理

采集器读取成员电脑日志，按项目真实路径过滤，按模型和小时汇总并脱敏上传。服务端依据设备识别组织与成员，写入用量和业务日成本。

业务系统通过 API Key 与成员白名单上报逐次调用，保留精确发生时刻，与采集器来源独立展示。同来源调用号和载荷用于去重。

流水线按会话与时间关系整理候选任务，结合 Git、Skill、主动汇报和活动证据生成日报。模型接收脱敏摘要、标题、类型和统计，输出经契约校验，评分权重和等级由代码计算。

人工编辑、复核与确认内容有保护。晚到证据触发历史业务日刷新，保留刷新版本，避免旧模型结果覆盖新状态。

## 目标与工作

季度计划按目标、KR、项目、任务组织，任务进度、项目汇总和 KR 达成度分别保存。关联每日工作时，经现有工作接口复验成员范围和私人标记。

## 身份与数据边界

业务表在 boss schema，带 org_id 并强制 RLS。服务端在事务中设置已验证身份的组织上下文，分页、汇总与明细按权限过滤，越范围默认拒绝。

凭据在独立 boss_auth schema，使用独立账号和连接池。API、Worker 不持有所有者凭据，迁移、运行时角色配置和首管理员由独立运维容器执行。

网页使用会话 Cookie 和 CSRF，设备令牌、API Key、个人令牌按各自用途授权。Token 为 bigint，金额为整数分，UTC 保存时间，组织时区划分业务日。

## 部署与验证

独立 Compose 包含初始化、API、Worker、数据库、Redis、Nginx 与备份。API 在初始化完成后启动。蓝绿方式先校验候选，再切换网关与 Worker，保留持久卷；自动切换要求迁移清单相同，数据库升级安排维护发布。

当前公开安装以每家公司独立实例为主。数据模型含组织边界，安装流程没有提供多企业 SaaS 自助注册和租户运营后台。

验证包括单元、组件、真实 PostgreSQL/Redis 集成、Edge 主操作与部署验收。详见 [安装与升级](installation.md)、[配置参考](configuration.md)、[系统接入](integrations.md)。
