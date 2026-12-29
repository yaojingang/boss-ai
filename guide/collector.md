# 采集器

每位成员在“AI 工作台采集”页生成本人配对码，并下载安装包。成员电脑需要 Node.js 24。

```bash
npm install -g "https://boss.example.com/downloads/boss-ai-collector-0.1.0.tgz" && boss-collector setup <本人配对码> --server https://boss.example.com
```

也可分步执行：

```bash
npm install -g "https://boss.example.com/downloads/boss-ai-collector-0.1.0.tgz"
boss-collector pair <本人配对码> --server https://boss.example.com
boss-collector discover
boss-collector projects add "/完整/工作项目目录"
boss-collector scan
boss-collector sync
boss-collector status
```

将地址和安装包版本替换为自己站点页面提供的值。scan 只在本地预览，sync 才上传。首次上传近 30 天，后续只上传有变化的会话。

## 筛选和后台同步

```bash
boss-collector projects list
boss-collector projects remove "/完整/工作项目目录"
boss-collector projects clear
boss-collector projects all
boss-collector prompts off
boss-collector start --every 15m
boss-collector logs
boss-collector stop
```

空项目清单不采集；projects all 显式允许所有项目。目录包含子目录，按真实路径及符号链接目标过滤。移除项目仅影响之后的采集，已上传记录保留。

macOS 使用用户 LaunchAgent，Windows 使用当前用户计划任务，启用 systemd 的 Linux 使用用户级 `systemd --user` 服务，登录后恢复同步；无 systemd 的 Linux 或 `start --session` 仅运行本次后台进程。Windows 的原生自启需在 Windows 设备完成验收。升级前 stop，重新安装后 start；配对和项目清单保留。

## 网页后台目录与本地关键词筛选

绑定后，采集器在保活心跳中仅上报近 30 天本地发现项目的脱敏目录名与不可逆路径哈希（完整磁盘路径仍留在本机）。设备所有者本人可在网页“AI 工作台采集”页直接勾选需要推送的工作项目、配置本机隐私排除词（黑名单）或为混杂目录配置工作关键词，策略会在下次心跳（默认 15 分钟内）自动拉取生效，且所有关键词匹配完全在本机离线执行。

## Claude Code 准实时 Hook

`setup` 会为本机已安装的 Claude Code 自动配置非阻塞 `Stop` / `SessionEnd` Hook（带 60 秒冷却防抖，不阻塞终端输出）；也可手工运行 `boss-collector hook install claude` 或 `boss-collector hook uninstall claude` 管理。

先升级服务端，再升级采集器。新采集器通过 POST /v1/devices/status 读取组织隐私策略，并上报待上传数量和固定诊断码；旧服务端缺少该接口时会拒绝同步。

离线批次在本机保留 7 天，联网后重试，原日志被清理也可补传。status 显示待上传会话、用量行数与最近错误，网页显示最近上报的队列和解析异常数量。异常日志会重试解析；预览和诊断不包含原始日志内容。增加项目保留仍在范围内的批次，移除项目会过滤对应批次。

## AI 工作台 Skill

```bash
boss-collector skill install codex
boss-collector skill install claude
```

按所用工作台选择安装。Skill 可帮助配置项目范围和同步周期。已有同名文件内容不一致时保留用户修改。

## 数据范围

采集器读取 Codex 与 Claude Code 的本机会话日志，上传模型、Token、项目名、时间与脱敏截断的首条指令摘要。原始对话和项目代码保留在本机。prompts off 可关闭指令摘要上传。

系统管理员可在采集页关闭组织摘要上传。采集器在发送前删除待传摘要，服务端也会按组织策略过滤旧客户端的摘要。关闭操作等待使用旧策略的写入结束；既有日报与历史摘要保留。

配置位于 ~/.boss-collector。macOS 令牌默认保存在钥匙串，其他系统使用权限受限文件；不要把配置目录、日志或令牌提交到代码仓库。设备令牌只允许采集绑定成员的数据，网页管理员可吊销设备。

## 停止与卸载

先执行 stop，再执行 npm uninstall -g @boss-ai/collector。配置目录保留，后续重新安装可继续使用。需要清除设备授权时先在网页吊销，再由电脑所有者自行清理本机配置。
