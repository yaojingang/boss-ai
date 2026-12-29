import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReviewHistoryItem, ReviewHistoryView } from '../../../packages/contracts/src/reassessment.js';
import { api } from './api.js';
import { points10, shanghaiTime } from './format.js';
export function ReviewHistory({taskId}:{taskId:string}) {
  const [items,setItems]=useState<readonly ReviewHistoryItem[]>([]);const [before,setBefore]=useState<number|null>(null);
  const [busy,setBusy]=useState(false);const [error,setError]=useState(false);const request=useRef(0);
  const load=useCallback(async(cursor?:number)=>{
    const id=++request.current;setBusy(true);setError(false);
    try{
      const view=await api<ReviewHistoryView>(`/api/tasks/${taskId}/reviews${cursor===undefined?'':`?before=${cursor}`}`);
      if(id!==request.current)return;
      setItems(current=>cursor===undefined?view.items:[...current,...view.items]);setBefore(view.nextBefore);
    }catch{if(id===request.current)setError(true);}
    finally{if(id===request.current)setBusy(false);}
  },[taskId]);
  useEffect(()=>{void load();return()=>{request.current+=1;};},[load]);
  return <div aria-label="任务复核历史">
    {error&&<div className="field-error" role="alert">复核记录加载失败 <button className="link" type="button" onClick={()=>void load()}>重试</button></div>}
    <ol className="review-history">{items.map(item=><li key={item.revision}>
      <div><b>{item.fromScore===null?'原分数未记录':`${points10(item.fromScore)} 分`} → {points10(item.toScore)} 分</b><span>{item.reviewer?.name??'人员未记录'} · {item.createdAt?shanghaiTime(item.createdAt):'时间未记录'} · {item.modelVersion}</span></div>
      {item.reason&&<p>{item.reason}</p>}{item.legacy&&<div className="muted">历史复核，部分信息未留存</div>}
    </li>)}</ol>
    {!busy&&!error&&!items.length&&<div className="muted">暂无复核记录</div>}
    {busy&&<div className="muted" aria-busy="true">加载中</div>}
    {before!==null&&<button className="link" disabled={busy} type="button" onClick={()=>void load(before)}>更多复核记录</button>}
  </div>;
}
