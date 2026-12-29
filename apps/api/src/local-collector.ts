import { homedir } from 'node:os';
import { Collector, type CollectorConfig } from '../../collector/src/collector.js';
import { defaultTokenStore, type TokenStore } from '../../collector/src/token-store.js';
import type { DeviceContext } from '../../../packages/ingest/src/devices.js';
import type { LocalCollectorPort } from '../../../packages/ingest/src/local-sync.js';
import type { LocalWorkbenchProbePort } from '../../../packages/ingest/src/workbenches.js';
import { fail } from '../../../packages/iam/src/errors.js';

/** 由本机 API 装配采集器；复用 CLI 的目录清单、增量状态和文件互斥锁。 */
export function createLocalCollectorPort({ directory, port, authenticate, tokens = defaultTokenStore(directory), sourceHome = homedir() }: {
  directory: string; port: number; authenticate: (token: unknown) => Promise<DeviceContext | null>; tokens?: TokenStore; sourceHome?: string;
}): LocalCollectorPort & LocalWorkbenchProbePort {
  const collector = new Collector({ configDir: directory, sourceHome, tokens });
  const matchesServer = (config: CollectorConfig) => {
    let server: URL;
    try { server = new URL(config.server); } catch { return false; }
    return server.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(server.hostname)
      && Number(server.port || 80) === port && !server.username && !server.password;
  };
  return {
    async device() {
      const config = collector.config();
      const token = tokens.load();
      if (!config || !token || !matchesServer(config)) return null;
      const device = await authenticate(token);
      return device?.deviceId === config.deviceId ? device : null;
    },
    sync: expected => collector.sync({ authorize: async (config, token) => {
      if (!matchesServer(config)) throw fail('NOT_FOUND');
      const current = await authenticate(token);
      if (!current || current.deviceId !== config.deviceId || current.deviceId !== expected.deviceId
        || current.orgId !== expected.orgId || current.memberId !== expected.memberId) throw fail('NOT_FOUND');
    } }),
    probe: target => collector.probeWorkbench(target),
  };
}
