import { MIGRATION_MANIFEST } from '../../packages/database/src/version.ts';
import { expect, it } from 'vitest';
import { runDeploymentAcceptance } from '../test-deployment.mjs';

it('verifies a real HTTPS production stack, installed collectors, cutover, rollback and restore', async () => {
  const report = await runDeploymentAcceptance({ image: process.env.BOSS_D1_TEST_IMAGE });
  expect(report).toMatchObject({ https: true, priceVersion: true, systemUsage:true, unconfiguredReassessment: true, members: 2, collectorUpgradePreservesPairing: true, edgeDownload: true, switchAndRollback: true, restore: { migrations: MIGRATION_MANIFEST.length, members: 2 } });
  if (process.platform === 'darwin') expect(report.nativeMacAutostart).toBe(true);
});
