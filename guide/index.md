# 使用文档

BOSS AI 将团队的 AI 用量、每日工作、产出证据和季度目标汇入同一份台账。企业独立安装，配置自己的组织、成员、模型与消息渠道；Git、Skill、Agent 和猎看 GEO 按需接入。

## 选择阅读路径

| 你的职责 | 建议顺序 |
| --- | --- |
| 评估产品是否适合团队 | [使用场景](use-cases.md)、[权限与数据](permissions.md) |
| 安装或维护系统 | [安装与升级](installation.md)、[配置参考](configuration.md)、[常见问题](faq.md) |
| 管理部门、成员和日常使用 | [首次上手](getting-started.md)、[OKR 操作指南](okr.md) |
| 采集本人 AI 工作 | [采集器](collector.md)、[首次上手](getting-started.md) |
| 接入业务系统、Skill 或 Agent | [系统接入](integrations.md)、[权限与数据](permissions.md) |
| 理解代码和部署结构 | [系统架构](architecture.md)、[开源发行](release.md) |
| 配置专用 GEO 集成 | [猎看 GEO](liekan.md) |

## 运维与接入文档

- [安装与升级](installation.md)：HTTPS 配置、Compose 启动、演示数据和备份。
- [采集器](collector.md)：安装、配对、目录筛选、后台同步与卸载。
- [系统接入](integrations.md)：API Key、Git Webhook、Skill 与主动汇报。
- [猎看 GEO](liekan.md)：Token 网关、产出 Webhook 和 OIDC 配套约定。
- [权限与数据](permissions.md)：角色、私人任务、RLS 与凭据边界。
- [开源发行](release.md)：源码包、校验、独立安装和公开仓库准备。

## 第一轮使用

管理员创建部门和成员，按职责授予角色。成员在自己的电脑安装采集器、配对账号并选择工作项目，先预览再上传。随后在网页核对用量、生成并确认日报，管理者查看授权范围内的团队结果。

首次使用不要求配置模型或消息渠道。规则任务价值显示“待评估”，模型和消息启用后分别验收。OKR 从空计划开始，按季度创建目标、KR、项目与任务。

演示安装使用虚构数据，成员与任务带有 Acme 或演示标识，演示成员没有登录密码，OKR 初始为空。正式团队使用独立的空安装目录和数据卷。

项目维护：猎看科技。许可证：Apache-2.0。
