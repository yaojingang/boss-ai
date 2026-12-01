# 开源发行

源码发行命令生成独立源码包和 SHA256SUMS 校验文件，输出到 .local/release。

```bash
npm run verify:quick
npm run verify:daily
npm run test:deployment
npm run release:prepare
```

发行命令只收集公开白名单内的 Git 跟踪文件，拒绝符号链接和疑似凭据、真实本机路径。源码包排除 .git、.local、环境文件、客户原型、方案文档、构建缓存和私有协作指引。每个源码文件的摘要记录在 release-manifest.json。

维护者新增公开文件后先明确加入 Git 索引，再生成候选包。发行前核对 git diff、包内文件、依赖锁文件和许可证，解压到新的空目录，按安装指南构建和启动。新公开仓库以该源码快照建立初始历史，原私有仓库保留原记录。

```bash
shasum -a 256 -c SHA256SUMS
tar -xzf boss-ai-0.1.0-source.tgz
cd boss-ai-0.1.0
npm ci
npm run build
```

使用前核对当前版本对应的包名。独立安装的步骤见 [安装与升级](installation.md)。采集器安装包由 collector:pack 生成，生产镜像携带下载清单及校验值，成员从自己的 HTTPS 站点下载安装。

## 发布前核对

- 包内没有 Git 历史、客户数据、个人配置和真实凭据。
- 全新目录 npm ci、构建、Compose 安装、HTTPS 登录和采集器下载已验证。
- 数据库、Redis 未公开端口，应用使用受限角色。
- 未配置的模型、消息渠道和 GEO 集成保持关闭。
- 许可证、NOTICE、安装、采集器、接口及权限文档随包提供。
- 发布账号、仓库可见性、版本号和下载附件已由维护者确认。

本次工具生成本地候选包。推送公开仓库、上传镜像和创建 Release 使用后续明确的发布指令。
