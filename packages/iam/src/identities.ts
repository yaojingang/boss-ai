import type { PoolClient } from 'pg';
import { fail } from './errors.js';
/** 只解析本组织的在职成员；主邮箱与已登记外部身份发生歧义时保留待认领。 */
export async function resolveGitAuthors(client: PoolClient, authors: readonly {authorEmail:string|null;authorAccount:string|null}[]): Promise<(string|null)[]> {
  const emails=[...new Set(authors.flatMap(a=>a.authorEmail?[a.authorEmail]:[]))];
  const accounts=[...new Set(authors.flatMap(a=>a.authorAccount?[a.authorAccount]:[]))];
  const rows=(await client.query<{member_id:string;kind:string;value:string}>(
    `SELECT id AS member_id, 'git_email' AS kind, lower(email) AS value FROM boss.members WHERE status='active' AND lower(email)=ANY($1::text[])
     UNION ALL SELECT i.member_id,i.kind,i.value FROM boss.member_identities i JOIN boss.members m ON m.org_id=i.org_id AND m.id=i.member_id
       WHERE m.status='active' AND ((i.kind='git_email' AND i.value=ANY($1::text[])) OR (i.kind='tool_account' AND i.value=ANY($2::text[])))`,[emails,accounts])).rows;
  return authors.map(author=>{
    const matches=new Set(rows.filter(row=>(row.kind==='git_email' && row.value===author.authorEmail)||(row.kind==='tool_account' && row.value===author.authorAccount)).map(row=>row.member_id));
    return matches.size===1?[...matches][0]!:null;
  });
}
export async function claimGitIdentity(client: PoolClient, orgId:string, memberId:string, identity:{authorEmail:string|null;authorAccount:string|null}): Promise<void> {
  if (!(await client.query("SELECT id FROM boss.members WHERE id=$1 AND status='active'",[memberId])).rowCount) throw fail('NOT_FOUND');
  const entries: {kind:string;value:string}[]=[];
  if(identity.authorEmail) entries.push({kind:'git_email',value:identity.authorEmail});
  if(identity.authorAccount) entries.push({kind:'tool_account',value:identity.authorAccount});
  for(const entry of entries){
    if(entry.kind==='git_email' && (await client.query('SELECT id FROM boss.members WHERE lower(email)=$1 AND id<>$2',[entry.value,memberId])).rowCount) throw fail('IDENTITY_CONFLICT');
    await client.query('INSERT INTO boss.member_identities (org_id,member_id,kind,value) VALUES ($1,$2,$3,$4) ON CONFLICT (org_id,kind,value) DO NOTHING',[orgId,memberId,entry.kind,entry.value]);
    const row=(await client.query<{member_id:string}>('SELECT member_id FROM boss.member_identities WHERE kind=$1 AND value=$2',[entry.kind,entry.value])).rows[0]!;
    if(row.member_id!==memberId) throw fail('IDENTITY_CONFLICT');
  }
}
