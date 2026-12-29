# 超级管理员接入、设备码授权与多环境安全指南

## 1. CLI 入口方式

- **独立入口（推荐，任意目录可用）**：
  ```bash
  node ~/.agents/skills/boss-admin/scripts/boss-admin.mjs --help
  ```
- **仓库内开发入口**：
  ```bash
  npm run boss-admin -- --help
  ```

所有自动化调用统一追加 `--json`，确保 `stdout` 仅输出合法 JSON（交互提示输出到 `stderr`）。

## 2. 凭据存储自检（OS Keychain 优先）

```bash
node ~/.agents/skills/boss-admin/scripts/boss-admin.mjs auth storage-check --json
```

- **macOS**：优先写入系统 Keychain（Service: `boss-admin-cli`），`~/.boss-admin/credentials.json` 仅存非敏感元数据（`server`、`adminPath`、`prefix`、`scopes`、`expiresAt`）。
- **Linux**：检测 `secret-tool` 可用时写入系统 Secret Service；无密钥环环境自动降级为 `0600` 权限文件。
- **CI / 自动化**：可通过 `0600` 权限令牌文件注入（`--token-file <path>` 或 `BOSS_ADMIN_TOKEN_FILE`）。

## 3. 超级管理员设备码登录（RFC 8628）

```bash
# 默认 profile (default)
node ~/.agents/skills/boss-admin/scripts/boss-admin.mjs auth login \
  --server https://boss.example.com \
  --name "MacBook Pro" \
  --json

# 若线上配置了自定义后台路径（如 /ops-console），可直接附带在 --server 或单独传 --admin-path
node ~/.agents/skills/boss-admin/scripts/boss-admin.mjs auth login \
  --server https://boss.example.com/ops-console \
  --profile prod \
  --name "MacBook Pro" \
  --json
```

1. 终端会在 `stderr` 打印一次性审批链接（`<server><adminPath>/cli-auth?code=XXXX-XXXX`）。
2. 在已登录**超级管理员（`system_admin`）**账号的浏览器打开该链接，核对设备名与申请的 Scope，选择有效期（默认永不过期，或按需选 30 / 90 / 365 天）后点击「确认授权」。
3. 终端自动轮询完成令牌签发并安全落盘。

> 按最小权限原则：仅做只读巡检时传 `--scopes admin:data:read,admin:members:read`；需要页面热发布时传 `--scopes admin:data:read,admin:deploy` 或默认全量超管 Scope。

## 4. 校验身份、管理令牌与退出

```bash
# 查看当前登录超管与服务器
node ~/.agents/skills/boss-admin/scripts/boss-admin.mjs auth whoami --profile prod --json

# 列出与吊销组织内 CLI 令牌
node ~/.agents/skills/boss-admin/scripts/boss-admin.mjs auth tokens list --json
node ~/.agents/skills/boss-admin/scripts/boss-admin.mjs auth tokens revoke <tokenId> --json

# 退出登录（同步吊销远端令牌并清除本机 Keychain/文件）
node ~/.agents/skills/boss-admin/scripts/boss-admin.mjs auth logout --profile prod --json
```
