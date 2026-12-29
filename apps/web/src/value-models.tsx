import { PriceBooksPanel } from './price-books.js';
import { useEffect, useState, type FormEvent } from 'react';
import { valueModelCreateSchema, type ValueModelVersion, type ValueModelsView } from '../../../packages/contracts/src/value-models.js';
import { fromPoints10Input, reviewPoints10Schema } from '../../../packages/contracts/src/tasks.js';
import { points10 } from './format.js';
import { ReassessmentsPanel } from './reassessments.js';
import { api, ApiError } from './api.js';

const DIMENSIONS = [
  ['business', '商业关联', '客户交付、商机、收入、合同'],
  ['completion', '产出完成度', '提交、上线、报告、文档等可验证产出'],
  ['reuse', '复用与资产', '沉淀为产品能力、Skill、模板'],
  ['strategy', '战略契合', '是否服务当前重点项目'],
  ['efficiency', 'Token 效率', '单位产出等价成本，同类任务横向比较'],
] as const;
const progress = (value: number) => Math.max(0, Math.min(100, (Number.isFinite(value) ? value : 0) * 3.33));
const GRADES = [['A', '高价值：客户交付、商机、核心能力'], ['B', '有价值：产品改进、降本、提效'], ['C', '例行：维护、日常事务'], ['D', '低关联：个人、行政']] as const;

function parseBand10(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return Number.NaN;
  const num = Number(trimmed);
  if (!reviewPoints10Schema.shape.points.safeParse(num).success || num < 0.1) return Number.NaN;
  return fromPoints10Input(num);
}

/** 沿用原型三块面板；保存创建新版本，历史版本只允许重新启用。 */
export function ValueModelsPage() {
  const [view, setView] = useState<ValueModelsView | null>(null);
  const [selected, setSelected] = useState('');
  const [draft, setDraft] = useState<ValueModelVersion | null>(null);
  const [bandText, setBandText] = useState<Record<'A' | 'B' | 'C', string>>({ A: '', B: '', C: '' });
  const [projects, setProjects] = useState('');
  const [pricing,setPricing]=useState(false);
  const [reassessing, setReassessing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    setBusy(true); setError(null);
    try {
      const result = await api<ValueModelsView>('/api/value-models');
      setView(result); setSelected(result.active.version); setDraft(null);
    } catch { setError('价值模型加载失败，请稍后重试'); }
    finally { setBusy(false); }
  }
  useEffect(() => { void load(); }, []);

  function accept(model: ValueModelVersion) {
    setView(current => current && ({ ...current, active: model, versions: [model, ...current.versions.filter(item => item.version !== model.version).map(item => ({ ...item, status: 'inactive' as const }))] }));
    setSelected(model.version); setDraft(null);
  }
  async function change(work: () => Promise<ValueModelVersion>) {
    setBusy(true); setError(null);
    try { accept(await work()); }
    catch (problem) {
      setError(problem instanceof ApiError && problem.code === 'VALUE_MODEL_CHANGED' ? '模型已变更，请重新加载后再编辑'
        : problem instanceof ApiError && problem.status === 403 ? '无权修改价值模型，请重新加载权限' : '保存失败，请稍后重试');
    } finally { setBusy(false); }
  }
  const model = draft ?? view?.versions.find(item => item.version === selected) ?? view?.active;
  const editing = draft !== null;
  const input = draft ? { baseVersion: view!.active.version, weights: draft.weights, gradeBands: draft.gradeBands, focusProjects: projects.split(/\r?\n/).map(item => item.trim()).filter(Boolean) } : null;
  const parsed = valueModelCreateSchema.safeParse(input);
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (parsed.success && !busy) void change(() => api('/api/value-models', { method: 'POST', body: parsed.data }));
  };
  if (!view || !model) return error ? <div className="info"><p role="alert">{error}</p><button className="btn" type="button" disabled={busy} onClick={() => void load()}>重新加载</button></div> : <div className="viz-empty" aria-busy="true">加载中</div>;
  const active = model.version === view.active.version;
  const weightTotal = Object.values(model.weights).reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0);
  const issue = parsed.error?.issues[0]?.path[0];
  const validation = issue === 'weights' ? '权重须为 0–100 的整数，合计 100' : issue === 'gradeBands' ? '等级线须为 0.1–10 的数值（最多 1 位小数），且 A > B > C' : '重点项目最多 30 项，每项 1–80 字且不可重复';
  const ranges = {
    A: `≥ ${points10(model.gradeBands.A)}`,
    B: `${points10(model.gradeBands.B)}–${points10(model.gradeBands.A - 1)}`,
    C: `${points10(model.gradeBands.C)}–${points10(model.gradeBands.B - 1)}`,
    D: Number.isFinite(model.gradeBands.C) ? `< ${points10(model.gradeBands.C)}` : '待填写',
  };

  return <><form className="value-model-page" onSubmit={save}>
    <div className="toolbar">
      {editing ? <span className="muted">权重合计 {weightTotal} / 100</span> : view.versions.length > 1 ? <select className="input model-version" aria-label="模型版本" disabled={busy} value={selected} onChange={event => setSelected(event.target.value)}>{view.versions.map(item => <option key={item.version} value={item.version}>{item.version}</option>)}</select> : <span />}
      <div className="row-actions">
        {!editing && <button className="btn" type="button" disabled={busy} aria-expanded={pricing} onClick={()=>setPricing(value=>!value)}>价目版本</button>}
        {!editing && active && view.canManage && <button className="btn" type="button" disabled={busy} onClick={() => setReassessing(value => !value)}>按日期重评</button>}
        {editing ? <><button className="btn" type="button" disabled={busy} onClick={() => { setDraft(null); setError(null); }}>取消</button><button className="btn primary" type="submit" disabled={busy || !parsed.success}>{busy ? '保存中' : '保存并生效'}</button></>
          : view.canManage && (active ? <button className="btn" type="button" disabled={busy} onClick={() => { setDraft(model); setBandText({ A: points10(model.gradeBands.A), B: points10(model.gradeBands.B), C: points10(model.gradeBands.C) }); setProjects(model.focusProjects.join('\n')); setError(null); }}>编辑模型</button>
            : <button className="btn primary" type="button" disabled={busy} onClick={() => void change(() => api(`/api/value-models/${model.version}/activate`, { method: 'POST', body: { baseVersion: view.active.version } }))}>启用此版本</button>)}
      </div>
    </div>
    {error && <div className="info"><span role="alert">{error}</span> <button className="btn" type="button" disabled={busy} onClick={() => void load()}>重新加载</button></div>}
    {editing && !parsed.success && <div className="field-error" role="status">{validation}</div>}
    <div className="grid-73">
      <section className="panel">
        <div className="panel-head"><h3>评估维度</h3><span className="bd blue">{model.version} · {active ? '生效中' : '历史版本'}</span></div>
        <div className="panel-body weights">{DIMENSIONS.map(([key, name, description]) => <div className="row" key={key}>
          <div><div className="cell-title">{name}</div><div className="cell-sub">{description}</div></div>
          <div className="prog"><i style={{ width: `${progress(model.weights[key])}%` }} /></div>
          {editing ? <input className="input model-number" type="number" aria-label={`${name}权重`} min="0" max="100" step="1" disabled={busy} value={Number.isNaN(model.weights[key]) ? '' : model.weights[key]} onChange={event => setDraft({ ...model, weights: { ...model.weights, [key]: event.target.valueAsNumber } })} /> : <b>{model.weights[key]}%</b>}
        </div>)}</div>
      </section>
      <div className="stack">
        <section className="panel">
          <div className="panel-head"><h3>等级（满分 10 分）</h3></div>
          <div className="panel-body kv">{GRADES.map(([grade, description]) => <div className="model-grade-row" key={grade}>
            <span className={`grade ${grade}`}>{grade}</span><span>{description}</span>
            {editing && grade !== 'D' ? <input className="input model-number" type="text" inputMode="decimal" aria-label={`${grade} 级最低分`} disabled={busy} value={bandText[grade]} onChange={event => {
              const raw = event.target.value;
              setBandText(current => ({ ...current, [grade]: raw }));
              setDraft({ ...model, gradeBands: { ...model.gradeBands, [grade]: parseBand10(raw) } });
            }} /> : <b>{ranges[grade]}</b>}
          </div>)}</div>
        </section>
        <section className="panel">
          <div className="panel-head"><h3>重点项目</h3><span className="muted">计入战略契合</span></div>
          <div className="panel-body">{editing ? <textarea className="input model-projects" aria-label="重点项目，一行一个" rows={4} disabled={busy} value={projects} onChange={event => setProjects(event.target.value)} /> : <div className="chips">{model.focusProjects.length ? model.focusProjects.map(project => <span className="chip" key={project}>{project}</span>) : <span className="muted">尚未设置重点项目</span>}</div>}</div>
        </section>
      </div>
    </div>
    <div className="info">计分与金额规则：单任务按五维加权评分（满分 10 分），个人日度与月度总分按已完成非私人工作任务求和（「个人与行政」单列不计总分）。任务能关联合同、商机金额或可计算节省成本时显示金额；每次评估记录模型版本，管理者复核修改后留痕。</div>
  </form>{reassessing && !editing && <ReassessmentsPanel version={view.active.version} />}{pricing&&!editing&&<PriceBooksPanel/>}</>;
}
