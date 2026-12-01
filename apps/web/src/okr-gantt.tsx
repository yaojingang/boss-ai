import { useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import type { OkrProject, OkrSnapshot, OkrTask } from '../../../packages/contracts/src/okr.js';
import { Empty, Owner, overdue, percent, shortDate } from './okr-shared.js';
const day = 86400000;
const date = (value:string) => Date.parse(`${value}T00:00:00Z`);
const earliest=date('0001-01-01'), latest=date('9999-12-31');
const iso=(value:number)=>new Date(Math.min(latest,Math.max(earliest,value))).toISOString().slice(0,10);
const add=(value:string,days:number)=>iso(date(value)+days*day);
const distance=(a:string,b:string)=>Math.round((date(b)-date(a))/day);
export function ganttWindow(projects:readonly OkrProject[],period:string,position:string|null=null){
  const anchor=`${period.slice(0,4)}-${String((Number(period.slice(-1))-1)*3+1).padStart(2,'0')}-01`;
  let minimum=projects.map(p=>p.startDate).sort()[0]??anchor,maximum=projects.map(p=>p.endDate).sort().at(-1)??anchor;
  minimum=add(minimum,-((new Date(date(minimum)).getUTCDay()+6)%7));maximum=add(maximum,6-((new Date(date(maximum)).getUTCDay()+6)%7));
  const wide=distance(minimum,maximum)+1>366;
  const start=wide?iso(Math.max(date(minimum),Math.min(date(maximum)-365*day,date(position??anchor)))):minimum;
  const end=wide?add(start,365):maximum;
  return {start,end,count:distance(start,end)+1,wide,minimum,maximum};
}
export function OkrGantt({s,projects}:{s:OkrSnapshot;projects:readonly OkrProject[]}){
  const [zoom,setZoom]=useState<'day'|'week'|'month'>('week'),[collapsed,setCollapsed]=useState<ReadonlySet<string>>(new Set()),[position,setPosition]=useState<{period:string;date:string}|null>(null);
  useEffect(()=>setPosition(null),[s.context.selectedPeriod]);
  const scroll=useRef<HTMLDivElement>(null),marker=`arrow-${useId().replaceAll(':','')}`;
  if(!projects.length)return <Empty>当前范围暂无项目排期</Empty>;
  const {start,end,count,wide,minimum,maximum}=ganttWindow(projects,s.context.selectedPeriod,position?.period===s.context.selectedPeriod?position.date:null),width=Math.max(count*{day:30,week:14,month:8}[zoom],560),px=width/count;
  const clamp=(x:number)=>Math.max(0,Math.min(width,x));
  const moveWindow=(direction:number)=>setPosition({period:s.context.selectedPeriod,date:iso(Math.max(date(minimum),Math.min(date(maximum)-365*day,date(start)+direction*366*day)))});
  const months:{month:string;n:number}[]=[];for(let i=0;i<count;){const month=add(start,i).slice(0,7);let n=1;while(i+n<count&&add(start,i+n).startsWith(month))n++;months.push({month,n});i+=n;}
  const rows:({type:'project';item:OkrProject}|{type:'task';item:OkrTask})[]=[];for(const p of projects){rows.push({type:'project',item:p});if(!collapsed.has(p.id))for(const t of s.tasks.filter(t=>t.projectId===p.id&&t.status!=='cancelled'))rows.push({type:'task',item:t});}
  const indexes=new Map(rows.map((r,i)=>[r.item.id,i])),todayX=distance(start,s.context.today)*px+px/2,showToday=todayX>=0&&todayX<=width;
  const toggle=(id:string)=>setCollapsed(prev=>{const next=new Set(prev);if(next.has(id))next.delete(id);else next.add(id);return next;});
  return <>
    <div className="okr-filter-bar"><span className="muted">排期与任务依赖</span><div className="okr-actions"><div className="okr-segment" aria-label="时间刻度">{(['day','week','month'] as const).map((v,i)=><button key={v} type="button" aria-pressed={zoom===v} className={zoom===v?'on':''} onClick={()=>setZoom(v)}>{['日','周','月'][i]}</button>)}</div><button className="btn" type="button" disabled={!showToday} title={!showToday?'今天不在当前排期范围':undefined} onClick={()=>{if(scroll.current)scroll.current.scrollLeft=Math.max(0,todayX-200);}}>今天</button><button className="btn" type="button" onClick={()=>setCollapsed(new Set())}>展开全部</button></div></div>
    {wide&&<div className="gt-window-controls"><button className="btn" type="button" disabled={start<=minimum} onClick={()=>moveWindow(-1)}>上一时段</button><span aria-label="当前排期时段">{start} 至 {end}</span><button className="btn" type="button" disabled={end>=maximum} onClick={()=>moveWindow(1)}>下一时段</button></div>}
    <div className="gt-scroll" aria-label="项目甘特图，时间轴可横向滚动" tabIndex={0} ref={scroll}><div className="gt-table" data-window-start={start} data-window-end={end} style={{'--gt-time':`${width}px`,'--gt-width':`calc(var(--gt-left) + ${width}px)`,'--gt-cell':`${px*(zoom==='day'?1:zoom==='month'?30:7)}px`} as CSSProperties}>
      <div className="gt-row gt-header"><div className="gt-fixed"><span>项目 / 关键任务</span><span>负责人</span><span>进度</span></div><div className="gt-time"><div className="gt-months">{months.map(m=><span key={m.month} style={{width:m.n*px}}>{m.month.slice(0,4)} 年 {Number(m.month.slice(5))} 月</span>)}</div><div className="gt-ticks">{zoom==='month'?months.map(m=><span key={m.month} style={{width:m.n*px}}>{Number(m.month.slice(5))} 月</span>):Array.from({length:Math.ceil(count/(zoom==='day'?1:7))},(_,i)=>{const step=zoom==='day'?1:7;return <span key={i} style={{width:Math.min(step,count-i*step)*px}}>{zoom==='day'?Number(add(start,i).slice(8)):shortDate(add(start,i*step))}</span>;})}</div>{showToday&&<span className="gt-today-label" style={{left:todayX}}>今天</span>}</div></div>
      {rows.map(row=>{const {item,type}=row,isProject=type==='project',value=item.progress,done=['completed','done'].includes(item.status),blocked=overdue(item,s.context.today)||(type==='project'?row.item.health==='blocked':row.item.status==='blocked'),risk=type==='project'&&row.item.health==='risk',color=done?'#0e9f6e':blocked?'#f04452':risk?'#b7791f':'#0f62fe',ownerId=type==='project'?row.item.ownerId:row.item.assigneeId,outside=item.endDate<start||item.startDate>end;
        const visibleStart=item.startDate<start?start:item.startDate,visibleEnd=item.endDate>end?end:item.endDate,x=clamp(distance(start,visibleStart)*px+3),w=Math.max(0,Math.min(width-x,Math.max(5,(distance(visibleStart,visibleEnd)+1)*px-6))),link=`/${isProject?'projects':'key-tasks'}/${item.id}?period=${encodeURIComponent(s.context.selectedPeriod)}`,title=`${item.title} · ${shortDate(item.startDate)} 至 ${shortDate(item.endDate)} · ${percent(value)}`;
        return <div className={`gt-row gt-${type}`} key={item.id} data-gantt-row={item.id}><div className="gt-fixed"><div className="gt-name">{isProject?<button className="okr-icon" type="button" aria-label={`${collapsed.has(item.id)?'展开':'收起'}${item.title}`} aria-expanded={!collapsed.has(item.id)} onClick={()=>toggle(item.id)}>{collapsed.has(item.id)?'›':'⌄'}</button>:<span aria-hidden="true">{row.item.kind==='milestone'?'◇':done?'✓':'○'}</span>}<Link to={link}>{item.title}</Link></div><Owner s={s} id={ownerId}/><span className="gt-progress">{percent(value)}</span></div><div className="gt-time">{outside?<span className="gt-outside">当前时段外</span>:type==='task'&&row.item.kind==='milestone'?<Link className={`gt-milestone${done?' done':''}`} to={link} aria-label={title} title={title} style={{left:wide?Math.min(width-13,x):x,'--bar-color':color} as CSSProperties}/>:<Link className="gt-bar" to={link} aria-label={title} title={title} style={{left:x,width:w,'--bar-color':color,'--bar-pale':done?'#dff4ec':blocked?'#fde9eb':risk?'#f6eedf':'#e4edff'} as CSSProperties}><i style={{width:`${value??0}%`}}/></Link>}</div></div>;
      })}
      <svg className="gt-dependencies" width={width} height={rows.length*44} aria-label="任务依赖关系"><defs><marker id={marker} markerWidth="5" markerHeight="5" refX="4" refY="2.5" orient="auto"><polygon points="0 0,5 2.5,0 5" fill="#a6b7cf"/></marker></defs>{rows.flatMap(row=>row.type==='task'?row.item.dependencyIds.filter(id=>indexes.has(id)).map(id=>{const prev=s.tasks.find(t=>t.id===id)!,a=clamp((distance(start,prev.endDate)+1)*px-2),b=clamp(distance(start,row.item.startDate)*px+1),y1=indexes.get(id)!*44+22,y2=indexes.get(row.item.id)!*44+22,middle=clamp(Math.max(a+7,b-8));return <path key={`${id}-${row.item.id}`} d={`M${a} ${y1}H${middle}V${y2}H${b}`} markerEnd={`url(#${marker})`}/>;}):[])}</svg>{showToday&&<div className="gt-today" style={{left:`calc(var(--gt-left) + ${todayX}px)`}}/>}
    </div></div><div className="gt-legend"><span><i/>进行中</span><span><i style={{background:'var(--green)'}}/>已完成</span><span><i style={{background:'var(--amber)'}}/>有风险</span><span><i style={{background:'var(--red)'}}/>受阻</span><span><i className="diamond"/>里程碑</span><span><i className="today-line"/>今天</span></div>
  </>;
}
