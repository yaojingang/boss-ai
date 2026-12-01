import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalCollectorPort } from '../src/local-collector.js';

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
const device = { orgId: 'org', memberId: 'owner', deviceId: 'paired-device' };
const setup = (server = 'http://127.0.0.1:18600') => {
  const directory = mkdtempSync(join(tmpdir(), 'boss-local-'));
  directories.push(directory);
  writeFileSync(join(directory, 'config.json'), JSON.stringify({ server, deviceId: device.deviceId }));
  const authenticate = vi.fn(async () => device);
  const tokens = { load: () => 'local-test-token', save: vi.fn(), clear: vi.fn() };
  const port = createLocalCollectorPort({ directory, port: 18600, authenticate, tokens, sourceHome: directory });
  return { directory, authenticate, port };
};

describe('local collector adapter', () => {
  it('authenticates the saved device before reading logs', async () => {
    const { port, authenticate } = setup();
    expect(await port.device()).toEqual(device);
    expect(authenticate).toHaveBeenCalledWith('local-test-token');
  });

  it.each(['https://example.com', 'http://127.0.0.1:9999', 'http://user:password@127.0.0.1:18600', 'invalid'])('refuses an unexpected upload server', async server => {
    const { port, authenticate } = setup(server);
    expect(await port.device()).toBeNull();
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('refuses a replaced device identity', async () => {
    const { port, authenticate } = setup();
    authenticate.mockResolvedValueOnce({ ...device, deviceId: 'different' });
    expect(await port.device()).toBeNull();
  });

  it('rechecks the exact device and upload server before scanning', async () => {
    const { port, authenticate, directory } = setup();
    const expected = (await port.device())!;
    authenticate.mockResolvedValueOnce({ ...device, memberId: 'other' });
    await expect(port.sync(expected)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    writeFileSync(join(directory, 'config.json'), JSON.stringify({ server: 'https://elsewhere.example', deviceId: device.deviceId }));
    await expect(port.sync(expected)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses missing configuration and missing credentials', async () => {
    const { directory, port } = setup();
    rmSync(join(directory, 'config.json'));
    expect(await port.device()).toBeNull();
    const missingToken = createLocalCollectorPort({ directory, port: 18600, authenticate: vi.fn(), tokens: { load: () => null, save: vi.fn(), clear: vi.fn() }, sourceHome: directory });
    expect(await missingToken.device()).toBeNull();
  });
});
