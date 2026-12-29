import { execFileSync } from 'node:child_process';
import { chmodSync,chownSync,cpSync,existsSync,mkdirSync,statSync } from 'node:fs';
import pg from 'pg';
// 一次性运维容器完成迁移、运行时角色和首次管理员；API 与 worker 仅持有运行时凭据。
try{
  execFileSync(process.execPath,['scripts/ops.mjs','db:migrate'],{stdio:'inherit'});
  execFileSync(process.execPath,['scripts/ops.mjs','runtime:provision'],{stdio:'inherit'});
  const pool=new pg.Pool({connectionString:process.env.BOSS_MIGRATION_DATABASE_URL,max:1});
  try{
    const rows=(await pool.query('SELECT id FROM boss.orgs')).rows;
    if(!rows.length)execFileSync(process.execPath,['dist/apps/api/src/auth-bootstrap.js','--org',process.env.BOSS_ORG_NAME??'示例团队','--name',process.env.BOSS_ADMIN_NAME??'管理员','--email',(process.env.BOSS_ADMIN_EMAIL??'admin').trim()||'admin'],{stdio:'inherit'});
    if(process.env.BOSS_DEMO_DATA==='on'){
      const {seedDemoData}=await import('../dist/packages/demo/src/seed.js');const orgs=(await pool.query('SELECT id FROM boss.orgs')).rows;
      if(orgs.length!==1)throw new Error('DEMO_REQUIRES_SINGLE_ORGANIZATION');await seedDemoData(pool,orgs[0].id,true);
    }
  }finally{await pool.end();}
  mkdirSync('/srv/public/releases/blue/downloads',{recursive:true});mkdirSync('/srv/public/assets',{recursive:true});mkdirSync('/srv/public/web-live',{recursive:true});
  if(existsSync('/srv/web-live')){mkdirSync('/srv/web-live/releases',{recursive:true});mkdirSync('/srv/web-live/assets',{recursive:true});for(const dir of ['/srv/web-live','/srv/web-live/releases','/srv/web-live/assets'])if(statSync(dir).uid!==1000){chmodSync(dir,0o755);chownSync(dir,1000,1000);}}
  cpSync('/app/apps/web/dist','/srv/public/releases/blue',{recursive:true});cpSync('/app/apps/web/dist/assets','/srv/public/assets',{recursive:true});
  cpSync('/app/collector-release','/srv/public/releases/blue/downloads',{recursive:true});
  process.stdout.write('Standalone installation ready\n');
}catch{process.stderr.write('COMPOSE_BOOTSTRAP_FAILED: 请核对配置、迁移和已有数据；应用尚未启动\n');process.exitCode=1;}
