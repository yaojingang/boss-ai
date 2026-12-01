import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { dayRange } from '../../../ingest/src/scope.js';
const https = z.url().max(1000).refine(value => { if(!URL.canParse(value))return false;const url=new URL(value);return url.protocol==='https:'&&!url.username&&!url.password&&!url.hash&&!url.search; });
const configSchema=z.object({
  orgId:z.uuid(),portalUrl:https,
  gateway:z.object({sourceId:z.uuid(),url:https,token:z.string().min(32).max(4096)}).strict().optional(),
  outputs:z.array(z.object({sourceId:z.uuid(),project:z.string().trim().min(1).max(200),secret:z.string().min(32).max(4096)}).strict()).max(50).default([]),
  oidc:z.object({issuer:https,clientId:z.string().min(1).max(200),clientSecret:z.string().min(1).max(4096),redirectUri:https.refine(url=>URL.canParse(url)&&new URL(url).pathname==='/api/auth/oidc/callback')}).strict().optional(),
}).strict().refine(c=>new Set(c.outputs.map(s=>s.sourceId).concat(c.gateway?[c.gateway.sourceId]:[])).size===c.outputs.length+(c.gateway?1:0));
export type LiekanConfig=z.infer<typeof configSchema>;
export function loadLiekanConfig(env:Readonly<Record<string,string|undefined>>):LiekanConfig|null{
  if(!env.LIEKAN_INTEGRATION||env.LIEKAN_INTEGRATION==='off')return null;
  if(env.LIEKAN_INTEGRATION!=='on')throw new Error('Invalid configuration: LIEKAN_INTEGRATION');
  try{return configSchema.parse(JSON.parse(env.LIEKAN_CONFIG??''));}catch{throw new Error('Invalid configuration: LIEKAN_CONFIG');}
}
const exactInteger=z.string().regex(/^(0|[1-9][0-9]{0,18})$/).refine(v=>/^(0|[1-9][0-9]{0,18})$/.test(v)&&BigInt(v)<=9223372036854775807n);
export const gatewayCallSchema=z.object({externalId:z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/),memberEmail:z.email().max(320).transform(v=>v.toLowerCase()),model:z.string().min(1).max(100),occurredAt:z.iso.datetime({offset:true}),input:exactInteger,output:exactInteger,cacheRead:exactInteger,cacheWrite:exactInteger,costCents:exactInteger}).strict();
export type GatewayCall=z.infer<typeof gatewayCallSchema>;
export const gatewayPageSchema=z.object({items:z.array(gatewayCallSchema).max(500),nextCursor:z.string().min(1).max(1000).nullable()}).strict();
export const outputSchema=z.object({kind:z.enum(['collection','report','publish']),externalId:z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/),memberEmail:z.email().max(320).transform(v=>v.toLowerCase()),title:z.string().min(1).max(10000),url:z.url().max(10000).refine(value=>{if(!URL.canParse(value))return false;const u=new URL(value);return u.protocol==='https:'&&!u.username&&!u.password;}),occurredAt:z.iso.datetime({offset:true})}).strict();
export function verifyOutputSignature(secret:string,body:Buffer,headers:Readonly<Record<string,string|readonly string[]|undefined>>,now:Date):boolean{
  const timestamp=headers['x-liekan-timestamp'],delivery=headers['x-liekan-delivery'],signature=headers['x-liekan-signature'];
  if(typeof timestamp!=='string'||!/^\d{13}$/.test(timestamp)||Math.abs(now.getTime()-Number(timestamp))>300000||typeof delivery!=='string'||!/^[A-Za-z0-9_.:-]{1,200}$/.test(delivery)||typeof signature!=='string'||!/^sha256=[0-9a-f]{64}$/.test(signature))return false;
  const expected='sha256='+createHmac('sha256',secret).update(timestamp+'\n'+delivery+'\n').update(body).digest('hex');
  return timingSafeEqual(Buffer.from(expected),Buffer.from(signature));
}
function midnight(date:string,timezone:string):string{
  const wall=Date.parse(date+'T00:00:00Z');let instant=wall;
  for(let i=0;i<4;i++){
    const p=Object.fromEntries(new Intl.DateTimeFormat('sv-SE',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(new Date(instant)).map(v=>[v.type,v.value]));
    const delta=Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`)-wall;
    if(!delta)break;instant-=delta;
  }
  return new Date(instant).toISOString();
}
export function pullWindow(now:Date,timezone:string):{date:string;from:string;until:string}|null{
  const hour=Number(new Intl.DateTimeFormat('en-US',{timeZone:timezone,hour:'2-digit',hourCycle:'h23'}).format(now));
  if(hour<2)return null;
  const days=dayRange(now,timezone,2);return{date:days.from,from:midnight(days.from,timezone),until:midnight(days.to,timezone)};
}
