import { createHash } from 'node:crypto';
import { withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { fail } from '../../iam/src/errors.js';
import type { EvidenceService } from '../../work/src/evidence.js';
import { parseGitPayload, verifyGitSignature, type GitWebhookRegistry } from './git-protocol.js';
import { readGitSource } from './sources.js';
export class GitWebhookService {
  constructor(private readonly pool:ConnectionPool,private readonly registry:GitWebhookRegistry,private readonly evidence:Pick<EvidenceService,'record'>,private readonly now:()=>Date=()=>new Date()){}
  async receive(sourceId:string,headers:Readonly<Record<string,string|readonly string[]|undefined>>,rawBody:Buffer|undefined,body:unknown){
    const binding=this.registry.get(sourceId);if(!binding) throw fail('NOT_FOUND');
    return withOrgTransaction(this.pool,binding,async tx=>{
      const source=await readGitSource(tx.client,sourceId);
      if(source.status!=='active'||!rawBody||!verifyGitSignature(source.provider,binding.secret,rawBody,headers,this.now())) throw fail('UNAUTHENTICATED');
      const event=headers[source.provider==='github'?'x-github-event':'x-gitee-event'];
      if(typeof event!=='string'||event.length>80) throw fail('VALIDATION');
      const supported = source.provider === 'github' ? ['push','pull_request'] : ['Push Hook','push_hooks','Merge Request Hook','merge_request_hooks'];
      if (!supported.includes(event) || (source.provider === 'gitee' && headers['x-gitee-ping'] === 'true')) {
        parseGitPayload(source,'ping',body);
        await tx.client.query('UPDATE boss.sources SET last_seen_at=GREATEST(last_seen_at,$2) WHERE id=$1',[sourceId,this.now()]);
        return {status:'ignored' as const,artifacts:0};
      }
      const hash=createHash('sha256').update(rawBody).digest('hex');
      const delivery=source.provider==='github'?headers['x-github-delivery']:hash;
      if(typeof delivery!=='string'||!/^[A-Za-z0-9_.:-]{1,200}$/.test(delivery)) throw fail('VALIDATION');
      const records=parseGitPayload(source,event,body);
      const result=await tx.client.query('INSERT INTO boss.git_deliveries (org_id,source_id,external_id,request_hash) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id',[binding.orgId,sourceId,delivery,hash]);
      if(!result.rowCount){
        const row=(await tx.client.query<{request_hash:string}>('SELECT request_hash FROM boss.git_deliveries WHERE source_id=$1 AND external_id=$2',[sourceId,delivery])).rows[0]!;
        if(row.request_hash!==hash) throw fail('IDEMPOTENCY_CONFLICT');
        return {status:'duplicate' as const,artifacts:0};
      }
      const artifacts=await this.evidence.record(tx,sourceId,source.project,records);
      await tx.client.query('UPDATE boss.sources SET last_seen_at=GREATEST(last_seen_at,$2) WHERE id=$1',[sourceId,this.now()]);
      return {status:'accepted' as const,artifacts};
    });
  }
}
