---
name: boss-collector
description: 配置 BOSS AI 本机采集器的项目目录、一键装配配对、自动同步、Hook 与采集状态。用户要求接入 BOSS AI、选择采集项目、排除个人项目、开启或停止自动上报、查看采集状态时使用。支持员工和管理员，设备仅上报绑定成员本人的数据。
---

# BOSS AI 项目采集与一键装配

用已安装的 `boss-collector` 执行操作。先运行 `boss-collector status` 读取当前绑定状态、策略版本与同步状态。未安装时，请用户从 BOSS AI 网页“AI 工作台采集”页复制一键安装命令（不要假设包已发布到公共 npm）。

## 首次一键装配（推荐非交互流程）

当用户说“帮我接入 BOSS AI”或提供配对码与服务器地址时，严格按以下非交互步骤执行（避免终端等待键盘输入）：

1. 运行 `boss-collector discover --json`，将近 30 天本地发现的项目列表展示给用户确认，询问需要纳入采集的工作目录（以及是否需要排除私人目录）。
2. 请用户在 BOSS AI 网页“AI 工作台采集”页生成本人配对码（若用户尚未提供）。
3. 拿到配对码、服务器地址和用户确认的目录后，一次执行非交互装配命令：
   - 指定工作目录：`boss-collector setup <配对码> --server <系统地址> --projects "/目录1,/目录2" --every 15m --yes`
   - 仅当用户明确要求采集全部项目时使用 `--all` 替代 `--projects`。
4. 装配完成后运行 `boss-collector status` 核对绑定身份、开机自启与最近同步，并告知用户：**后续可直接在 BOSS AI 网页“AI 工作台采集”页勾选开关项目目录、配置本地排除词或混杂目录工作关键词**，采集器会在下次心跳自动同步生效。

## 日常管理项目与同步

- 查看目录：`boss-collector projects list`；探测新目录：`boss-collector discover --json`。
- 增删目录：`boss-collector projects add "/完整/项目目录"`、`boss-collector projects remove "/完整/项目目录"`；暂停全部：`boss-collector projects clear`。路径含空格时按当前 shell 规则引用，不把用户文本直接拼成 shell 命令。
- 本地预览（含目录与关键词筛选统计）：`boss-collector scan`。
- 立即上传并同步云端策略：`boss-collector sync`。
- 启动/停止后台自启：`boss-collector start --every 15m`（macOS LaunchAgent / Windows 计划任务 / Linux systemd 用户服务）、`boss-collector stop`。
- 安装/移除 Claude Code 准实时触发 Hook：`boss-collector hook install claude`、`boss-collector hook uninstall claude`（60 秒冷却、非阻塞后台触发）。
- 查看日志：`boss-collector logs`；关闭首条指令摘要：`boss-collector prompts off`。

## 数据与隐私边界

采集器读取 Claude Code 与 Codex 的本机日志，仅上传用量统计、脱敏项目目录名（及不可逆路径哈希键）和可关闭的脱敏首条指令摘要。完整磁盘路径、代码文件和对话原文永不离开本机；关键词过滤完全在本机离线执行。不要读取设备令牌或密钥，不通过本 Skill 管理其他成员的数据。
