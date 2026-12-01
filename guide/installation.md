# 安装与升级

准备 Node.js 24、npm 11、Docker Engine 和 Docker Compose。HTTPS 证书须覆盖访问域名，证书与私钥均在有效期内且互相匹配。

## 首次安装

从公开仓库克隆，或从源码发行包解压后进入根目录：

```bash
git clone https://github.com/yaojingang/boss-ai.git
cd boss-ai
```

复制配置模板，填写域名、证书路径、首管理员邮箱、公司名和监听端口：

```bash
cp .env.example .env
npm ci
npm run deploy:setup
docker compose up -d --build --wait
```

启动完成后访问 BOSS_PUBLIC_URL。首管理员初始密码在 BOSS_INSTALL_DIR 下的 bootstrap-password 文件中；登录后由管理员管理成员账号。

默认配置目录是 .local/dev/standalone，默认监听 127.0.0.1:8443。公网部署将 BOSS_BIND_ADDRESS 改为 0.0.0.0，并将 BOSS_PUBLIC_URL、BOSS_HTTPS_PORT 与防火墙保持一致。使用标准 HTTPS 端口时，URL 省略端口，BOSS_HTTPS_PORT 填 443。域名解析必须指向部署主机。

deploy:setup 生成数据库、Redis 与首管理员随机口令，并为 API、worker、运维容器分别生成配置。重复执行保留已有凭据；地址或管理员参数与已有安装不一致时会拒绝。修改监听地址和证书时，按既有部署目录中的配置维护，避免混用不同实例。

Compose 等待数据库和 Redis 健康，再由独立运维容器迁移、创建运行时账号和首管理员，随后启动 API、worker 与 HTTPS 网关。数据库和 Redis 不开放宿主机端口。

```bash
docker compose ps
docker compose logs --tail 100 bootstrap api worker
docker compose stop
docker compose up -d --wait
```

stop 和普通 down 保留数据卷。down --volumes 会删除数据卷，仅用于已确认不需要保留的独立测试实例。

## 演示数据

首次启动前把 .env 中 BOSS_DEMO_DATA 设为 on。初始化会写入虚构成员、最近三天的用量、任务和示例评分。首管理员仍使用随机密码，演示成员没有可登录密码；不配置模型和消息渠道。

演示数据仅可写入只有首管理员且无业务记录的组织。重复启动不重复生成数据；已有业务数据的实例会拒绝演示初始化。正式团队使用新的 BOSS_COMPOSE_PROJECT、空 BOSS_INSTALL_DIR 和 BOSS_DEMO_DATA=off。

## 可选配置

模型、飞书、SMTP 和猎看 GEO 配置同时写入安装目录的 api.env、worker.env。重建相关容器使进程重新读取配置：

```bash
docker compose up -d --force-recreate api worker
```

BOSS_LLM_BASE_URL、BOSS_LLM_API_KEY、BOSS_LLM_MODEL 配置 OpenAI 兼容模型。未配置时不调用模型。外部账号和凭据由安装者自行提供，系统没有默认外部授权。

## 备份与升级

备份容器启动后执行完整备份，之后每 24 小时备份一次，文件位于安装目录 backups。备份包含业务数据和账号、访问凭据摘要，按敏感数据保管，并另存一份到独立存储。

升级前保留当前源码包、镜像、配置和备份，停止应用写入，再更新源码并启动。迁移失败时 bootstrap 退出，API 和 worker 不启动；核对原因后恢复，保留原数据卷。

```bash
docker compose stop gateway api worker
docker compose up -d --build --wait
```

跨迁移版本的数据库恢复需要维护窗口和已验证备份。需要蓝绿发布、自动候选验证及回切时，使用仓库 deploy/README.md 中的受控部署流程；两种流程使用各自独立的部署目录与 Compose 项目。

部署成功后访问 /readyz，应返回 ready；/help/ 提供本文档，/downloads/ 提供采集器安装包。继续阅读 [首次上手](getting-started.md)，完成成员创建、配对和第一份日报。完整参数见 [配置参考](configuration.md)，失败排查见 [常见问题](faq.md)。
