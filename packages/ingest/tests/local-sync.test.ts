import { describe, expect, it, vi } from 'vitest';
import type { Actor } from '../../authz/src/index.js';
import { LocalSyncService } from '../src/local-sync.js';

const actor: Actor = { orgId: 'org', memberId: 'owner', departmentId: null, grants: [] };
const identity = { orgId: actor.orgId, memberId: actor.memberId, deviceId: 'device' };
const result = { sessions: 2, usageRows: 3, rejected: 0, reasons: [] as string[] };
const setup = () => {
  const device = vi.fn(async () => identity);
  const sync = vi.fn(async () => result);
  return { device, sync, service: new LocalSyncService({ device, sync }) };
};

describe('local collection', () => {
  it('runs the bound owner’s collector and returns counts only', async () => {
    const { service, sync } = setup();
    expect(await service.sync(actor)).toEqual({ sessions: 2, usageRows: 3, rejected: 0 });
    expect(sync).toHaveBeenCalledOnce();
  });

  it('reports disabled collection and unavailable credentials', async () => {
    await expect(new LocalSyncService(null).sync(actor)).rejects.toMatchObject({ code: 'LOCAL_COLLECTOR_NOT_CONFIGURED' });
    const sync = vi.fn();
    await expect(new LocalSyncService({ device: async () => null, sync }).sync(actor)).rejects.toMatchObject({ code: 'LOCAL_COLLECTOR_NOT_CONFIGURED' });
    expect(sync).not.toHaveBeenCalled();
  });

  it.each([{ ...actor, memberId: 'other' }, { ...actor, orgId: 'other' }])('refuses a different member or organisation', async other => {
    const { service, sync } = setup();
    await expect(service.sync(other)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(sync).not.toHaveBeenCalled();
  });

  it('rejects concurrent collection and releases the guard after completion', async () => {
    const { service, sync } = setup();
    let finish!: (value: typeof result) => void;
    sync.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const first = service.sync(actor);
    await vi.waitFor(() => expect(sync).toHaveBeenCalledOnce());
    await expect(service.sync(actor)).rejects.toMatchObject({ code: 'LOCAL_COLLECTOR_BUSY' });
    finish(result);
    await first;
    await expect(service.sync(actor)).resolves.toMatchObject({ rejected: 0 });
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it('hides filesystem and credential errors and allows retrying', async () => {
    const { service, sync, device } = setup();
    device.mockRejectedValueOnce(new Error('private credential'));
    await expect(service.sync(actor)).rejects.toMatchObject({ code: 'LOCAL_COLLECTOR_FAILED' });
    sync.mockRejectedValueOnce(new Error('private token and path'));
    await expect(service.sync(actor)).rejects.toMatchObject({ code: 'LOCAL_COLLECTOR_FAILED', message: 'LOCAL_COLLECTOR_FAILED' });
    await expect(service.sync(actor)).resolves.toMatchObject({ rejected: 0 });
  });

  it('identifies the shared CLI lock as busy', async () => {
    const { service, sync } = setup();
    sync.mockRejectedValueOnce(Object.assign(new Error('private lock path'), { code: 'COLLECTOR_BUSY' }));
    await expect(service.sync(actor)).rejects.toMatchObject({ code: 'LOCAL_COLLECTOR_BUSY' });
  });

  it('keeps partial upload failures visible without exposing rejection details', async () => {
    const { service, sync } = setup();
    sync.mockResolvedValueOnce({ ...result, rejected: 1, reasons: ['private detail'] });
    expect(await service.sync(actor)).toEqual({ sessions: 2, usageRows: 3, rejected: 1 });
  });
});
