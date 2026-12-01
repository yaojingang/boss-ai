import { createHmac, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadLiekanConfig, verifyOutputSignature, outputSchema, gatewayPageSchema, pullWindow } from '../src/liekan/protocol.js';
const secret='synthetic-liekan-secret-32-characters';
describe('Liekan integration protocol',()=>{
  it('defaults off and rejects partial or unsafe configuration without exposing credentials',()=>{
    expect(loadLiekanConfig({})).toBeNull();expect(loadLiekanConfig({LIEKAN_INTEGRATION:'off',LIEKAN_CONFIG:'bad'})).toBeNull();
    expect(()=>loadLiekanConfig({LIEKAN_INTEGRATION:'yes'})).toThrow('Invalid configuration: LIEKAN_INTEGRATION');
    expect(()=>loadLiekanConfig({LIEKAN_INTEGRATION:'on',LIEKAN_CONFIG:secret})).toThrow('Invalid configuration: LIEKAN_CONFIG');
    const config={orgId:randomUUID(),portalUrl:'https://geo.example.com',outputs:[{sourceId:randomUUID(),project:'Project',secret}]};
    expect(loadLiekanConfig({LIEKAN_INTEGRATION:'on',LIEKAN_CONFIG:JSON.stringify(config)})).toMatchObject(config);
    for(const url of ['http://geo.example.com','https://user:pass@geo.example.com','https://geo.example.com/#secret'])
      expect(()=>loadLiekanConfig({LIEKAN_INTEGRATION:'on',LIEKAN_CONFIG:JSON.stringify({...config,portalUrl:url})})).toThrow('Invalid configuration: LIEKAN_CONFIG');
  });
  it('authenticates the timestamp, delivery ID and exact raw bytes with bounded replay age',()=>{
    const now=new Date(); const ts=String(now.getTime());const body=Buffer.from('{"kind":"report"}');
    const headers={'x-liekan-timestamp':ts,'x-liekan-delivery':'event-1','x-liekan-signature':'sha256='+createHmac('sha256',secret).update(ts+'\nevent-1\n').update(body).digest('hex')};
    expect(verifyOutputSignature(secret,body,headers,now)).toBe(true);
    for(const changed of [Buffer.from('{ "kind":"report"}'),Buffer.from('bad')])expect(verifyOutputSignature(secret,changed,headers,now)).toBe(false);
    expect(verifyOutputSignature(secret,body,{...headers,'x-liekan-delivery':'other'},now)).toBe(false);
    expect(verifyOutputSignature(secret,body,headers,new Date(now.getTime()+300001))).toBe(false);
    expect(verifyOutputSignature(secret,body,{},now)).toBe(false);
  });
  it('uses exact decimal integers for tokens and cents and refuses injected tenant binding',()=>{
    const item={externalId:'req1',memberEmail:'staff@example.com',model:'model',occurredAt:'2026-11-13T00:00:00Z',input:'9007199254740993',output:'5',cacheRead:'0',cacheWrite:'0',costCents:'17'};
    expect(gatewayPageSchema.parse({items:[item],nextCursor:null}).items[0]!.input).toBe(item.input);
    for(const invalid of ['-1','1.5','9223372036854775808'])expect(gatewayPageSchema.safeParse({items:[{...item,input:invalid}],nextCursor:null}).success).toBe(false);
    expect(outputSchema.safeParse({kind:'report',externalId:'r1',title:'Report',memberEmail:'staff@example.com',occurredAt:item.occurredAt,url:'https://geo.example.com/report/1',orgId:randomUUID()}).success).toBe(false);
    expect(outputSchema.safeParse({kind:'report',externalId:'r1',title:'Report',memberEmail:'staff@example.com',occurredAt:item.occurredAt,url:'bad-url'}).success).toBe(false);
  });
  it('selects the previous business day after 02:00 in the organization timezone',()=>{
    expect(pullWindow(new Date('2026-11-13T17:59:00Z'),'Asia/Shanghai')).toBeNull();
    expect(pullWindow(new Date('2026-11-13T18:00:00Z'),'Asia/Shanghai')).toEqual({date:'2026-11-13',from:'2026-11-12T16:00:00.000Z',until:'2026-11-13T16:00:00.000Z'});
  });
});
