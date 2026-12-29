import { readFileSync,existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Deployment,validatePublicUrl } from './deployment.mjs';
export function prepareCompose(env){
  const directory=resolve(env.BOSS_INSTALL_DIR??'.local/dev/standalone');
  if(!env.BOSS_PUBLIC_URL||!env.BOSS_TLS_CERT||!env.BOSS_TLS_KEY)throw new Error('请填写 .env 中的 BOSS_PUBLIC_URL、BOSS_TLS_CERT、BOSS_TLS_KEY');
  const adminEmail=(env.BOSS_ADMIN_EMAIL??'admin').trim()||'admin';
  const publicUrl=validatePublicUrl(env.BOSS_PUBLIC_URL);
  if(env.BOSS_DEMO_DATA&&!['on','off'].includes(env.BOSS_DEMO_DATA))throw new Error('BOSS_DEMO_DATA 只能为 on 或 off');
  const bind=env.BOSS_BIND_ADDRESS??'127.0.0.1';
  const reverseProxy=env.BOSS_REVERSE_PROXY==='true'&&bind==='127.0.0.1';
  if(!reverseProxy&&(new URL(env.BOSS_PUBLIC_URL).port||'443')!==(env.BOSS_HTTPS_PORT??'8443'))throw new Error('BOSS_HTTPS_PORT 必须与 BOSS_PUBLIC_URL 的端口一致');
  const deploy=new Deployment(directory);
  if(existsSync(resolve(directory,'deployment.json'))){const state=deploy.state();if(state.publicUrl!==publicUrl||state.admin.email!==adminEmail)throw new Error('已有部署与 .env 不一致，请保留原配置或使用新的空目录');return{directory,initialized:false};}
  deploy.initialize({publicUrl,certificate:env.BOSS_TLS_CERT,key:env.BOSS_TLS_KEY,email:adminEmail,org:env.BOSS_ORG_NAME??'示例团队',name:env.BOSS_ADMIN_NAME??'管理员',bind:env.BOSS_BIND_ADDRESS??'127.0.0.1',httpPort:env.BOSS_HTTP_PORT??'8080'});
  return{directory,initialized:true};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{
    if(process.argv.length!==2)throw new Error('Usage: npm run deploy:setup');
    if(existsSync('.env'))process.loadEnvFile('.env');
    const result=prepareCompose(process.env);const state=JSON.parse(readFileSync(resolve(result.directory,'deployment.json'),'utf8'));
    process.stdout.write(`${result.initialized?'已初始化':'保留现有'}部署目录：${result.directory}\n启动：docker compose up -d --build --wait\n访问：${state.publicUrl}\n管理员初始密码：${result.directory}/bootstrap-password\n`);
  }catch(error){process.stderr.write(String(error.message)+'\n');process.exitCode=1;}
}
