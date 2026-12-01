import { execFileSync } from 'node:child_process';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect,it } from 'vitest';
import { lockPath } from '../run-tests.mjs';
it('uses a local verification lock for history-free source and the common Git lock in a repository',()=>{
  const root=mkdtempSync(join(tmpdir(),'boss-gates-'));
  try{expect(lockPath(root)).toBe(join(root,'.local/verification/boss-verify.lock'));execFileSync('git',['init','-q',root]);expect(lockPath(root)).toBe(join(root,'.git/boss-verify.lock'));}finally{rmSync(root,{recursive:true,force:true});}
});
