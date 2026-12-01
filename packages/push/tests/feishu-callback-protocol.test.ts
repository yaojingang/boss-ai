import { createCipheriv, createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadFeishuCallbackConfig, verifyFeishuCallback } from '../src/feishu-callback-protocol.js';

const env = { BOSS_FEISHU_APP_ID:'cli_acme', BOSS_FEISHU_APP_SECRET:'test-app-secret', BOSS_FEISHU_CALLBACK_ORG_ID:'00000000-0000-4000-8000-000000000001', BOSS_FEISHU_CALLBACK_TENANT_KEY:'tenant_acme', BOSS_FEISHU_VERIFICATION_TOKEN:'test-verification-token', BOSS_FEISHU_ENCRYPT_KEY:'test-encrypt-key' };
const now = new Date('2026-11-13T03:00:00Z');
const config = () => loadFeishuCallbackConfig(env)!;
const event = () => ({ schema:'2.0',header:{event_id:'event_1',event_type:'card.action.trigger',app_id:env.BOSS_FEISHU_APP_ID,tenant_key:env.BOSS_FEISHU_CALLBACK_TENANT_KEY,token:env.BOSS_FEISHU_VERIFICATION_TOKEN},event:{operator:{open_id:'ou_staff',tenant_key:env.BOSS_FEISHU_CALLBACK_TENANT_KEY},context:{open_message_id:'om_private'},action:{tag:'button',value:{kind:'digest',action:'confirm',outboxId:'00000000-0000-4000-8000-000000000002',revision:'a'.repeat(64)}}} });
function signed(value:unknown, time=String(now.getTime()/1000)) { const raw=Buffer.from(JSON.stringify(value));const nonce='nonce_1';return {raw,headers:{'x-lark-request-timestamp':time,'x-lark-request-nonce':nonce,'x-lark-signature':createHash('sha256').update(time+nonce+env.BOSS_FEISHU_ENCRYPT_KEY).update(raw).digest('hex')}}; }
function encrypted(value:unknown) { const iv=Buffer.alloc(16,7);const cipher=createCipheriv('aes-256-cbc',createHash('sha256').update(env.BOSS_FEISHU_ENCRYPT_KEY).digest(),iv);return {encrypt:Buffer.concat([iv,cipher.update(JSON.stringify(value)),cipher.final()]).toString('base64')}; }

describe('Feishu card callback protocol',()=>{
  it('disables an absent configuration and rejects partial or invalid bindings without exposing values',()=>{
    expect(loadFeishuCallbackConfig({})).toBeNull();
    for(const key of Object.keys(env)) { const incomplete={...env};delete incomplete[key as keyof typeof env];expect(()=>loadFeishuCallbackConfig(incomplete)).toThrow(); }
    for(const key of ['BOSS_FEISHU_CALLBACK_ORG_ID','BOSS_FEISHU_CALLBACK_TENANT_KEY','BOSS_FEISHU_APP_ID'])expect(()=>loadFeishuCallbackConfig({...env,[key]:'invalid value secret'})).toThrow(/BOSS_FEISHU/);
  });
  it('verifies the exact raw bytes, decrypts AES-CBC and returns only bound action fields',()=>{
    const {raw,headers}=signed(encrypted(event()));
    expect(verifyFeishuCallback(config(),headers,raw,now)).toMatchObject({type:'action',eventId:'event_1',openId:'ou_staff',messageId:'om_private',value:{action:'confirm'}});
    expect(()=>verifyFeishuCallback(config(),headers,Buffer.from(raw.toString()+' '),now)).toThrowError('UNAUTHENTICATED');
    const plain=signed(event());expect(verifyFeishuCallback(config(),plain.headers,plain.raw,now)).toMatchObject({type:'action'});
  });
  it('accepts token-verified URL challenges with and without encryption, including unsigned setup requests',()=>{
    const challenge={type:'url_verification',token:env.BOSS_FEISHU_VERIFICATION_TOKEN,challenge:'challenge_1'};
    for(const value of [challenge,encrypted(challenge)])expect(verifyFeishuCallback(config(),{},Buffer.from(JSON.stringify(value)),now)).toEqual({type:'challenge',challenge:'challenge_1'});
    expect(()=>verifyFeishuCallback(config(),{},Buffer.from(JSON.stringify({...challenge,token:'wrong'})),now)).toThrowError('UNAUTHENTICATED');
  });
  it.each([
    '2026-11-13 11:00:00.000000001 +0800 CST m=+163751.523408801',
    '2026-11-13 03:00:00 +0000 UTC',
    '2026-11-12 22:00:00.1 -0500 EST m=+1.1',
  ])('accepts Feishu Go timestamp %s while signing its exact original text',time=>{
    const sample=signed(encrypted(event()),time);
    expect(verifyFeishuCallback(config(),sample.headers,sample.raw,now)).toMatchObject({type:'action',eventId:'event_1'});
    expect(()=>verifyFeishuCallback(config(),{...sample.headers,'x-lark-request-timestamp':String(now.getTime()/1000)},sample.raw,now)).toThrowError('UNAUTHENTICATED');
  });
  it.each([
    '2026-11-13 10:54:59 +0800 CST m=+1.1',
    '2026-11-13 11:05:01 +0800 CST m=+1.1',
    '2026-02-30 11:00:00 +0800 CST',
    '2026-11-13 24:00:00 +0800 CST',
    '2026-11-13 11:00:00 +2400 CST',
    '2026-11-13 11:00:00 +0860 CST',
    '2026-11-13 25:00:00 +0800 CST',
    '2026-11-13 11:00:00 +0800 CST m=Infinity',
    '2026-11-13 11:00:00 +0800 CST trailing',
    '2026-11-13T03:00:00Z',
    'x'.repeat(129),
  ])('rejects stale, future or malformed signed Go timestamp %s',time=>{
    const sample=signed(encrypted(event()),time);
    expect(()=>verifyFeishuCallback(config(),sample.headers,sample.raw,now)).toThrowError('UNAUTHENTICATED');
  });
  it('rejects unsigned, stale, ambiguous, malformed and foreign actions',()=>{
    const valid=signed(event());
    for(const headers of [{},{...valid.headers,'x-lark-request-timestamp':['123']},{...valid.headers,'x-lark-request-nonce':''},{...valid.headers,'x-lark-signature':'z'.repeat(64)}])expect(()=>verifyFeishuCallback(config(),headers,valid.raw,now)).toThrow();
    for(const delta of [-301,301]){const x=signed(event(),String(now.getTime()/1000+delta));expect(()=>verifyFeishuCallback(config(),x.headers,x.raw,now)).toThrowError('UNAUTHENTICATED');}
    for(const alter of [
      (x:ReturnType<typeof event>)=>{x.header.app_id='cli_other';},(x:ReturnType<typeof event>)=>{x.header.tenant_key='other';},(x:ReturnType<typeof event>)=>{x.event.operator.tenant_key='other';},(x:ReturnType<typeof event>)=>{x.header.token='wrong';},(x:ReturnType<typeof event>)=>{x.event.action.value.action='delete';},
    ]) {const x=event();alter(x);const s=signed(x);expect(()=>verifyFeishuCallback(config(),s.headers,s.raw,now)).toThrow();}
    for(const value of [{encrypt:'bad'},{encrypt:encrypted(event()).encrypt,schema:'2.0'},null,{schema:'1.0'}]){const s=signed(value);expect(()=>verifyFeishuCallback(config(),s.headers,s.raw,now)).toThrow();}
    expect(()=>verifyFeishuCallback(config(),valid.headers,undefined,now)).toThrow();
  });
});
