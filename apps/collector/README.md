# BOSS AI 采集器

需要 Node.js 24。在自己的 BOSS AI 站点下载页面提供的安装包，并生成本人配对码：

```bash
npm install -g ./boss-ai-collector-0.1.0.tgz
boss-collector pair <本人配对码> --server https://boss.example.com
boss-collector projects add "/完整/工作项目目录"
boss-collector scan
boss-collector start --every 15m
boss-collector status
```

将服务器地址替换为自己的站点。scan 在本机预览；后台同步上传统计和脱敏摘要，原始会话与项目代码保留在本机。

执行 boss-collector stop 停止并移除自启；重新安装保留配对和项目清单。完整说明见站点 /help/collector.html。许可证为 Apache-2.0，项目维护：猎看科技。
