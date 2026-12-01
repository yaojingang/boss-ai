import { z } from 'zod';
import type { LiekanReconciliation } from '../../../contracts/src/liekan.js';
import { createHash,randomUUID } from 'node:crypto';
import { reachFor,type Actor } from '../../../authz/src/index.js';
import { redactSummary } from '../../../contracts/src/collector.js';
import { withOrgTransaction,type ConnectionPool } from '../../../database/src/transactions.js';
import { fail } from '../../../iam/src/errors.js';
import type { SourceService } from '../../../ingest/src/sources.js';
import type { EvidenceService } from '../../../work/src/evidence.js';
import { gatewayPageSchema,outputSchema,pullWindow,verifyOutputSignature,type GatewayCall,type LiekanConfig } from './protocol.js';
import { readJson } from './transport.js';
import type { PoolClient } from 'pg';
import type { AttentionItem } from '../../../contracts/src/attention.js';
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
type Window=NonNullable<ReturnType<typeof pullWindow>>;
export class LiekanService {
  constructor(private readonly pool:ConnectionPool,private readonly config:LiekanConfig|null,private readonly sources:Pick<SourceService,'integrationSource'|'touchIntegration'>,private readonly evidence:Pick<EvidenceService,'recordExternal'>,private readonly now:()=>Date=()=>new Date(),private readonly fetcher:typeof fetch=fetch){}
  private authorize(actor:Actor){
    if(this.config&&actor.orgId!==this.config.orgId)throw fail('NOT_FOUND');
    if(reachFor(actor,'boss.sources.manage').kind!=='org')throw fail('FORBIDDEN');
  }
  async attention(client:PoolClient,memberIds:readonly string[],date:string,timezone:string):Promise<AttentionItem[]>{
    const c=this.config;if(!c?.gateway||!memberIds.length)return[];
    const rows=(await client.query<{member_id:string;name:string;date:string;model:string;difference:string}>(`WITH day AS (
      SELECT max(local_date) AS date FROM boss.liekan_pulls WHERE org_id=$1 AND source_id=$2 AND status='complete' AND local_date<=$3::date
    ), g AS (SELECT member_id,model,sum(input::numeric+output+cache_read+cache_write) AS total FROM boss.liekan_calls,day
      WHERE org_id=$1 AND source_id=$2 AND member_id=ANY($4::uuid[]) AND occurred_at>=(day.date::timestamp AT TIME ZONE $5) AND occurred_at<((day.date+1)::timestamp AT TIME ZONE $5) GROUP BY member_id,model),
    l AS (SELECT member_id,model,sum(input::numeric+output+cache_read+cache_write) AS total FROM boss.usage_records,day WHERE tool<>'api' AND member_id=ANY($4::uuid[])
      AND bucket_start>=(day.date::timestamp AT TIME ZONE $5) AND bucket_start<((day.date+1)::timestamp AT TIME ZONE $5) GROUP BY member_id,model)
    SELECT coalesce(g.member_id,l.member_id) AS member_id,m.name,to_char(day.date,'YYYY-MM-DD') AS date,coalesce(g.model,l.model) AS model,(coalesce(g.total,0)-coalesce(l.total,0))::text AS difference
      FROM g FULL JOIN l ON l.member_id=g.member_id AND l.model=g.model JOIN boss.members m ON m.id=coalesce(g.member_id,l.member_id) CROSS JOIN day
      WHERE coalesce(g.total,0)<>coalesce(l.total,0) ORDER BY member_id,model LIMIT 20`,[c.orgId,c.gateway.sourceId,date,memberIds,timezone])).rows;
    return rows.map(r=>({kind:'gateway',memberId:r.member_id,name:r.name,date:r.date,model:r.model,difference:r.difference}));
  }
  async status(actor:Actor){
    this.authorize(actor);const c=this.config;
    if(!c)return{enabled:false,gateway:false,oidc:false,outputs:[]};
    return withOrgTransaction(this.pool,actor,async({client})=>({enabled:true,gateway:!!c.gateway,oidc:!!c.oidc,portalUrl:c.portalUrl,outputs:c.outputs.map(o=>({sourceId:o.sourceId,project:o.project})),lastPull:(await client.query("SELECT to_char(local_date,'YYYY-MM-DD') AS date,status,calls,finished_at AS \"finishedAt\" FROM boss.liekan_pulls WHERE source_id=$1 ORDER BY local_date DESC LIMIT 1",[c.gateway?.sourceId??null])).rows[0]??null}));
  }
  async receive(sourceId:string,headers:Readonly<Record<string,string|readonly string[]|undefined>>,raw:Buffer|undefined,body:unknown){
    const c=this.config,binding=c?.outputs.find(s=>s.sourceId===sourceId);
    if(!c||!binding)throw fail('NOT_FOUND');
    if(!raw||!verifyOutputSignature(binding.secret,raw,headers,this.now()))throw fail('UNAUTHENTICATED');
    const parsed=outputSchema.safeParse(body);if(!parsed.success)throw fail('VALIDATION');
    const record=parsed.data;const url=new URL(record.url);
    url.search='';url.hash='';
    if(url.origin!==new URL(c.portalUrl).origin||url.href.length>600)throw fail('VALIDATION');
    const digest=createHash('sha256').update(raw).digest('hex');
    return withOrgTransaction(this.pool,c,async tx=>{
      await this.sources.integrationSource(tx,sourceId,('猎看 GEO · '+binding.project).slice(0,120));
      const inserted=await tx.client.query('INSERT INTO boss.liekan_deliveries(org_id,source_id,external_id,request_hash) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING external_id',[c.orgId,sourceId,headers['x-liekan-delivery'],digest]);
      if(!inserted.rowCount){
        const previous=(await tx.client.query<{request_hash:string}>('SELECT request_hash FROM boss.liekan_deliveries WHERE source_id=$1 AND external_id=$2',[sourceId,headers['x-liekan-delivery']])).rows[0]!;
        if(previous.request_hash!==digest)throw fail('IDEMPOTENCY_CONFLICT');
        return{status:'duplicate',artifacts:0};
      }
      const artifacts=await this.evidence.recordExternal(tx,sourceId,binding.project,[{kind:record.kind,ref:record.externalId,title:redactSummary(record.title.split(/\r?\n/)[0])??'猎看业务产出',url:url.href,occurredAt:record.occurredAt,authorEmail:record.memberEmail,authorAccount:null}]);
      await this.sources.touchIntegration(tx,sourceId,this.now());return{status:'accepted',artifacts};
    });
  }
  async reconciliation(actor:Actor,date:string,query:{limit:number;cursor?:string|undefined}={limit:50}){
    this.authorize(actor);if(!this.config?.gateway)throw fail('INTEGRATION_NOT_CONFIGURED');
    const decoded=query.cursor?z.object({memberId:z.uuid(),model:z.string().min(1).max(100)}).strict().safeParse((()=>{try{return JSON.parse(Buffer.from(query.cursor!,'base64url').toString('utf8'));}catch{return null;}})()):null;
    if(decoded&&!decoded.success)throw fail('VALIDATION');
    return withOrgTransaction(this.pool,actor,async({client})=>{
      const timezone=(await client.query<{timezone:string}>('SELECT timezone FROM boss.orgs WHERE id=$1',[actor.orgId])).rows[0]!.timezone;
      const reach=reachFor(actor,'boss.team.view');
      const rows=(await client.query<LiekanReconciliation['items'][number]>(`WITH visible AS (SELECT id FROM boss.members WHERE id=$4::uuid OR $5::boolean OR department_id=ANY($6::uuid[])), g AS (
        SELECT member_id,model,sum(input::numeric+output+cache_read+cache_write) AS tokens,sum(cost_minor) AS cost FROM boss.liekan_calls
        WHERE source_id=$1 AND member_id IN (SELECT id FROM visible) AND occurred_at>=($2::timestamp AT TIME ZONE $3) AND occurred_at<(($2::timestamp+interval '1 day') AT TIME ZONE $3) GROUP BY member_id,model
      ), l AS (SELECT member_id,model,sum(input::numeric+output+cache_read+cache_write) AS tokens FROM boss.usage_records
        WHERE tool<>'api' AND member_id IN (SELECT id FROM visible) AND bucket_start>=($2::timestamp AT TIME ZONE $3) AND bucket_start<(($2::timestamp+interval '1 day') AT TIME ZONE $3) GROUP BY member_id,model)
      SELECT m.id AS "memberId",m.name AS "memberName",coalesce(g.model,l.model) AS model,coalesce(g.tokens,0)::text AS "gatewayTokens",coalesce(l.tokens,0)::text AS "localTokens",
        (coalesce(g.tokens,0)-coalesce(l.tokens,0))::text AS difference,coalesce(g.cost,0)::text AS "costCents"
      FROM g FULL JOIN l ON g.member_id=l.member_id AND g.model=l.model JOIN boss.members m ON m.id=coalesce(g.member_id,l.member_id)
      WHERE (m.id=$4::uuid OR $5::boolean OR m.department_id=ANY($6::uuid[])) AND ($7::uuid IS NULL OR (m.id,coalesce(g.model,l.model))>($7::uuid,$8::text)) ORDER BY m.id,model LIMIT $9`,[this.config!.gateway!.sourceId,date,timezone,actor.memberId,reach.kind==='org',reach.kind==='departments'?reach.ids:[],decoded?.success?decoded.data.memberId:null,decoded?.success?decoded.data.model:null,query.limit+1])).rows;
      const unmatchedCalls=Number((await client.query('SELECT count(*) FROM boss.liekan_calls WHERE source_id=$1 AND member_id IS NULL AND occurred_at>=($2::timestamp AT TIME ZONE $3) AND occurred_at<(($2::timestamp+interval \'1 day\') AT TIME ZONE $3)',[this.config!.gateway!.sourceId,date,timezone])).rows[0].count);
      const items=rows.slice(0,query.limit);const last=items.at(-1);
      return{date,items,unmatchedCalls,nextCursor:rows.length>query.limit&&last?Buffer.from(JSON.stringify({memberId:last.memberId,model:last.model})).toString('base64url'):null};
    });
  }
  async pull(actor:Actor,date?:string){this.authorize(actor);if(!this.config?.gateway)throw fail('INTEGRATION_NOT_CONFIGURED');return this.pullDue(date);}
  async pullDue(requestedDate?:string){
    const c=this.config,g=c?.gateway;if(!c||!g)return{status:'disabled'};
    const window=await withOrgTransaction(this.pool,c,async({client})=>{
      const row=(await client.query<{timezone:string}>('SELECT timezone FROM boss.orgs WHERE id=$1',[c.orgId])).rows[0];const due=row?pullWindow(this.now(),row.timezone):null;if(!due)return null;
      if(requestedDate&&requestedDate>due.date)throw fail('VALIDATION');
      const pending=(await client.query<{date:string}>(`SELECT to_char(d,'YYYY-MM-DD') AS date FROM generate_series(
        coalesce((SELECT min(local_date) FROM boss.liekan_pulls WHERE source_id=$1),$2::date),$2::date,interval '1 day') d
        LEFT JOIN boss.liekan_pulls p ON p.source_id=$1 AND p.local_date=d::date WHERE p.status IS DISTINCT FROM 'complete' ORDER BY d LIMIT 1`,[g.sourceId,due.date])).rows[0];
      const date=requestedDate??pending?.date??due.date;
      const bounds=(await client.query<{from:Date;until:Date}>('SELECT ($1::date::timestamp AT TIME ZONE $2) AS "from",(($1::date+1)::timestamp AT TIME ZONE $2) AS until',[date,row!.timezone])).rows[0]!;
      return{date,from:bounds.from.toISOString(),until:bounds.until.toISOString()};
    });
    if(!window)return{status:'not_due'};
    const lease=randomUUID();
    const claimed=await withOrgTransaction(this.pool,c,async tx=>{
      await this.sources.integrationSource(tx,g.sourceId,'猎看 Token 网关');
      const result=await tx.client.query(`INSERT INTO boss.liekan_pulls(org_id,source_id,local_date,status,lease_id,lease_until) VALUES($1,$2,$3,'running',$4,$5)
        ON CONFLICT(org_id,source_id,local_date) DO UPDATE SET status='running',lease_id=EXCLUDED.lease_id,lease_until=EXCLUDED.lease_until
        WHERE boss.liekan_pulls.status='failed' OR (boss.liekan_pulls.status='running' AND boss.liekan_pulls.lease_until<$6) RETURNING lease_id`,[c.orgId,g.sourceId,window.date,lease,new Date(this.now().getTime()+600000),this.now()]);
      if(result.rowCount)return'running';
      return(await tx.client.query<{status:string}>('SELECT status FROM boss.liekan_pulls WHERE source_id=$1 AND local_date=$2',[g.sourceId,window.date])).rows[0]!.status;
    });
    if(claimed!=='running')return{status:claimed,date:window.date};
    // A concurrent worker holding a valid lease performs the network request.
    const own=await withOrgTransaction(this.pool,c,async({client})=>(await client.query('SELECT 1 FROM boss.liekan_pulls WHERE source_id=$1 AND local_date=$2 AND lease_id=$3',[g.sourceId,window.date,lease])).rowCount===1);
    if(!own)return{status:'running',date:window.date};
    try{
      const pulled=await this.readCalls(g,window);const unique=new Map<string,GatewayCall>();
      for(const record of pulled){const prior=unique.get(record.externalId);if(prior&&hash(prior)!==hash(record))throw fail('IDEMPOTENCY_CONFLICT');unique.set(record.externalId,record);}
      const records=[...unique.values()];
      return await withOrgTransaction(this.pool,c,async tx=>{
        const row=(await tx.client.query('SELECT 1 FROM boss.liekan_pulls WHERE source_id=$1 AND local_date=$2 AND lease_id=$3 FOR UPDATE',[g.sourceId,window.date,lease])).rowCount;
        if(!row)throw fail('INTEGRATION_UNAVAILABLE');
        await this.sources.integrationSource(tx,g.sourceId,'猎看 Token 网关');
        for(const record of records){
          const inserted=await tx.client.query(`INSERT INTO boss.liekan_calls(org_id,source_id,external_id,member_id,member_email,model,occurred_at,input,output,cache_read,cache_write,cost_minor,request_hash)
            VALUES($1,$2,$3,(SELECT id FROM boss.members WHERE lower(email)=$4 AND status='active'),$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING RETURNING external_id`,[c.orgId,g.sourceId,record.externalId,record.memberEmail,record.model,record.occurredAt,record.input,record.output,record.cacheRead,record.cacheWrite,record.costCents,hash(record)]);
          if(!inserted.rowCount&&(await tx.client.query<{request_hash:string}>('SELECT request_hash FROM boss.liekan_calls WHERE source_id=$1 AND external_id=$2',[g.sourceId,record.externalId])).rows[0]!.request_hash!==hash(record))throw fail('IDEMPOTENCY_CONFLICT');
        }
        await tx.client.query("UPDATE boss.liekan_pulls SET status='complete',calls=$4,finished_at=$5 WHERE source_id=$1 AND local_date=$2 AND lease_id=$3",[g.sourceId,window.date,lease,records.length,this.now()]);
        await this.sources.touchIntegration(tx,g.sourceId,this.now());return{status:'complete',date:window.date,calls:records.length};
      });
    }catch{
      await withOrgTransaction(this.pool,c,async({client})=>{await client.query("UPDATE boss.liekan_pulls SET status='failed',finished_at=$4 WHERE source_id=$1 AND local_date=$2 AND lease_id=$3",[g.sourceId,window.date,lease,this.now()]);});
      throw fail('INTEGRATION_UNAVAILABLE');
    }
  }
  private async readCalls(g:NonNullable<LiekanConfig['gateway']>,window:Window):Promise<GatewayCall[]>{
    const result:GatewayCall[]=[];const seen=new Set<string>();let cursor:string|null=null;const deadline=Date.now()+60000;
    for(let page=0;page<100;page++){
      const url=new URL(g.url);url.searchParams.set('from',window.from);url.searchParams.set('until',window.until);if(cursor)url.searchParams.set('cursor',cursor);
      const remaining=deadline-Date.now();if(remaining<=0)throw fail('INTEGRATION_UNAVAILABLE');
      const response=await this.fetcher(url,{headers:{Authorization:'Bearer '+g.token,Accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(Math.min(10000,remaining))});
      const data=gatewayPageSchema.parse(await readJson(response));
      if(data.items.some(r=>Date.parse(r.occurredAt)<Date.parse(window.from)||Date.parse(r.occurredAt)>=Date.parse(window.until)))throw fail('INTEGRATION_UNAVAILABLE');
      result.push(...data.items);cursor=data.nextCursor;if(!cursor)return result;
      if(seen.has(cursor))throw fail('INTEGRATION_UNAVAILABLE');seen.add(cursor);
    }
    throw fail('INTEGRATION_UNAVAILABLE');
  }
}
