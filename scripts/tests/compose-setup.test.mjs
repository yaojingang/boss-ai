import { mkdtempSync,writeFileSync,readFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach,expect,it } from 'vitest';
import { prepareCompose } from '../compose-setup.mjs';
const dirs=[];afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
it('rejects missing identity and mismatched HTTPS ports before writing configuration',()=>{
  expect(()=>prepareCompose({})).toThrow(/请填写/);
  const config={BOSS_PUBLIC_URL:'https://example.com',BOSS_TLS_CERT:'unused',BOSS_TLS_KEY:'unused',BOSS_ADMIN_EMAIL:'owner@example.com'};
  expect(()=>prepareCompose(config)).toThrow(/端口一致/);
  expect( ( ()=>prepareCompose({...config,BOSS_DEMO_DATA:'yes'})) ).toThrow(/on 或 off/);
  const dir=mkdtempSync(join(tmpdir(),'boss-rp-'));dirs.push(dir);
  const certPair=mkdtempSync(join(tmpdir(),'boss-rp-tls-'));dirs.push(certPair);
  expect(()=>prepareCompose({...config,BOSS_INSTALL_DIR:dir,BOSS_REVERSE_PROXY:'true',BOSS_BIND_ADDRESS:'0.0.0.0',BOSS_HTTPS_PORT:'18643'})).toThrow(/端口一致/);
});
it('preserves an existing installation and credentials and refuses a different identity',()=>{
  const dir=mkdtempSync(join(tmpdir(),'boss-setup-'));dirs.push(dir);
  const state={version:1,id:'abcdef123456',publicUrl:'https://example.com:8443',active:null,previous:null,images:{},admin:{email:'owner@example.com'}};
  writeFileSync(join(dir,'deployment.json'),JSON.stringify(state));writeFileSync(join(dir,'bootstrap-password'),'synthetic-keep');
  const config={BOSS_INSTALL_DIR:dir,BOSS_PUBLIC_URL:state.publicUrl,BOSS_TLS_CERT:'unused',BOSS_TLS_KEY:'unused',BOSS_ADMIN_EMAIL:state.admin.email};
  expect(prepareCompose(config)).toEqual({directory:dir,initialized:false});expect(readFileSync(join(dir,'bootstrap-password'),'utf8')).toBe('synthetic-keep');
  expect(prepareCompose({...config,BOSS_PUBLIC_URL:state.publicUrl+'/'})).toEqual({directory:dir,initialized:false});
  expect(()=>prepareCompose({...config,BOSS_ADMIN_EMAIL:'other@example.com'})).toThrow(/不一致/);
  const adminDir=mkdtempSync(join(tmpdir(),'boss-admin-default-'));dirs.push(adminDir);
  writeFileSync(join(adminDir,'deployment.json'),JSON.stringify({...state,admin:{email:'admin'}}));
  expect(prepareCompose({BOSS_INSTALL_DIR:adminDir,BOSS_PUBLIC_URL:state.publicUrl,BOSS_TLS_CERT:'unused',BOSS_TLS_KEY:'unused'})).toEqual({directory:adminDir,initialized:false});
});
