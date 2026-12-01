import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync,existsSync,mkdirSync,readFileSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import https from 'node:https';
import assert from 'node:assert/strict';
import { exportRelease } from './release.mjs';
const root=fileURLToPath(new URL('../',import.meta.url));
const freePort=()=>new Promise((done,reject)=>{const server=createServer();server.on('error',reject);server.listen(0,'127.0.0.1',()=>{const port=server.address().port;server.close(()=>done(port));});});
const run=(file,args,options={})=>{try{return execFileSync(file,args,{encoding:'utf8',stdio:['ignore','pipe','pipe'],maxBuffer:32*1024*1024,...options});}catch{throw new Error('RELEASE_ACCEPTANCE_COMMAND_FAILED: '+file+' '+args[0]);}};
export async function runReleaseAcceptance(){
  const endpoint=JSON.parse(run('docker',['context','inspect']))[0].Endpoints.docker.Host;assert.match(endpoint,/^(unix:|npipe:|tcp:\/\/(127\.0\.0\.1|localhost):)/);
  const id=Date.now()+'-'+randomBytes(3).toString('hex');const directory=join(root,'.local/dev','w10-'+id);mkdirSync(directory,{recursive:true,mode:0o700});
  const release=exportRelease({output:join(directory,'release')});run('tar',['-xzf',release.archive,'-C',directory]);const source=join(directory,'boss-ai-'+release.version);
  assert.equal(existsSync(join(source,'.git')),false);const cert=join(directory,'certificate.pem'),key=join(directory,'private-key.pem');
  run('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','2','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1']);chmodSync(key,0o600);
  const port=String(await freePort()),http=String(await freePort());const image='boss-ai:w10-'+id;const stack=join(directory,'stack');
  const env={...process.env,BOSS_INSTALL_DIR:stack,BOSS_PUBLIC_URL:'https://127.0.0.1:'+port,BOSS_TLS_CERT:cert,BOSS_TLS_KEY:key,BOSS_ADMIN_EMAIL:'owner@example.test',BOSS_ORG_NAME:'Acme demo',BOSS_ADMIN_NAME:'Owner',BOSS_HTTPS_PORT:port,BOSS_HTTP_PORT:http,BOSS_BIND_ADDRESS:'127.0.0.1',BOSS_IMAGE:image,BOSS_COMPOSE_PROJECT:'boss-w10-'+id,BOSS_DEMO_DATA:'on'};
  const compose=args=>run('docker',['compose','--project-directory',source,'-f',join(source,'compose.yaml'),...args],{cwd:source,env});
  const request=(path,{method='GET',body,cookie,csrf}={})=>new Promise((done,reject)=>{
    const data=body?JSON.stringify(body):null;const req=https.request(env.BOSS_PUBLIC_URL+path,{method,ca:readFileSync(cert),timeout:15000,headers:{...(cookie?{Cookie:cookie}:{}),...(csrf?{'X-CSRF-Token':csrf}:{}),...(data?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(data)}:{})}},response=>{const chunks=[];response.on('data',v=>chunks.push(v));response.on('error',reject);response.on('end',()=>done({status:response.statusCode,headers:response.headers,text:Buffer.concat(chunks).toString('utf8')}));});req.on('error',reject);req.on('timeout',()=>req.destroy(new Error('RELEASE_HTTPS_TIMEOUT')));req.end(data);
  });
  let started=false;
  try{
    process.stdout.write('[W10] Installing from history-free source archive\n');run('npm',['ci','--ignore-scripts','--no-audit','--no-fund'],{cwd:source});
    run(process.execPath,['scripts/compose-setup.mjs'],{cwd:source,env});const password=readFileSync(join(stack,'bootstrap-password'),'utf8');
    started=true;compose(['up','-d','--build','--wait','--wait-timeout','120']);assert.equal((await request('/readyz')).status,200);
    const login=await request('/api/auth/login',{method:'POST',body:{email:env.BOSS_ADMIN_EMAIL,password}});assert.equal(login.status,200);
    const cookies=login.headers['set-cookie'];assert.ok(cookies.every(c=>c.includes('Secure')));const cookie=cookies.map(c=>c.split(';')[0]).join('; ');
    const tasks=JSON.parse((await request('/api/tasks?days=7',{cookie})).text);assert.equal(tasks.items.length,9);assert.ok(tasks.items.every(t=>t.title.includes('[演示]')));
    const help=await request('/help/index.html');assert.equal(help.status,200);assert.match(help.text,/使用文档/);assert.equal((await request('/help/missing.html')).status,404);
    assert.equal((await request('/.env')).status,403);assert.equal(JSON.parse((await request('/api/integrations/liekan',{cookie})).text).enabled,false);
    const manifest=JSON.parse((await request('/downloads/manifest.json')).text);assert.match(manifest.file,/^boss-ai-collector-.*\.tgz$/);
    compose(['up','-d','--wait','--wait-timeout','120']);assert.equal(readFileSync(join(stack,'bootstrap-password'),'utf8'),password);
    assert.equal(JSON.parse((await request('/api/tasks?days=7',{cookie})).text).items.length,9);
    const config=JSON.parse(compose(['config','--format','json']));assert.ok(!config.services.postgres.ports);assert.ok(!config.services.redis.ports);assert.ok(!config.services.api.environment.BOSS_MIGRATION_DATABASE_URL);assert.ok(!config.services.worker.environment.BOSS_AUTH_DATABASE_URL);
    writeFileSync(join(directory,'result.json'),JSON.stringify({sourceFiles:release.files,https:true,demoTasks:9,help:true,restartIdempotent:true,restrictedCredentials:true},null,2));
    return{sourceFiles:release.files,https:true,demoTasks:9,help:true,restartIdempotent:true,restrictedCredentials:true};
  }finally{if(started){try{compose(['down','--volumes','--remove-orphans','--timeout','5']);}catch{/* 保留本次独立项目用于检查。 */}}}
}
