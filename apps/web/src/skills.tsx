import { useEffect,useRef,useState } from 'react';
import type { Page } from '../../../packages/contracts/src/members.js';
import { personalTokenSchema,skillManifestSchema,type PersonalTokenView,type ReportSubject,type SkillRunView,type SkillsPage,type SkillView } from '../../../packages/contracts/src/skills.js';
import type { SourcesPage,SourceView } from '../../../packages/contracts/src/sources.js';
import { api,ApiError } from './api.js';
import { can,isSystemAdmin,useAuth } from './auth.js';
import { adminHref,getAdminBasePath } from './base-path.js';
import { shanghaiTime } from './format.js';

const message=(error:unknown,fallback:string)=>error instanceof ApiError&&error.status===403?'权限不足，请刷新页面':error instanceof ApiError&&error.status===404?'成员或接入源已不可用，请刷新页面':fallback;

export function SkillsPage(){
  const {me}=useAuth();const manager=can(me,'boss.skills.manage');const superAdmin=isSystemAdmin(me);
  const [copiedMcp,setCopiedMcp]=useState(false);const [copiedInstall,setCopiedInstall]=useState<string|null>(null);
  const server=typeof window!=='undefined'?window.location.origin:'https://boss.example.com';
  const mcpConfig=JSON.stringify({mcpServers:{'boss-report':{command:'node',args:['$HOME/.agents/skills/boss-report/scripts/boss-report.mjs','mcp'],env:{BOSS_REPORT_API_URL:server,BOSS_REPORT_TOKEN_FILE:'$HOME/.boss-report/token'}}}},null,2);
  const copyText=async(text:string,onDone:()=>void)=>{try{await navigator.clipboard?.writeText(text);onDone();}catch{/* ignore */}};
  const [skills,setSkills]=useState<SkillView[]>([]);const [cursor,setCursor]=useState<string|null>(null);const [ready,setReady]=useState(false);const [error,setError]=useState<string|null>(null);const [busy,setBusy]=useState(false);
  const [registering,setRegistering]=useState(false);const [sources,setSources]=useState<SourceView[]>([]);const [sourceCursor,setSourceCursor]=useState<string|null>(null);const [sourceId,setSourceId]=useState('');
  const [manifest,setManifest]=useState(JSON.stringify({name:'',version:'1.0.0',owner:me.member.id,description:'',inputs:{},outputs:{},value_tags:[]},null,2));
  const [selected,setSelected]=useState<SkillView|null>(null);const [runs,setRuns]=useState<SkillRunView[]>([]);const [runCursor,setRunCursor]=useState<string|null>(null);const [runReady,setRunReady]=useState(false);const [runError,setRunError]=useState<string|null>(null);
  const acting=useRef(false);const generation=useRef(0);
  const load=async(next?:string)=>{const result=await api<SkillsPage>('/api/skills'+(next?'?cursor='+next:''));setSkills(previous=>next?[...new Map([...previous,...result.items].map(item=>[item.id,item])).values()]:[...result.items]);setCursor(result.nextCursor);setReady(true);};
  const act=async(work:()=>Promise<void>,fallback:string)=>{if(acting.current)return;acting.current=true;setBusy(true);setError(null);try{await work();}catch(error){setError(message(error,fallback));}finally{acting.current=false;setBusy(false);}};
  useEffect(()=>{void load().catch(()=>setError('Skill 列表加载失败'));return()=>{generation.current+=1;};},[]);
  const loadSources=async(next?:string)=>{const result=await api<SourcesPage>('/api/sources'+(next?'?cursor='+next:''));setSources(previous=>next?[...previous,...result.items]:[...result.items]);setSourceCursor(result.nextCursor);};
  const loadRuns=async(skill:SkillView,next?:string)=>{const version=++generation.current;setSelected(skill);setRunError(null);if(!next){setRunReady(false);setRuns([]);}try{const result=await api<Page<SkillRunView>>(`/api/skills/${skill.id}/runs${next?'?cursor='+next:''}`);if(version!==generation.current)return;setRuns(previous=>next?[...previous,...result.items]:[...result.items]);setRunCursor(result.nextCursor);setRunReady(true);}catch{if(version===generation.current)setRunError('运行记录加载失败');}};
  let parsed:ReturnType<typeof skillManifestSchema.safeParse>|null=null;try{parsed=skillManifestSchema.safeParse(JSON.parse(manifest));}catch{/* 输入中保持保存按钮禁用。 */}
  return <>
    <div className="info">Skill 通过清单登记能力，运行记录进入成员任务与日报。boss-report 提供主动汇报与本人日报查询。</div>
    {error&&<div className="form-error" role="alert">{error}<button className="btn sm" disabled={busy} aria-label={registering?'重试接入源':'重试 Skill 列表'} onClick={()=>void act(async()=>{await Promise.all([load(),...(registering?[loadSources()]:[])]);},registering?'接入源加载失败':'Skill 列表加载失败')}>重试</button></div>}
    <section className="panel"><div className="panel-head"><h3>Skill 注册表<span className="count">{skills.length}</span></h3><button className="btn solid" disabled={!manager||busy} title={manager?'注册或更新 Skill':'需要系统管理员权限'} onClick={()=>{setRegistering(value=>!value);if(!registering)void act(()=>loadSources(),'接入源加载失败');}}>注册 Skill</button></div>
      <div className="table-wrap"><table><thead><tr><th>Skill</th><th>来源</th><th>能力</th><th>接入方式</th><th className="r">今日运行</th><th>状态</th><th>操作</th></tr></thead><tbody>
        {skills.map(skill=><tr key={skill.id}><td className="cell-title num">{skill.name}<div className="cell-sub">{skill.version}</div></td><td>{skill.source.name}</td><td>{skill.description}</td><td>Skill · API</td><td className="r num">{skill.todayRuns}</td><td><span className={`bd ${skill.status==='active'?'green':'gray'}`}>{skill.status==='active'?'已登记':'已停用'}</span></td><td><button className="btn sm" aria-label={`查看 ${skill.name} 运行`} onClick={()=>void loadRuns(skill)}>运行记录</button></td></tr>)}
        {ready&&!skills.length&&<tr><td colSpan={7} className="muted">尚未注册 Skill</td></tr>}{!ready&&!error&&<tr><td colSpan={7} className="muted">正在加载 Skill</td></tr>}
      </tbody></table></div>{cursor&&<div className="panel-body"><button className="btn" disabled={busy} onClick={()=>void act(()=>load(cursor),'Skill 列表加载失败')}>加载更多 Skill</button></div>}
      {registering&&<form className="panel-body" onSubmit={event=>{event.preventDefault();if(!parsed?.success||!sourceId)return;const input=parsed.data;void act(async()=>{await api('/api/skills',{method:'POST',body:{sourceId,manifest:input}});setRegistering(false);await load();},'Skill 注册失败，请检查清单与接入源');}}>
        <label className="field">接入源<select className="input" value={sourceId} disabled={busy} onChange={event=>setSourceId(event.target.value)}><option value="">选择已登记系统</option>{sources.filter(source=>source.kind==='system'&&source.status!=='disabled').map(source=><option key={source.id} value={source.id}>{source.name}</option>)}</select></label>
        {!sources.some(source=>source.kind==='system')&&<p className="muted">请先在“系统接入”登记系统，并授予 skills:register、skills:run 权限。</p>}
        {sourceCursor&&<button type="button" className="btn sm" disabled={busy} onClick={()=>void act(()=>loadSources(sourceCursor),'接入源加载失败')}>加载更多接入源</button>}
        <label className="field" style={{marginTop:16}}>Skill 清单<textarea className="input num" rows={12} maxLength={20000} value={manifest} disabled={busy} onChange={event=>setManifest(event.target.value)}/></label>
        <div className="form-actions"><button className="btn" type="button" disabled={busy} onClick={()=>setRegistering(false)}>取消</button><button className="btn solid" disabled={busy||!sourceId||!parsed?.success}>保存清单</button></div>
      </form>}
    </section>
    {selected&&<section className="panel"><div className="panel-head"><h3>{selected.name} · 运行记录</h3><button className="btn sm" onClick={()=>{generation.current+=1;setSelected(null);}}>关闭运行记录</button></div>
      {runError&&<div className="panel-body form-error" role="alert">{runError}<button className="btn sm" onClick={()=>void loadRuns(selected)}>重试运行记录</button></div>}
      <div className="table-wrap"><table><thead><tr><th>调用成员</th><th>开始时间</th><th>耗时</th><th>Token</th><th>结果</th><th>产出</th></tr></thead><tbody>{runs.map(run=><tr key={run.id}><td>{run.member.name}</td><td className="num">{shanghaiTime(run.startedAt)}</td><td className="num">{(run.durationMs/1000).toFixed(1)} 秒</td><td className="num">{run.tokens}</td><td><span className={`bd ${run.status==='succeeded'?'green':'amber'}`}>{run.status==='succeeded'?'成功':'失败'}</span><div className="cell-sub">{run.result}</div></td><td>{run.artifacts.map((output,index)=><div key={index}><a className="link" href={output.url} target="_blank" rel="noopener noreferrer">{output.title}</a></div>)}</td></tr>)}{runReady&&!runs.length&&<tr><td colSpan={6} className="muted">暂无可见运行记录</td></tr>}{!runReady&&!runError&&<tr><td colSpan={6} className="muted">正在加载运行记录</td></tr>}</tbody></table></div>
      {runCursor&&<div className="panel-body"><button className="btn" onClick={()=>void loadRuns(selected,runCursor)}>加载更多运行</button></div>}
    </section>}
    <PersonalTokens/>
    <section className="panel">
      <div className="panel-head" style={{flexWrap:'wrap',gap:8}}>
        <h3>配套 Skill 下载与本机部署接入流程</h3>
        <span className="bd blue">独立零依赖 · 支持 macOS / Windows / Linux</span>
      </div>
      <div className="panel-body" style={{display:'grid',gap:14}}>
        <p className="muted" style={{margin:0}}>员工电脑无需克隆服务端代码库；直接下载下方 Skill 包解压至 <code>~/.agents/skills/</code>（Codex / Cursor / Antigravity）或 <code>~/.claude/skills/</code>（Claude Code）即可使用。</p>
        <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit, minmax(240px, 1fr))',gap:12}}>
          <div style={{border:'1px solid var(--line)',borderRadius:10,padding:14,display:'grid',gap:8,minWidth:0}}>
            <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:8,flexWrap:'wrap'}}>
              <strong>boss-collector · 本机工作台采集</strong>
              <span className="bd green">全员可用</span>
            </div>
            <div className="cell-sub" style={{lineHeight:1.55}}>在 AI 工作台中通过对话完成配对、项目目录筛选、隐私排除词配置与 15 分钟自动同步。</div>
            <div style={{display:'flex',gap:8,flexWrap:'wrap',alignItems:'center'}}>
              <a className="btn sm solid" href="/api/skills/packages/boss-collector.zip" download>下载 boss-collector.zip</a>
              <button className="btn sm" type="button" onClick={()=>void copyText(`mkdir -p ~/.agents/skills && curl -fsSL "${server}/api/skills/packages/boss-collector.tgz" | tar -xz -C ~/.agents/skills`,()=>{setCopiedInstall('collector');setTimeout(()=>setCopiedInstall(null),2000);})}>{copiedInstall==='collector'?'已复制安装命令':'复制终端安装命令'}</button>
              <a className="link" style={{fontSize:12}} href={adminHref(getAdminBasePath()??'/','/collectors')}>前往生成配对码 →</a>
            </div>
          </div>

          <div style={{border:'1px solid var(--line)',borderRadius:10,padding:14,display:'grid',gap:8,minWidth:0}}>
            <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:8,flexWrap:'wrap'}}>
              <strong>boss-report · 主动汇报与查日报</strong>
              <span className="bd green">全员 / Agent</span>
            </div>
            <div className="cell-sub" style={{lineHeight:1.55}}>内置零依赖独立脚本 <code>scripts/boss-report.mjs</code>（同时支持 MCP Server 与 CLI），凭上方个人访问令牌即可主动上报任务产出并查询本人日报。</div>
            <div style={{display:'flex',gap:8,flexWrap:'wrap',alignItems:'center'}}>
              <a className="btn sm solid" href="/api/skills/packages/boss-report.zip" download>下载 boss-report.zip</a>
              <button className="btn sm" type="button" onClick={()=>void copyText(`mkdir -p ~/.agents/skills && curl -fsSL "${server}/api/skills/packages/boss-report.tgz" | tar -xz -C ~/.agents/skills`,()=>{setCopiedInstall('report');setTimeout(()=>setCopiedInstall(null),2000);})}>{copiedInstall==='report'?'已复制安装命令':'复制终端安装命令'}</button>
            </div>
          </div>

          {superAdmin&&(
            <div style={{border:'1px solid var(--line)',borderRadius:10,padding:14,display:'grid',gap:8,minWidth:0}}>
              <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:8,flexWrap:'wrap'}}>
                <strong>boss-admin · 超管运维与页面热更</strong>
                <span className="bd purple">仅系统管理员</span>
              </div>
              <div className="cell-sub" style={{lineHeight:1.55}}>内置独立 <code>scripts/boss-admin.mjs</code>，支持设备码登录、前端 CAS 增量热发布与在线预览切流、全栈蓝绿发版及全量后台管理。</div>
              <div style={{display:'flex',gap:8,flexWrap:'wrap',alignItems:'center'}}>
                <a className="btn sm" href="/api/skills/packages/boss-admin.zip" download>下载 boss-admin.zip</a>
                <button className="btn sm" type="button" onClick={()=>void copyText(`node ~/.agents/skills/boss-admin/scripts/boss-admin.mjs auth login --server ${server}`,()=>{setCopiedInstall('admin');setTimeout(()=>setCopiedInstall(null),2000);})}>{copiedInstall==='admin'?'已复制登录命令':'复制设备码登录命令'}</button>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
    <div className="grid2"><section className="panel" style={{minWidth:0}}><div className="panel-head"><h3>skill.json</h3><span className="muted">PUT /v1/skills/名称</span></div><div className="panel-body"><pre className="code" style={{overflowX:'auto'}}>{JSON.stringify({name:'技能名称',version:'1.0.0',owner:'成员邮箱或 UUID',description:'能力描述',inputs:{},outputs:{},value_tags:[]},null,2)}</pre></div></section>
      <section className="panel" style={{minWidth:0}}><div className="panel-head" style={{flexWrap:'wrap',gap:8}}><h3>Agent 主动汇报部署流程</h3><div style={{display:'flex',gap:6,alignItems:'center',flexWrap:'wrap'}}><span className="bd blue">boss-report · 内置</span><button className="btn sm" type="button" onClick={()=>void copyText(mcpConfig,()=>{setCopiedMcp(true);setTimeout(()=>setCopiedMcp(false),2000);})}>{copiedMcp?'已复制 MCP 配置':'复制 MCP 配置'}</button></div></div><div className="panel-body" style={{display:'grid',gap:10}}>
        <div className="cell-sub" style={{lineHeight:1.6}}>
          <b>1. 保存令牌：</b>在上方创建个人令牌，写入 <code>~/.boss-report/token</code> 并执行 <code>chmod 600 ~/.boss-report/token</code>。<br/>
          <b>2. 解压 Skill：</b>下载 <code>boss-report.zip</code> 解压至 <code>~/.agents/skills/boss-report</code>（含独立 <code>scripts/boss-report.mjs</code>，需 Node.js 24）。<br/>
          <b>3. 挂载 MCP：</b>点击右上角「复制 MCP 配置」粘贴至工作台 <code>mcpServers</code>（将 <code>$HOME</code> 替换为你的用户主目录绝对路径）。<br/>
          <b>4. 对话验证：</b>直接对 AI 说「用 boss-report 查询我今天的日报」或按下方结构上报任务。
        </div>
        <pre className="code" style={{overflowX:'auto'}}>{'report_task({\n  external_id: "任务稳定标识",\n  idempotency_key: "本次更新标识",\n  title: "任务摘要",\n  project: "项目名",\n  status: "done",\n  next: []\n})\n\nget_my_digest({ date: "YYYY-MM-DD" })'}</pre>
        <details><summary>独立 CLI 与 MCP 配置示例</summary><p className="muted">令牌保存为权限 0600 的文件，使用 BOSS_REPORT_TOKEN_FILE 指定路径，BOSS_REPORT_API_URL 已自动填入当前站点地址。</p><pre className="code" style={{overflowX:'auto'}}>{`# 独立 CLI 直接查询或汇报（无需服务端源码）\nBOSS_REPORT_API_URL="${server}" BOSS_REPORT_TOKEN_FILE="$HOME/.boss-report/token" \\\n  node ~/.agents/skills/boss-report/scripts/boss-report.mjs --help\n\n# MCP Server 配置 (stdio)\n${mcpConfig}`}</pre><p className="muted">个人令牌只汇报和查询绑定成员。已确认日报保持冻结，评分在后续评估更新。</p></details>
      </div></section></div>
  </>;
}

function PersonalTokens(){
  const {me}=useAuth();const [items,setItems]=useState<PersonalTokenView[]>([]);const [cursor,setCursor]=useState<string|null>(null);const [subjects,setSubjects]=useState<ReportSubject[]>([]);const [subjectCursor,setSubjectCursor]=useState<string|null>(null);
  const [name,setName]=useState('');const [subject,setSubject]=useState(me.member.id);const [expires,setExpires]=useState('');const [secret,setSecret]=useState<string|null>(null);const [confirming,setConfirming]=useState<string|null>(null);const [busy,setBusy]=useState(false);const [ready,setReady]=useState(false);const [error,setError]=useState<string|null>(null);const acting=useRef(false);
  const load=async(next?:string)=>{const value=await api<Page<PersonalTokenView>>('/api/personal-tokens'+(next?'?cursor='+next:''));setItems(previous=>next?[...previous,...value.items]:[...value.items]);setCursor(value.nextCursor);setReady(true);};
  const loadSubjects=async(next?:string)=>{const value=await api<Page<ReportSubject>>('/api/personal-tokens/subjects'+(next?'?cursor='+next:''));setSubjects(previous=>next?[...previous,...value.items]:[...value.items]);setSubjectCursor(value.nextCursor);};
  const act=async(work:()=>Promise<void>,fallback:string)=>{if(acting.current)return;acting.current=true;setBusy(true);setError(null);try{await work();}catch(error){setError(message(error,fallback));}finally{acting.current=false;setBusy(false);}};
  useEffect(()=>{void Promise.all([load(),loadSubjects()]).catch(()=>setError('个人令牌加载失败'));},[]);
  const expiry=expires?new Date(expires):null;
  const input=personalTokenSchema.safeParse({name,...(subject!==me.member.id?{memberId:subject}:{}),...(expiry&&!Number.isNaN(expiry.getTime())?{expiresAt:expiry.toISOString()}:{})});
  return <section className="panel"><div className="panel-head"><h3>个人访问令牌</h3><span className="muted">本人 / 本人负责的 Agent</span></div>
    {error&&<div className="panel-body form-error" role="alert">{error}<button className="btn sm" disabled={busy} onClick={()=>void act(async()=>{await Promise.all([load(),loadSubjects()]);},'个人令牌加载失败')}>重试个人令牌</button></div>}
    <form className="panel-body" onSubmit={event=>{event.preventDefault();if(!input.success||secret)return;void act(async()=>{const issued=await api<PersonalTokenView&{token:string}>('/api/personal-tokens',{method:'POST',body:input.data});setSecret(issued.token);setName('');await load();},'个人令牌创建失败');}}>
      <div className="form-grid"><label className="field">令牌名称<input className="input" maxLength={80} value={name} disabled={busy||!!secret} onChange={event=>setName(event.target.value)}/></label><label className="field">绑定成员<select className="input" value={subject} disabled={busy||!!secret||!subjects.length} onChange={event=>setSubject(event.target.value)}>{subjects.map(member=><option key={member.id} value={member.id}>{member.name}{member.kind==='agent'?' · Agent':''}</option>)}</select></label><label className="field">有效期至<input className="input" type="datetime-local" value={expires} disabled={busy||!!secret} onChange={event=>setExpires(event.target.value)}/><span>留空为 90 天</span></label></div>
      {subjectCursor&&<button type="button" className="btn sm" disabled={busy||!!secret} onClick={()=>void act(()=>loadSubjects(subjectCursor),'成员加载失败')}>加载更多成员</button>}
      <div className="form-actions"><button className="btn solid" disabled={busy||!!secret||!input.success||!subjects.length||(expiry!==null&&expiry.getTime()<=Date.now())}>创建个人令牌</button></div>
      {secret&&<div className="info" style={{marginTop:16}}><label className="field">新个人令牌<input className="input num" readOnly value={secret} onFocus={event=>event.target.select()}/></label><p>仅此一次显示，请保存到安全位置。</p><button className="btn" type="button" onClick={()=>setSecret(null)}>我已保存令牌</button></div>}
    </form>
    <div className="table-wrap"><table><thead><tr><th>名称</th><th>成员</th><th>令牌前缀</th><th>有效期</th><th>状态</th><th>操作</th></tr></thead><tbody>{items.map(item=>{const expired=!item.revokedAt&&Date.parse(item.expiresAt)<=Date.now();return <tr key={item.id}><td>{item.name}</td><td>{subjects.find(member=>member.id===item.memberId)?.name??(subjectCursor?'加载更多成员后显示':'成员已不可用')}</td><td className="num">{item.prefix}</td><td className="num">{shanghaiTime(item.expiresAt)}</td><td><span className={`bd ${item.revokedAt||expired?'gray':'green'}`}>{item.revokedAt?'已吊销':expired?'已过期':'有效'}</span></td><td>{!item.revokedAt&&(confirming===item.id?<div className="row-actions"><button className="btn sm" disabled={busy||!!secret} onClick={()=>void act(async()=>{await api('/api/personal-tokens/'+item.id,{method:'DELETE'});setConfirming(null);await load();},'令牌吊销失败')}>确认吊销</button><button className="btn sm" disabled={busy} onClick={()=>setConfirming(null)}>取消</button></div>:<button className="btn sm" aria-label={`吊销 ${item.name}`} disabled={busy||!!secret} onClick={()=>setConfirming(item.id)}>吊销</button>)}</td></tr>;})}{ready&&!items.length&&<tr><td colSpan={6} className="muted">尚未创建个人令牌</td></tr>}{!ready&&!error&&<tr><td colSpan={6} className="muted">正在加载个人令牌</td></tr>}</tbody></table></div>
    {cursor&&<div className="panel-body"><button className="btn" disabled={busy||!!secret} onClick={()=>void act(()=>load(cursor),'个人令牌加载失败')}>加载更多令牌</button></div>}
  </section>;
}
