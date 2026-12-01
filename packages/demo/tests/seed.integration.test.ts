import { beforeAll,afterAll,expect,it } from 'vitest';
import { startTestDatabase,type TestDatabase } from '../../database/tests/postgres.js';
import { bootstrapOrganization } from '../../iam/src/bootstrap.js';
import { seedDemoData } from '../src/seed.js';
import { DigestPipeline } from '../../work/src/pipeline.js';
let db:TestDatabase;let orgId:string;
beforeAll(async()=>{db=await startTestDatabase();orgId=(await bootstrapOrganization(db.owner,{orgName:'Acme demo',adminName:'Owner',adminEmail:'owner@example.test',password:'synthetic demo password'})).orgId;});
afterAll(async()=>{await db?.close();});
it('requires explicit opt-in and keeps a normal installation empty',async()=>{
  await expect(seedDemoData(db.owner,orgId,false)).rejects.toThrow('DEMO_NOT_ENABLED');expect((await db.owner.query('SELECT count(*)::int n FROM boss.ai_sessions')).rows[0].n).toBe(0);
});
it('seeds fictional work atomically and leaves external delivery disabled',async()=>{
  expect(await seedDemoData(db.owner,orgId,true,new Date('2026-11-13T08:00:00Z'))).toMatchObject({seeded:true});
  expect((await db.owner.query('SELECT count(*)::int n FROM boss.tasks')).rows[0].n).toBeGreaterThan(0);
  expect((await db.owner.query('SELECT count(*)::int n FROM boss.usage_daily')).rows[0].n).toBeGreaterThan(0);
  expect((await db.owner.query('SELECT * FROM boss.push_outbox')).rows).toEqual([]);
  expect((await db.owner.query('SELECT count(*)::int n FROM boss_auth.accounts')).rows[0].n).toBe(1);
  expect(await seedDemoData(db.owner,orgId,true)).toMatchObject({seeded:false});
  const admin=(await db.owner.query('SELECT member_id FROM boss_auth.accounts WHERE org_id=$1',[orgId])).rows[0].member_id;
  await new DigestPipeline(db.runtime,null).run(orgId,admin,'2026-11-13');
  expect((await db.owner.query('SELECT count(*)::int n FROM boss.tasks WHERE org_id=$1',[orgId])).rows[0].n).toBe(9);
});
it('denies runtime credentials and refuses to mix demo data into another populated organization',async()=>{
  await expect(seedDemoData(db.runtime,orgId,true)).rejects.toBeDefined();
  const other=(await db.owner.query("INSERT INTO boss.orgs(name) VALUES('Other') RETURNING id")).rows[0].id;
  await db.owner.query("INSERT INTO boss.members(org_id,kind,name) VALUES($1,'human','One'),($1,'human','Two')",[other]);
  await expect(seedDemoData(db.owner,other,true)).rejects.toThrow('DEMO_REQUIRES_EMPTY_ORGANIZATION');
});
