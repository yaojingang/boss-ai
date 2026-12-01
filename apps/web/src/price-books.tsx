import { useCallback,useEffect,useRef,useState,type FormEvent } from 'react';
import { priceBookCreateSchema,type PriceBooksView,type PriceBookVersion,type PriceItem } from '../../../packages/contracts/src/price-books.js';
import { api,ApiError } from './api.js';
const RATES=[['input','输入'],['output','输出'],['cacheRead','缓存读取'],['cacheWrite','缓存写入']] as const;
type DraftItem={modelPattern:string;input:string;output:string;cacheRead:string;cacheWrite:string};
interface Draft{baseVersion:number;effectiveFrom:string;items:DraftItem[]}
const blank=():DraftItem=>({modelPattern:'',input:'',output:'',cacheRead:'',cacheWrite:''});
const capture=(item:PriceItem):DraftItem=>({modelPattern:item.modelPattern,input:String(item.input),output:String(item.output),cacheRead:String(item.cacheRead),cacheWrite:String(item.cacheWrite)});
export function PriceBooksPanel(){
 const[view,setView]=useState<PriceBooksView|null>(null);const[selected,setSelected]=useState('');const[draft,setDraft]=useState<Draft|null>(null);
 const[busy,setBusy]=useState(false);const[error,setError]=useState<string|null>(null);const[saved,setSaved]=useState(false);
 const mounted=useRef(false);const sequence=useRef(0);const submitting=useRef(false);
 const load=useCallback(async()=>{
  const request=++sequence.current;
  try{const result=await api<PriceBooksView>('/api/price-books');if(mounted.current&&request===sequence.current){setView(result);setSelected(current=>result.versions.some(book=>String(book.version)===current)?current:String(result.current?.version??result.versions[0]?.version??''));setError(null);}}
  catch{if(mounted.current&&request===sequence.current)setError('价目加载失败，请稍后重试');}
 },[]);
 useEffect(()=>{mounted.current=true;void load();return()=>{mounted.current=false;sequence.current+=1;};},[load]);
 const parsed=priceBookCreateSchema.safeParse(draft&&{baseVersion:draft.baseVersion,effectiveFrom:draft.effectiveFrom,items:draft.items.map(item=>({modelPattern:item.modelPattern,...Object.fromEntries(RATES.map(([key])=>[key,item[key].trim()===''?NaN:Number(item[key])]))}))});
 function edit(){if(!view)return;setSaved(false);setError(null);setDraft({baseVersion:view.latestVersion,effectiveFrom:view.today,items:view.current?.items.map(capture)??[blank()]});}
 function change(index:number,key:keyof DraftItem,value:string){setDraft(current=>current&&({...current,items:current.items.map((item,i)=>i===index?{...item,[key]:value}:item)}));}
 async function submit(event:FormEvent){
  event.preventDefault();if(submitting.current||!parsed.success||draft?.baseVersion!==view?.latestVersion)return;
  submitting.current=true;setBusy(true);setError(null);setSaved(false);sequence.current+=1;
  try{
   const created=await api<PriceBookVersion>('/api/price-books',{method:'POST',body:parsed.data});
   if(mounted.current){setView(current=>{if(!current)return current;const versions=[created,...current.versions].slice(0,50);const effective=[...versions,...(current.current?[current.current]:[])].filter(book=>book.effectiveFrom<=current.today).sort((a,b)=>b.effectiveFrom.localeCompare(a.effectiveFrom)||b.version-a.version);return{...current,latestVersion:created.version,versions,current:effective[0]??null};});setSelected(String(created.version));setDraft(null);setSaved(true);}
  }catch(problem){if(mounted.current)setError(problem instanceof ApiError&&problem.code==='PRICE_BOOK_CHANGED'?'价目已变更，请刷新后重新新建版本':problem instanceof ApiError&&problem.code==='VALIDATION'?(problem.details.some(issue=>issue.message==='价格与用量组合超出支持的整数金额范围')?'重算成本超出整数金额范围，请调整价目':'请检查生效日期、模型规则与整数分价格'):'提交结果待确认，请刷新价目版本');}
  finally{submitting.current=false;if(mounted.current)setBusy(false);}
 }
 const complete=!!draft&&!!draft.effectiveFrom&&draft.items.every(item=>item.modelPattern.trim()&&RATES.every(([key])=>item[key].trim()));
 const stale=!!draft&&!!view&&draft.baseVersion!==view.latestVersion;
 const book=view?.versions.find(book=>String(book.version)===selected)??view?.current;
 return <section className="panel" aria-label="价目版本配置">
  <div className="panel-head"><h3>价目版本</h3><div className="row-actions">
   {view?.versions.length?<select className="input price-version" aria-label="价目版本选择" value={selected} disabled={busy||!!draft} onChange={event=>setSelected(event.target.value)}>{view.versions.map(book=><option key={book.version} value={book.version}>v{book.version} · {book.effectiveFrom}</option>)}</select>:null}
   <button className="link" type="button" disabled={busy} aria-label="刷新价目" onClick={()=>void load()}>刷新</button>
   {view?.canManage&&!draft&&<button className="btn" type="button" onClick={edit}>新建价目版本</button>}
  </div></div>
  <div className="panel-body">
   {error&&<div className="field-error" role="alert">{error}</div>}{saved&&<div className="info" role="status">价目已保存，成本已重算</div>}
   {!view&&!error&&<div className="muted" aria-busy="true">加载中</div>}
   {draft?<form onSubmit={submit}>
    <div className="price-controls"><label className="field">生效日期<input className="input" type="date" aria-label="价目生效日期" value={draft.effectiveFrom} disabled={busy} onChange={event=>setDraft({...draft,effectiveFrom:event.target.value})}/></label></div>
    <p className="muted">分 / 百万 Token。支持末尾 * 前缀，* 为默认价目。</p>
    <div className="table-wrap"><table className="price-table"><thead><tr><th>模型规则</th>{RATES.map(([key,label])=><th key={key}>{label}</th>)}<th/></tr></thead><tbody>{draft.items.map((item,index)=><tr key={index}>
     <td><input className="input price-pattern" aria-label={`模型规则 ${index+1}`} value={item.modelPattern} disabled={busy} onChange={event=>change(index,'modelPattern',event.target.value)}/></td>
     {RATES.map(([key,label])=><td key={key}><input className="input price-rate" type="number" min="0" max="2147483647" step="1" aria-label={`${label}价格 ${index+1}`} value={item[key]} disabled={busy} onChange={event=>change(index,key,event.target.value)}/></td>)}
     <td><button className="link" type="button" aria-label={`删除价目 ${index+1}`} disabled={busy||draft.items.length===1} onClick={()=>setDraft({...draft,items:draft.items.filter((_,i)=>i!==index)})}>删除</button></td>
    </tr>)}</tbody></table></div>
    {stale&&<div className="field-error" role="alert">价目已变更，请取消编辑后重新新建版本</div>}{complete&&!parsed.success&&<div className="field-error" role="alert">请检查日期、重复规则和非负整数分价格</div>}
    <div className="price-controls"><button className="btn" type="button" disabled={busy||draft.items.length>=200} onClick={()=>setDraft({...draft,items:[...draft.items,blank()]})}>添加模型规则</button><div className="row-actions"><button className="btn" type="button" disabled={busy} onClick={()=>{setDraft(null);setError(null);}}>取消</button><button className="btn primary" type="submit" aria-label="保存并重算" aria-busy={busy} disabled={busy||!parsed.success||draft.baseVersion!==view?.latestVersion}>{busy?'重算中':'保存并重算'}</button></div></div>
    <p className="muted">按生效日期重算成本，已确认日报与复核结果保留。</p>
   </form>:book?<><p className="muted">生效日期 {book.effectiveFrom} · 分 / 百万 Token</p><div className="table-wrap"><table className="price-table"><thead><tr><th>模型规则</th>{RATES.map(([key,label])=><th key={key} className="r">{label}</th>)}</tr></thead><tbody>{book.items.map(item=><tr key={item.modelPattern}><td className="num">{item.modelPattern}</td>{RATES.map(([key])=><td key={key} className="r num">{item[key]}</td>)}</tr>)}</tbody></table></div></>:view&&<div className="muted">尚未配置价目，现有成本沿用示例价目。</div>}
  </div>
 </section>;
}
