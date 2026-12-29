import { useEffect,useRef,useState } from 'react';
import type { LiekanStatus,LiekanReconciliation } from '../../../packages/contracts/src/liekan.js';
import { api, ApiError } from './api.js';
const DISABLED_LIEKAN: LiekanStatus = { enabled: false, gateway: false, oidc: false, outputs: [] };
export function LiekanIntegration(){
  const [status,setStatus]=useState<LiekanStatus|null>(null),[error,setError]=useState(''),[open,setOpen]=useState(false),[busy,setBusy]=useState(false),[message,setMessage]=useState('');
  const [date,setDate]=useState(new Date().toISOString().slice(0,10)),[result,setResult]=useState<LiekanReconciliation|null>(null);const acting=useRef(false);
  const load=async()=>{try{const value=await api<LiekanStatus>('/api/integrations/liekan');setStatus(value);if(value.lastPull)setDate(value.lastPull.date);return value;}catch(failure){if(failure instanceof ApiError&&failure.status===404){setStatus(DISABLED_LIEKAN);return DISABLED_LIEKAN;}throw failure;}};
  useEffect(()=>{void load().catch(()=>setError('猎看集成状态加载失败'));},[]);
  const act=async(work:()=>Promise<unknown>)=>{if(acting.current)return;acting.current=true;setBusy(true);setError('');try{await work();}catch{setError('猎看接入请求失败，请检查服务端配置后重试');}finally{acting.current=false;setBusy(false);}};
  const reconcile=async(value=date,cursor?:string)=>{const next=await api<LiekanReconciliation>('/api/integrations/liekan/reconciliation?date='+value+(cursor?'&cursor='+encodeURIComponent(cursor):''));setResult(previous=>cursor&&previous?{...next,items:[...previous.items,...next.items]}:next);};
  return <>
    <article className="card"><div className="card-top"><span className="app-icon" style={{background:'#0f62fe'}}>猎</span><h4>猎看 GEO 中台</h4><span className={`bd ${status?.enabled?'green':'gray'}`}>{status?.enabled?'已配置':'未启用'}</span></div>
      <p>门户单点登录；采集任务、报告、发布记录作为产出证据回流。</p><div className="card-foot"><span>OIDC · Webhook</span>{status?.enabled&&status.portalUrl?<a className="link" href={status.portalUrl} target="_blank" rel="noopener noreferrer" aria-label="打开猎看 GEO">打开 ↗</a>:<button className="link" disabled title="服务端尚未配置猎看集成">打开</button>}</div>
      {status?.enabled&&<p>{status.oidc?'单点登录已配置':'单点登录未启用'} · {status.outputs.length} 个产出源</p>}
    </article>
    <article className="card"><div className="card-top"><span className="app-icon" style={{background:'#009d9a'}}>T</span><h4>猎看 Token 网关</h4><span className={`bd ${status?.gateway?'green':'gray'}`}>{status?.gateway?'已配置':'未启用'}</span></div>
      <p>按日拉取模型调用记录，与员工本机采集对账。</p><div className="card-foot"><span>拉取 · 每日 02:00</span><button className="link" disabled={!status?.gateway||busy} title={status?.gateway?'查看拉取记录与对账结果':'服务端尚未配置 Token 网关'} onClick={()=>{setOpen(true);void act(()=>reconcile());}}>拉取与对账</button></div>
    </article>
    {error&&<div className="info form-error" role="alert" style={{gridColumn:'1 / -1'}}>{error}<button className="btn sm" disabled={busy} onClick={()=>void act(load)}>重试</button></div>}
    {open&&<section className="panel" style={{gridColumn:'1 / -1'}} aria-label="猎看 Token 对账">
      <div className="panel-head"><h3>猎看 Token 对账</h3><div className="row-actions"><button className="btn solid" disabled={busy} onClick={()=>void act(async()=>{
        const value=await api<{status:string;calls?:number;date?:string}>('/api/integrations/liekan/pull',{method:'POST',body:{}});
        setMessage(value.status==='complete'?`拉取完成 · ${value.calls??status?.lastPull?.calls??0} 条调用`:value.status==='not_due'?'组织时区 02:00 后可拉取前一日记录':'拉取正在进行');
        const latest=await load();const pulledDate=value.date??latest.lastPull?.date??date;setDate(pulledDate);await reconcile(pulledDate);
      })}>立即拉取</button><button className="btn sm" disabled={busy} onClick={()=>setOpen(false)}>关闭对账</button></div></div>
      <div className="panel-body"><div className="form-actions"><label className="field">业务日<input className="input" type="date" value={date} disabled={busy} onChange={e=>{setDate(e.target.value);setResult(null);}}/></label><button className="btn" disabled={busy||!date} onClick={()=>void act(()=>reconcile())}>查询对账</button></div>
        <p className="muted">网关账本与本机采集按成员、模型、业务日对照。网关金额独立展示；本机用量汇总保持单一计费。</p>
        {status?.lastPull&&<p>最近拉取：{status.lastPull.date} · {{complete:'已完成',running:'进行中',failed:'失败'}[status.lastPull.status]}</p>}
        {message&&<div className="info" role="status">{message}</div>}{!!result?.unmatchedCalls&&<div className="info">{result.unmatchedCalls} 条调用未匹配在职成员</div>}
      </div>
      <div className="table-wrap"><table><thead><tr><th>成员</th><th>模型</th><th>网关 Token</th><th>本机 Token</th><th>差额</th><th>网关金额（分）</th></tr></thead><tbody>{result?.items.map(row=><tr key={row.memberId+':'+row.model}><td>{row.memberName}</td><td>{row.model}</td><td className="num">{row.gatewayTokens}</td><td className="num">{row.localTokens}</td><td className="num">{row.difference}</td><td className="num">{row.costCents}</td></tr>)}{result&&!result.items.length&&<tr><td colSpan={6} className="muted">该业务日暂无可见调用记录</td></tr>}</tbody></table></div>
      {result?.nextCursor&&<div className="panel-body"><button className="btn" disabled={busy} onClick={()=>void act(()=>reconcile(date,result.nextCursor!))}>加载更多对账记录</button></div>}
    </section>}
  </>;
}
