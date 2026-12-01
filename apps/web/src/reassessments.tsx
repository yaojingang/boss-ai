import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { reassessmentSchema, type ReassessmentRun, type ReassessmentsView } from '../../../packages/contracts/src/reassessment.js';
import { api, ApiError } from './api.js';
import { shortDate } from './format.js';
const STATUS:Record<ReassessmentRun['status'],string>={queued:'等待处理',running:'正在重评',completed:'重评完成',limited:'达到今日模型调用上限',failed:'重评未完成'};
const REASON:Record<string,string>={PERMISSION_REVOKED:'发起人权限已变更',MODEL_NOT_CONFIGURED:'评估模型未启用',MODEL_FAILED:'部分任务未更新',RETRY_EXHAUSTED:'处理异常，请稍后重新提交'};

export function ReassessmentsPanel({version}:{version:string}) {
  const [view,setView]=useState<ReassessmentsView|null>(null); const [from,setFrom]=useState(''); const [to,setTo]=useState('');
  const [busy,setBusy]=useState(false); const [error,setError]=useState<string|null>(null);
  const mounted=useRef(false); const request=useRef(0); const submitting=useRef(false);
  const load=useCallback(async()=>{
    const id=++request.current;
    try {
      const result=await api<ReassessmentsView>('/api/value-models/reassessments');
      if(!mounted.current||id!==request.current)return;
      setView(result);setFrom(current=>current||result.today);setTo(current=>current||result.today);setError(null);
    } catch { if(mounted.current&&id===request.current)setError('重评状态加载失败，请稍后重试'); }
  },[]);
  useEffect(()=>{mounted.current=true;void load();return()=>{mounted.current=false;request.current+=1;};},[load]);
  const active=view?.runs.some(run=>run.status==='queued'||run.status==='running')??false;
  useEffect(()=>{if(!active)return;const timer=setInterval(()=>void load(),2000);return()=>clearInterval(timer);},[active,load]);
  const parsed=reassessmentSchema.safeParse({from,to,baseVersion:version});
  async function submit(event:FormEvent) {
    event.preventDefault();if(submitting.current||!parsed.success||!view?.modelAvailable||active)return;
    submitting.current=true;setBusy(true);setError(null);
    try {
      const run=await api<ReassessmentRun>('/api/value-models/reassessments',{method:'POST',body:parsed.data});
      if(mounted.current)setView(current=>current&&({...current,runs:[run,...current.runs.filter(item=>item.id!==run.id)].slice(0,10)}));
    } catch(problem) {
      if(mounted.current)setError(problem instanceof ApiError&&problem.code==='VALUE_MODEL_CHANGED'?'模型已变更，请刷新页面确认后重新提交'
        :problem instanceof ApiError&&problem.code==='REASSESSMENT_BUSY'?'已有重评正在执行，请刷新状态'
          :problem instanceof ApiError&&problem.code==='MODEL_NOT_CONFIGURED'?'评估模型未启用'
            :problem instanceof ApiError&&problem.code==='VALIDATION'?'日期范围无效或任务过多，请缩小范围'
              :'提交结果待确认，请刷新状态');
    } finally {submitting.current=false;if(mounted.current)setBusy(false);}
  }
  return <section className="panel" aria-label="日期范围重评">
    <div className="panel-head"><h3>日期范围重评</h3><button className="link" type="button" disabled={busy} onClick={()=>void load()}>刷新状态</button></div>
    <div className="panel-body">
      {error&&<div className="field-error" role="alert">{error}</div>}
      {view?<>
        <form className="reassessment-form" onSubmit={submit}>
          <label className="field">开始日期<input className="input" type="date" aria-label="重评开始日期" value={from} max={view.today} disabled={busy} onChange={event=>setFrom(event.target.value)}/></label>
          <label className="field">结束日期<input className="input" type="date" aria-label="重评结束日期" value={to} max={view.today} disabled={busy} onChange={event=>setTo(event.target.value)}/></label>
          <button className="btn primary" type="submit" disabled={busy||active||!parsed.success||!view.modelAvailable||to>view.today}>{busy?'提交中':'提交重评'}</button>
        </form>
        <p className="muted">使用 {version}，最多选择 31 天。已确认日报、私人任务与人工复核结果保留。</p>
        {!view.modelAvailable&&<div className="info">评估模型未启用</div>}
        <ul className="reassessment-results">{view.runs.map(run=><li key={run.id}>
          <div><b>{STATUS[run.status]}</b><span className="muted">{shortDate(run.from)}–{shortDate(run.to)} · {run.modelVersion}</span></div>
          {run.updatedTasks!==null&&<div>已更新 {run.updatedTasks} 项评分{run.skipped?`，跳过 ${run.skipped} 批`:''}{run.failed?`，${run.failed} 批未完成`:''}</div>}
          {run.error&&REASON[run.error]&&<div className="muted">{REASON[run.error]}</div>}
        </li>)}</ul>
      </>:!error&&<div className="muted" aria-busy="true">加载中</div>}
    </div>
  </section>;
}
