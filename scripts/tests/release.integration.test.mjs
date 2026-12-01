import { expect,it } from 'vitest';
import { runReleaseAcceptance } from '../test-release.mjs';
it('installs the exported source through Compose with HTTPS, private credentials, docs and opt-in demo data',async()=>{
  expect(await runReleaseAcceptance()).toMatchObject({https:true,demoTasks:9,help:true,restartIdempotent:true,restrictedCredentials:true});
});
