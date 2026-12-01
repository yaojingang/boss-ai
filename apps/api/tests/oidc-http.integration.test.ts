import { generateKeyPairSync,createSign,createHash,randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { beforeAll,afterAll,describe,it,expect } from 'vitest';
import { startTestDatabase,type TestDatabase } from '../../../packages/database/tests/postgres.js';
import { AuthService } from '../../../packages/authn/src/auth-service.js';
import { MemberService } from '../../../packages/iam/src/members.js';
import { LiekanOidc,type OidcStateStore } from '../../../packages/integrations/src/liekan/oidc.js';
import { createApplication } from '../src/application.js';
const issuer='https://geo.example.com';const redirectUri='https://boss.example.com/api/auth/oidc/callback';
const keys=generateKeyPairSync('rsa',{modulusLength:2048});const jwk={...keys.publicKey.export({format:'jwk'}),kid:'key1',alg:'RS256',use:'sig'};
const states=new Map<string,string>();const stateStore:OidcStateStore={put:async(k,v)=>{states.set(k,v);},take:async k=>{const v=states.get(k)??null;states.delete(k);return v;}};
let db:TestDatabase;let app:INestApplication;let base:string;let auth:AuthService;let orgId:string;let memberId:string;let oidc:LiekanOidc;let nonce='';let challenge='';let claims:Record<string,unknown>={};let tokenCalls=0;let badSignature=false;
const jwt=()=>{const now=Math.floor(Date.now()/1000);const body=[{alg:'RS256',kid:'key1'},{iss:issuer,sub:'geo-staff',aud:'boss-client',exp:now+300,iat:now,nonce,email:'staff@example.com',email_verified:true,...claims}].map(v=>Buffer.from(JSON.stringify(v)).toString('base64url')).join('.');return body+'.'+(badSignature?'invalid':createSign('RSA-SHA256').update(body).sign(keys.privateKey).toString('base64url'));};
const begin=async()=>{const r=await fetch(base+'/api/auth/oidc/start',{redirect:'manual'});expect(r.status).toBe(302);const url=new URL(r.headers.get('Location')!);nonce=url.searchParams.get('nonce')!;challenge=url.searchParams.get('code_challenge')!;expect(url.searchParams.get('code_challenge_method')).toBe('S256');return{state:url.searchParams.get('state')!,cookie:r.headers.getSetCookie()[0]!.split(';')[0]!};};
const finish=async(start:Awaited<ReturnType<typeof begin>>,cookie=start.cookie)=>fetch(base+'/api/auth/oidc/callback?code=code1&state='+start.state,{headers:{Cookie:cookie},redirect:'manual'});
beforeAll(async()=>{
  db=await startTestDatabase();auth=new AuthService(db.auth);orgId=(await db.owner.query("INSERT INTO boss.orgs(name) VALUES('Acme') RETURNING id")).rows[0].id;
  memberId=(await db.owner.query("INSERT INTO boss.members(org_id,kind,name,email) VALUES($1,'human','Staff','staff@example.com') RETURNING id",[orgId])).rows[0].id;
  await auth.setPassword({orgId,memberId,email:'staff@example.com'},'test password 1');
  oidc=new LiekanOidc({orgId,portalUrl:issuer,outputs:[],oidc:{issuer,clientId:'boss-client',clientSecret:'synthetic-oidc-client-secret',redirectUri}},auth,stateStore,async(url,init)=>{
    const u=new URL(String(url));
    if(u.pathname==='/.well-known/openid-configuration')return Response.json({issuer,authorization_endpoint:issuer+'/authorize',token_endpoint:issuer+'/token',jwks_uri:issuer+'/jwks',response_types_supported:['code'],subject_types_supported:['public'],id_token_signing_alg_values_supported:['RS256'],code_challenge_methods_supported:['S256']});
    if(u.pathname==='/jwks')return Response.json({keys:[jwk]});
    if(u.pathname==='/token'){
      tokenCalls++;const params=new URLSearchParams(String(init?.body));expect(createHash('sha256').update(params.get('code_verifier')!).digest('base64url')).toBe(challenge);expect(params.get('redirect_uri')).toBe(redirectUri);
      return Response.json({access_token:'synthetic-access-token',token_type:'Bearer',id_token:jwt(),expires_in:300});
    }
    throw new Error('unexpected endpoint');
  });
  app=await createApplication({probes:{database:async()=> 'ok',redis:async()=> 'ok',worker:async()=> 'ok'},auth,members:new MemberService(db.runtime,auth),cookieSecure:false,oidc});await app.listen(0,'127.0.0.1');base=await app.getUrl();
});
afterAll(async()=>{await app?.close();await db?.close();});
describe('OIDC code + PKCE sign in',()=>{
  it('requires browser-bound state and consumes state once before contacting the token endpoint',async()=>{
    const start=await begin();const before=tokenCalls;
    expect((await finish(start,'boss_oidc=wrong')).headers.get('Location')).toBe('/?login_error=oidc');expect(tokenCalls).toBe(before);
    expect((await finish(start)).headers.get('Location')).toBe('/?login_error=oidc');
  });
  it('creates a local session for an existing member and exposes no upstream tokens',async()=>{
    const r=await finish(await begin());expect(r.headers.get('Location')).toBe('/overview');const cookies=r.headers.getSetCookie();expect(cookies.join(';')).toContain('HttpOnly');expect(cookies.join(';')).not.toMatch(/synthetic-access-token|code1|synthetic-oidc/);
    const cookie=cookies.map(c=>c.split(';')[0]).join('; ');const me=await fetch(base+'/api/me',{headers:{Cookie:cookie}});expect(me.status).toBe(200);expect((await me.json()).member.id).toBe(memberId);
    expect((await db.owner.query('SELECT count(*)::int n FROM boss_auth.oidc_identities')).rows[0].n).toBe(1);
  });
  it('checks ID token signature, issuer, audience, nonce, expiry and verified email',async()=>{
    for(const change of [{iss:'https://attacker.example.com'},{aud:'other-client'},{nonce:'wrong'},{exp:1},{email_verified:false}]){
      claims=change;expect((await finish(await begin())).headers.get('Location')).toBe('/?login_error=oidc');
    }
    claims={};badSignature=true;expect((await finish(await begin())).headers.get('Location')).toBe('/?login_error=oidc');badSignature=false;
  });
  it('keeps subject binding stable, rejects a second subject for the same account and denies disabled members',async()=>{
    claims={email:'changed@example.com'};expect((await finish(await begin())).headers.get('Location')).toBe('/overview');
    claims={sub:'different-subject'};expect((await finish(await begin())).headers.get('Location')).toBe('/?login_error=oidc');
    claims={sub:'unregistered',email:'unknown@example.com'};expect((await finish(await begin())).headers.get('Location')).toBe('/?login_error=oidc');
    claims={};await db.owner.query("UPDATE boss.members SET status='disabled' WHERE id=$1",[memberId]);expect((await finish(await begin())).headers.get('Location')).toBe('/?login_error=oidc');
    await db.owner.query("UPDATE boss.members SET status='active' WHERE id=$1",[memberId]);
    await auth.setAccountStatus(memberId,'disabled');expect((await finish(await begin())).headers.get('Location')).toBe('/?login_error=oidc');
    expect((await oidc.options()).enabled).toBe(true);
  });
  it('refuses invalid state and authorization errors with a safe callback',async()=>{
    const r=await fetch(base+'/api/auth/oidc/callback?state='+randomUUID()+'&error=access_denied',{redirect:'manual'});expect(r.headers.get('Location')).toBe('/?login_error=oidc');
    const r2=await fetch(base+'/api/auth/oidc/callback?state=a&state=b&code=c',{redirect:'manual'});expect(r2.headers.get('Location')).toBe('/?login_error=oidc');
  });
  it('rejects disabled integration and unreachable or cross-origin discovery endpoints',async()=>{
    const off=new LiekanOidc(null,auth,stateStore);expect(off.options().enabled).toBe(false);await expect(off.begin()).rejects.toMatchObject({code:'INTEGRATION_NOT_CONFIGURED'});
    const config={orgId,portalUrl:issuer,outputs:[],oidc:{issuer,clientId:'boss-client',clientSecret:'synthetic-secret',redirectUri}};
    const failed=new LiekanOidc(config,auth,stateStore,async()=>{throw new Error('upstream-private');});
    await expect(failed.begin()).rejects.toMatchObject({code:'INTEGRATION_UNAVAILABLE'});
    const malicious=new LiekanOidc(config,auth,stateStore,async()=>Response.json({issuer,authorization_endpoint:'https://attacker.example.com/authorize',token_endpoint:issuer+'/token',jwks_uri:issuer+'/jwks',response_types_supported:['code']}));
    await expect(malicious.begin()).rejects.toMatchObject({code:'INTEGRATION_UNAVAILABLE'});
    expect((await fetch(base+'/api/auth/oidc/start?return=https://attacker.example.com',{redirect:'manual'})).status).toBe(422);
  });
});
