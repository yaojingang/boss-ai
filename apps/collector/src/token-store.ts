import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** 设备令牌单独保存，不写进 config.json。 */
export interface TokenStore {
  save(token: string): void;
  load(): string | null;
  clear(): void;
}

/** 权限 0600 的本地文件；非 macOS 或钥匙串不可用时使用。 */
export class FileTokenStore implements TokenStore {
  private readonly path: string;

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.path = join(directory, 'token');
  }

  save(token: string) {
    writeFileSync(this.path, token, { mode: 0o600 });
    chmodSync(this.path, 0o600);
  }

  load() {
    return existsSync(this.path) ? readFileSync(this.path, 'utf8').trim() || null : null;
  }

  clear() {
    if (existsSync(this.path)) unlinkSync(this.path);
  }
}

const SERVICE = 'boss-ai-collector';

/** macOS 钥匙串：令牌经 security 命令写入，不落盘。 */
export class KeychainTokenStore implements TokenStore {
  constructor(private readonly account: string = 'device') {}

  save(token: string) {
    execFileSync('security', ['add-generic-password', '-U', '-a', this.account, '-s', SERVICE, '-w', token], { stdio: 'ignore' });
  }

  load() {
    try {
      return execFileSync('security', ['find-generic-password', '-a', this.account, '-s', SERVICE, '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
    } catch {
      return null;
    }
  }

  clear() {
    try {
      execFileSync('security', ['delete-generic-password', '-a', this.account, '-s', SERVICE], { stdio: 'ignore' });
    } catch {
      // 不存在时忽略
    }
  }
}

export function defaultTokenStore(configDir: string): TokenStore {
  const choice = process.env.BOSS_COLLECTOR_TOKEN_STORE;
  if (choice === 'file' || (choice !== 'keychain' && process.platform !== 'darwin')) return new FileTokenStore(configDir);
  return new KeychainTokenStore();
}
