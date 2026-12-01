import { mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync,symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { afterEach,expect,it } from 'vitest';
import { exportRelease,scanReleaseFiles } from '../release.mjs';
const dirs=[];const directory=()=>{const path=mkdtempSync(join(tmpdir(),'boss-release-'));dirs.push(path);return path;};
afterEach(()=>{for(const path of dirs.splice(0))rmSync(path,{recursive:true,force:true});});
it('exports tracked public files without Git history, local data or private instructions',()=>{
  const root=directory();execFileSync('git',['init','-q',root]);
  const files={'package.json':'{"name":"boss-ai","version":"0.1.0"}','README.md':'# BOSS AI','LICENSE':'Apache license fixture','compose.yaml':'services: {}','guide/index.md':'# 安装','apps/api/source.ts':'export const version=1;','AGENTS.md':'PRIVATE-INSTRUCTIONS','prototype/client.txt':'PRIVATE-CUSTOMER','docs/plan.md':'PRIVATE-PLAN','.env':'PRIVATE-SECRET'};
  for(const [name,value]of Object.entries(files)){mkdirSync(join(root,name,'..'),{recursive:true});writeFileSync(join(root,name),value);}
  execFileSync('git',['-C',root,'add','.']);writeFileSync(join(root,'untracked-secret'),'must stay local');
  const output=join(root,'.local/release');const result=exportRelease({root,output});
  expect(existsSync(result.archive)).toBe(true);const unpack=directory();execFileSync('tar',['-xzf',result.archive,'-C',unpack]);
  const tree=join(unpack,'boss-ai-0.1.0');expect(readFileSync(join(tree,'README.md'),'utf8')).toBe('# BOSS AI');
  for(const path of ['.git','.env','AGENTS.md','prototype','docs','untracked-secret'])expect(existsSync(join(tree,path))).toBe(false);
  const manifest=JSON.parse(readFileSync(join(tree,'release-manifest.json'),'utf8'));expect(manifest.files.some(f=>f.path==='apps/api/source.ts')).toBe(true);
  expect(readFileSync(result.checksums,'utf8')).toContain(result.sha256);
  expect(exportRelease({root:tree,output:join(unpack,'repacked')}).files).toBe(manifest.files.length);
});
it('blocks credential material and real local paths without printing matched values',()=>{
  const root=directory();mkdirSync(join(root,'apps'));const secret='AKIA'+'Z'.repeat(16);writeFileSync(join(root,'apps/bad.txt'),'key='+secret);
  const issues=scanReleaseFiles(root,['apps/bad.txt']);expect(issues).toEqual([{path:'apps/bad.txt',rule:'credential'}]);expect(JSON.stringify(issues)).not.toContain(secret);
  writeFileSync(join(root,'apps/bad.txt'),'/Users/'+'private-owner/private-project');expect(scanReleaseFiles(root,['apps/bad.txt'])).toEqual([{path:'apps/bad.txt',rule:'private-path'}]);
  writeFileSync(join(root,'apps/bad.txt'),'https://example.com');expect(scanReleaseFiles(root,['apps/bad.txt'])).toEqual([]);
  writeFileSync(join(root,'apps/bad.txt'),'boss_'+'x'.repeat(42)+'-');expect(scanReleaseFiles(root,['apps/bad.txt'])).toEqual([{path:'apps/bad.txt',rule:'credential'}]);
  writeFileSync(join(root,'apps/bad.txt'),'BOSS_BOOTSTRAP_PASSWORD='+'Q'.repeat(32));expect(scanReleaseFiles(root,['apps/bad.txt'])).toEqual([{path:'apps/bad.txt',rule:'credential'}]);
});
it('refuses tracked paths whose ancestor points outside the source checkout',()=>{
  const root=directory(),outside=directory();execFileSync('git',['init','-q',root]);mkdirSync(join(root,'apps'));
  for(const [file,value]of Object.entries({'package.json':'{"version":"0.1.0"}','README.md':'# BOSS','LICENSE':'license','compose.yaml':'services: {}','apps/source.ts':'export const x=1'}))writeFileSync(join(root,file),value);
  execFileSync('git',['-C',root,'add','.']);rmSync(join(root,'apps'),{recursive:true});writeFileSync(join(outside,'source.ts'),'PRIVATE-OUTSIDE');symlinkSync(outside,join(root,'apps'),'dir');
  expect(()=>exportRelease({root})).toThrow('NON_REGULAR_RELEASE_PATH');
});
it('excludes deployment credentials even when an installation under deploy was tracked',()=>{
  const root=directory();execFileSync('git',['init','-q',root]);mkdirSync(join(root,'deploy/install'),{recursive:true});
  for(const [file,value]of Object.entries({'package.json':'{"version":"0.1.0"}','README.md':'# BOSS','LICENSE':'license','compose.yaml':'services: {}','deploy/install/owner.env':'BOSS_BOOTSTRAP_PASSWORD=private-value','deploy/install/postgres-password':'private-value','deploy/install/api.env':'private-value','deploy/install/deployment.json':'{}','deploy/install/other.txt':'PRIVATE-RUNTIME'}))writeFileSync(join(root,file),value);
  execFileSync('git',['-C',root,'add','.']);const result=exportRelease({root});const list=execFileSync('tar',['-tzf',result.archive],{encoding:'utf8'});expect(list).not.toContain('deploy/install');
});
it('checks metadata paths before parsing and keeps invalid JSON values out of errors',()=>{
  for(const name of ['package.json','release-manifest.json']){
    const root=directory(),outside=directory();writeFileSync(join(root,'package.json'),'{"version":"0.1.0"}');
    writeFileSync(join(outside,'metadata'),'privatepass123');if(name==='package.json')rmSync(join(root,name));symlinkSync(join(outside,'metadata'),join(root,name));
    expect(()=>exportRelease({root})).toThrow('NON_REGULAR_RELEASE_PATH');
  }
  const root=directory();writeFileSync(join(root,'package.json'),'privatepass123');
  expect(()=>exportRelease({root})).toThrow('INVALID_RELEASE_JSON: package.json');
});
