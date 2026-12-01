import * as client from 'openid-client';
import { z } from 'zod';
import type { AuthService,LoginResult } from '../../../authn/src/auth-service.js';
import { digestToken,newToken,sameDigest } from '../../../authn/src/tokens.js';
import { fail } from '../../../iam/src/errors.js';
import type { LiekanConfig } from './protocol.js';
import { readJson } from './transport.js';
export interface OidcStateStore {put(key:string,value:string,ttlSeconds:number):Promise<void>;take(key:string):Promise<string|null>}
const stateSchema=z.object({verifier:z.string(),nonce:z.string(),browserDigest:z.string(),expiresAt:z.number()}).strict();
/** 只保存短期 PKCE 状态；客户端令牌仅用于完成本次登录，完成后不持久化。 */
export class LiekanOidc {
  private discovered:Promise<client.Configuration>|undefined;
  constructor(private readonly config:LiekanConfig|null,private readonly auth:Pick<AuthService,'federatedLogin'>,private readonly store:OidcStateStore,private readonly fetcher:typeof fetch=fetch){}
  options(){return{enabled:!!this.config?.oidc};}
  private async configuration():Promise<client.Configuration>{
    const oidc=this.config?.oidc;if(!oidc)throw fail('INTEGRATION_NOT_CONFIGURED');
    if(!this.discovered){
      this.discovered=client.discovery(new URL(oidc.issuer),oidc.clientId,{client_secret:oidc.clientSecret,id_token_signed_response_alg:'RS256'},client.ClientSecretBasic(oidc.clientSecret),{
        timeout:10,
        [client.customFetch]:async(url,init)=>{
          const target=new URL(String(url));
          if(target.protocol!=='https:'||target.origin!==new URL(oidc.issuer).origin)throw fail('UNAUTHENTICATED');
          const response=await this.fetcher(url,{...init,body:init.body instanceof Uint8Array?new Uint8Array(init.body).buffer:init.body??null,redirect:'error'});
          return Response.json(await readJson(response),{status:response.status});
        },
        execute:[client.enableNonRepudiationChecks],
      }).then(config=>{
        const metadata=config.serverMetadata();
        for(const endpoint of [metadata.authorization_endpoint,metadata.token_endpoint,metadata.jwks_uri]){
          if(!endpoint||new URL(endpoint).protocol!=='https:'||new URL(endpoint).origin!==new URL(oidc.issuer).origin)throw fail('UNAUTHENTICATED');
        }
        return config;
      }).catch(()=>{this.discovered=undefined;throw fail('INTEGRATION_UNAVAILABLE');});
    }
    return this.discovered;
  }
  async begin(){
    const config=await this.configuration();const state=client.randomState(),nonce=client.randomNonce(),verifier=client.randomPKCECodeVerifier(),browserToken=newToken();
    await this.store.put('boss:oidc:'+digestToken(state).toString('hex'),JSON.stringify({verifier,nonce,browserDigest:digestToken(browserToken).toString('hex'),expiresAt:Date.now()+600000}),600);
    const url=client.buildAuthorizationUrl(config,{redirect_uri:this.config!.oidc!.redirectUri,scope:'openid email',response_type:'code',state,nonce,code_challenge:await client.calculatePKCECodeChallenge(verifier),code_challenge_method:'S256'});
    return{url:url.href,browserToken};
  }
  async complete(query:Record<string,unknown>,browserToken:string|undefined):Promise<LoginResult>{
    const parsed=z.object({state:z.string().regex(/^[A-Za-z0-9_-]{43}$/),code:z.string().min(1).max(2000),iss:z.string().optional(),session_state:z.string().optional()}).strict().safeParse(query);
    if(!parsed.success)throw fail('UNAUTHENTICATED');
    const value=await this.store.take('boss:oidc:'+digestToken(parsed.data.state).toString('hex'));
    if(!value)throw fail('UNAUTHENTICATED');
    const state=stateSchema.parse(JSON.parse(value));
    if(!browserToken||!/^[A-Za-z0-9_-]{43}$/.test(browserToken)||state.expiresAt<=Date.now()||!sameDigest(digestToken(browserToken),Buffer.from(state.browserDigest,'hex')))throw fail('UNAUTHENTICATED');
    try{
      const config=await this.configuration();const url=new URL(this.config!.oidc!.redirectUri);for(const[k,v]of Object.entries(parsed.data))if(v!==undefined)url.searchParams.set(k,v);
      const tokens=await client.authorizationCodeGrant(config,url,{pkceCodeVerifier:state.verifier,expectedState:parsed.data.state,expectedNonce:state.nonce,idTokenExpected:true});
      const claims=tokens.claims();
      if(!claims||claims.email_verified!==true||!z.email().max(320).safeParse(claims.email).success||typeof claims.sub!=='string'||claims.sub.length>255)throw fail('UNAUTHENTICATED');
      return await this.auth.federatedLogin({orgId:this.config!.orgId,issuer:this.config!.oidc!.issuer,subject:claims.sub,email:String(claims.email)});
    }catch{throw fail('UNAUTHENTICATED');}
  }
}
