---
name: boss-collector
description: 配置 BOSS AI 本机采集器的项目目录、设备配对、用量预览与自动同步。用户要求选择采集项目、排除个人项目、开启或停止自动上报、查看采集状态时使用。支持员工和管理员，设备仅上报绑定成员本人的数据。
---

# BOSS AI 项目采集

用已安装的 `boss-collector` 执行操作。先运行 `boss-collector status` 和 `boss-collector projects list`，读取当前身份和采集范围。未安装时，请用户使用团队管理员提供的采集器安装包；不要假设包已发布到公共 npm。

## 选择项目

- 添加用户指定的项目：`boss-collector projects add "/完整/项目目录"`。路径含空格时按当前 shell 规则引用，不把用户文本直接拼成 shell 命令。
- 查看清单：`boss-collector projects list`。
- 停止采集一个项目：`boss-collector projects remove "/完整/项目目录"`。
- 暂停全部项目：`boss-collector projects clear`。空清单表示不采集任何项目。
- 仅在用户明确要求采集所有项目时使用 `boss-collector projects all`，并说明它涵盖日志中的所有项目。

添加一个目录会包含其子目录。按日志中的真实工作目录匹配，跨越清单范围的会话会排除。目录不存在或无法确认归属时，保留排除结果并说明原因；不要扩大到主目录来补齐数据。

## 配对与自动同步

1. 请用户在 BOSS AI 的“AI 工作台采集”页生成本人配对码，再执行 `boss-collector pair <配对码> --server <系统地址>`。员工和管理员使用相同流程，设备只绑定当前登录成员。
2. 按用户选择配置项目目录，然后运行 `boss-collector scan`，向用户展示项目名、会话和 Token 数量。
3. 用户要求自动上报时，执行 `boss-collector start --every 15m`。macOS 与 Windows 会注册用户级任务，登录后自动运行；Linux 或 `start --session` 仅在本次会话后台运行。需要立即上传时运行 `boss-collector sync`。
4. 运行 `boss-collector status` 核对后台状态和最近同步；用 `boss-collector logs` 查看计数与错误摘要。
5. 停止自动同步用 `boss-collector stop`，等待正在进行的同步结束。

目录调整在下一轮同步生效。新增项目会重新检查近 30 天日志；移除项目影响后续采集，已上传数据保留。关闭指令摘要上传用 `boss-collector prompts off`。

## 数据边界

采集器读取 Claude Code 与 Codex 的本机日志，上传用量统计、项目目录名和可关闭的脱敏首条指令摘要。完整项目路径、代码和对话原文留在本机。不要读取设备令牌、配置中的密钥或未经用户选择的项目文件，不通过本 Skill 管理其他成员的数据。
