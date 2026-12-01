import { readFileSync, statSync } from 'node:fs';
import type { TaskReportInput } from '../../../packages/contracts/src/skills.js';

export interface ReportConfig { readonly url: string; readonly token: string }
export function loadReportConfig(env: Readonly<Record<string,string|undefined>>): ReportConfig {
  const url = new URL(env.BOSS_REPORT_API_URL ?? 'http://127.0.0.1:5198');
  if ((!['https:'].includes(url.protocol) && !(url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname))) || url.username || url.password || url.search || url.hash || url.pathname!=='/' || (env.BOSS_REPORT_TOKEN && env.BOSS_REPORT_TOKEN_FILE)) throw new Error('BOSS_REPORT_CONFIG_INVALID');
  let token=env.BOSS_REPORT_TOKEN;
  if(env.BOSS_REPORT_TOKEN_FILE){
    const path=env.BOSS_REPORT_TOKEN_FILE;
    if((statSync(path).mode&0o077)!==0) throw new Error('BOSS_REPORT_TOKEN_FILE_PRIVATE');
    token=readFileSync(path,'utf8').trim();
  }
  if(!token) throw new Error('BOSS_REPORT_TOKEN_REQUIRED');
  if(!/^boss_[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('BOSS_REPORT_CONFIG_INVALID');
  return {url:url.origin,token};
}

/** 客户端只向固定地址发送凭据，重定向与原始服务端错误正文均拒绝透传。 */
export class ReportClient {
  constructor(private readonly config:ReportConfig,private readonly transport:typeof fetch=fetch){}
  async report(input:TaskReportInput,key:string):Promise<Record<string,unknown>>{return this.request('/v1/tasks/report',{method:'POST',headers:{'Idempotency-Key':key},body:JSON.stringify(input)});}
  async digest(date?:string):Promise<Record<string,unknown>>{return this.request('/v1/me/digest'+(date?'?date='+encodeURIComponent(date):''),{method:'GET'});}
  private async request(path:string,init:RequestInit):Promise<Record<string,unknown>>{
    let response:Response;
    try{response=await this.transport(this.config.url+path,{...init,headers:{'Content-Type':'application/json',Authorization:'Bearer '+this.config.token,...init.headers},redirect:'error',signal:AbortSignal.timeout(15_000)});}
    catch{throw new Error('BOSS_REPORT_CONNECTION_FAILED');}
    if(!response.ok) throw new Error('BOSS_REPORT_HTTP_'+response.status);
    try{const result:unknown=await response.json();if(!result||typeof result!=='object'||Array.isArray(result)) throw new Error();return result as Record<string,unknown>;}
    catch{throw new Error('BOSS_REPORT_INVALID_RESPONSE');}
  }
}
