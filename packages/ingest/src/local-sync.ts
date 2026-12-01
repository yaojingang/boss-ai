import type { Actor } from '../../authz/src/index.js';
import { DomainError, fail } from '../../iam/src/errors.js';
import type { DeviceContext } from './devices.js';

export interface LocalSyncResult { readonly sessions: number; readonly usageRows: number; readonly rejected: number }
export interface LocalCollectorPort {
  device(): Promise<DeviceContext | null>;
  sync(device: DeviceContext): Promise<LocalSyncResult>;
}

/** 本机采集只允许绑定成员触发；网页输入不会进入采集目录、上传地址或执行参数。 */
export class LocalSyncService {
  private busy = false;
  constructor(private readonly collector: LocalCollectorPort | null) {}

  async sync(actor: Actor): Promise<LocalSyncResult> {
    if (!this.collector) throw fail('LOCAL_COLLECTOR_NOT_CONFIGURED');
    const device = await this.collector.device().catch(() => { throw fail('LOCAL_COLLECTOR_FAILED'); });
    if (!device) throw fail('LOCAL_COLLECTOR_NOT_CONFIGURED');
    if (device.orgId !== actor.orgId || device.memberId !== actor.memberId) throw fail('NOT_FOUND');
    if (this.busy) throw fail('LOCAL_COLLECTOR_BUSY');
    this.busy = true;
    try {
      const { sessions, usageRows, rejected } = await this.collector.sync(device);
      return { sessions, usageRows, rejected };
    } catch (error) {
      if (error instanceof DomainError) throw error;
      if (error instanceof Error && 'code' in error && error.code === 'COLLECTOR_BUSY') throw fail('LOCAL_COLLECTOR_BUSY');
      throw fail('LOCAL_COLLECTOR_FAILED');
    } finally { this.busy = false; }
  }
}
