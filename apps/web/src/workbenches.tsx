import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import type {
  ConnectivityStage,
  CustomWorkbenchPreset,
  TokenFidelity,
  WorkbenchCategory,
  WorkbenchItemView,
  WorkbenchRegion,
  WorkbenchTestResult,
} from '../../../packages/contracts/src/workbenches.js';
import { api, ApiError } from './api.js';
import { can, hasRole, useAuth } from './auth.js';
import { shanghaiTime, tokens } from './format.js';
import { LlmSettingsPanel } from './llm-settings.js';
import { canAccessRoute } from './routes.js';
import { ValueModelsPage } from './value-models.js';

interface WorkbenchListResponse {
  items: WorkbenchItemView[];
  pipeline: ConnectivityStage[];
  canTestLocal: boolean;
}

interface WorkbenchFormState {
  key: string;
  name: string;
  vendor: string;
  region: WorkbenchRegion;
  category: WorkbenchCategory;
  color: string;
  preset: CustomWorkbenchPreset;
  logPathsText: string;
  fileExtensionsText: string;
  modelsText: string;
  docsUrl: string;
  changelogUrl: string;
  updateMechanism: string;
  connectivityPrinciple: string;
  enabled: boolean;
}

const EMPTY_FORM: WorkbenchFormState = {
  key: '',
  name: '',
  vendor: '',
  region: 'global',
  category: 'cli',
  color: '#4f46e5',
  preset: 'jsonl_generic',
  logPathsText: '~/.my-ai-tool/sessions',
  fileExtensionsText: '.jsonl, .json',
  modelsText: '',
  docsUrl: '',
  changelogUrl: '',
  updateMechanism: '',
  connectivityPrinciple: '',
  enabled: true,
};

const CATEGORY_LABEL: Record<WorkbenchCategory, string> = {
  cli: 'CLI 代理',
  ide: 'AI IDE',
  desktop: '桌面工作台',
  extension: 'IDE 插件',
};

const FIDELITY_LABEL: Record<TokenFidelity, { label: string; tone: string }> = {
  exact: { label: '精确 Token', tone: 'green' },
  session_total: { label: '会话总量', tone: 'blue' },
  estimated: { label: '估算/网关补齐', tone: 'amber' },
};

const PRESET_LABEL: Record<CustomWorkbenchPreset, string> = {
  jsonl_generic: 'JSONL 流式会话日志（按行解析 usage/tokens）',
  json_chat: 'JSON 会话文件（解析 messages[] / usage）',
  sqlite_generic: 'SQLite 本地库（只读 sessions / ItemTable）',
};

function formFromItem(item: WorkbenchItemView): WorkbenchFormState {
  return {
    key: item.key,
    name: item.name,
    vendor: item.vendor,
    region: item.region,
    category: item.category,
    color: item.color,
    preset: item.preset ?? 'jsonl_generic',
    logPathsText: item.logPaths.join('\n'),
    fileExtensionsText: (item.fileExtensions ?? ['.jsonl', '.json']).join(', '),
    modelsText: item.models.join(', '),
    docsUrl: item.docsUrl,
    changelogUrl: item.changelogUrl,
    updateMechanism: item.updateMechanism,
    connectivityPrinciple: item.connectivityPrinciple,
    enabled: item.enabled,
  };
}

function splitList(raw: string): string[] {
  return raw.split(/[\n,，;；]+/).map(item => item.trim()).filter(Boolean);
}

/** 管理员后台“AI工作台”设置页：整合 AI 工作台清单、总结模型与价值模型页卡。 */
export function WorkbenchesPage() {
  const { me } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const canViewWorkbenches = canAccessRoute(me, 'admin_sources');
  const canViewModel = canAccessRoute(me, 'team_or_model_admin');
  const canManageLlm = hasRole(me, 'system_admin') || can(me, 'boss.model.manage');
  const showTabs = (canViewWorkbenches && canViewModel) || (canManageLlm && (canViewWorkbenches || canViewModel));
  const requestedTab = searchParams.get('tab');
  const activeTab: 'workbenches' | 'llm' | 'model' = requestedTab === 'llm' && canManageLlm
    ? 'llm'
    : !canViewWorkbenches && canViewModel
      ? 'model'
      : canViewModel && requestedTab === 'model'
        ? 'model'
        : 'workbenches';

  const switchTab = (next: 'workbenches' | 'llm' | 'model') => {
    const params = new URLSearchParams(searchParams);
    if (next === 'workbenches') params.delete('tab');
    else params.set('tab', next);
    setSearchParams(params);
  };

  return (
    <>
      {showTabs && (
        <div className="dash-tabs" role="tablist" aria-label="AI工作台视图">
          {canViewWorkbenches && (
            <button
              type="button"
              role="tab"
              id="wb-tab-workbenches"
              aria-selected={activeTab === 'workbenches'}
              aria-controls="wb-panel-workbenches"
              className={activeTab === 'workbenches' ? 'on' : ''}
              onClick={() => switchTab('workbenches')}
            >
              AI工作台
            </button>
          )}
          {canManageLlm && (
            <button
              type="button"
              role="tab"
              id="wb-tab-llm"
              aria-selected={activeTab === 'llm'}
              aria-controls="wb-panel-llm"
              className={activeTab === 'llm' ? 'on' : ''}
              onClick={() => switchTab('llm')}
            >
              总结模型
            </button>
          )}
          {canViewModel && (
            <button
              type="button"
              role="tab"
              id="wb-tab-model"
              aria-selected={activeTab === 'model'}
              aria-controls="wb-panel-model"
              className={activeTab === 'model' ? 'on' : ''}
              onClick={() => switchTab('model')}
            >
              价值模型
            </button>
          )}
        </div>
      )}
      {activeTab === 'llm' ? (
        <div role={showTabs ? 'tabpanel' : undefined} id={showTabs ? 'wb-panel-llm' : undefined} aria-labelledby={showTabs ? 'wb-tab-llm' : undefined}>
          <LlmSettingsPanel />
        </div>
      ) : activeTab === 'model' ? (
        <div role={showTabs ? 'tabpanel' : undefined} id={showTabs ? 'wb-panel-model' : undefined} aria-labelledby={showTabs ? 'wb-tab-model' : undefined}>
          <ValueModelsPage />
        </div>
      ) : (
        <div role={showTabs ? 'tabpanel' : undefined} id={showTabs ? 'wb-panel-workbenches' : undefined} aria-labelledby={showTabs ? 'wb-tab-workbenches' : undefined}>
          <WorkbenchesCatalog />
        </div>
      )}
    </>
  );
}

/** Top 20 + 自定义 AI 工具、官方文档与更新机制、联通原理、实时日志获取测试及新增工具。 */
function WorkbenchesCatalog() {
  const [data, setData] = useState<WorkbenchListResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [filter, setFilter] = useState<'all' | 'global' | 'cn' | 'custom' | 'active'>('all');
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [testing, setTesting] = useState<Record<string, boolean>>({});
  const [testResults, setTestResults] = useState<Record<string, WorkbenchTestResult>>({});
  const [formMode, setFormMode] = useState<'closed' | 'create' | 'edit'>('closed');
  const [form, setForm] = useState<WorkbenchFormState>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const next = await api<WorkbenchListResponse>('/api/workbenches');
      setData(next);
      setError(null);
    } catch (problem) {
      setError(problem instanceof ApiError && problem.status === 403
        ? '需要系统管理员或接入管理权限才能查看 AI 工作台设置'
        : 'AI 工作台配置加载失败，请稍后重试');
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const items = useMemo(() => data?.items ?? [], [data]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter(item => {
      if (filter === 'global' && item.region !== 'global') return false;
      if (filter === 'cn' && item.region !== 'cn') return false;
      if (filter === 'custom' && item.builtin) return false;
      if (filter === 'active' && item.orgStats.tokens30d <= 0 && item.orgStats.sessions30d <= 0) return false;
      if (!q) return true;
      return `${item.name} ${item.key} ${item.vendor} ${item.models.join(' ')} ${item.pathHint}`.toLowerCase().includes(q);
    });
  }, [items, filter, query]);

  const builtinCount = items.filter(item => item.builtin).length;
  const customCount = items.filter(item => !item.builtin).length;
  const cnCount = items.filter(item => item.region === 'cn').length;
  const globalCount = items.filter(item => item.region === 'global').length;
  const activeCount = items.filter(item => item.orgStats.sessions30d > 0 || item.orgStats.tokens30d > 0).length;

  async function runTest(item: WorkbenchItemView) {
    setTesting(prev => ({ ...prev, [item.key]: true }));
    setNotice(null);
    try {
      const result = await api<WorkbenchTestResult>(`/api/workbenches/${encodeURIComponent(item.key)}/test`, { method: 'POST' });
      setTestResults(prev => ({ ...prev, [item.key]: result }));
      setExpanded(prev => ({ ...prev, [item.key]: true }));
    } catch (problem) {
      const code = problem instanceof ApiError ? problem.code : '';
      const message = code === 'LOCAL_COLLECTOR_NOT_CONFIGURED'
        ? '当前服务端未开启本机采集探测（生产环境请通过员工端 boss-collector scan 测试）'
        : code === 'RATE_LIMITED'
          ? '测试过于频繁，请稍后再试'
          : '日志获取测试失败，请稍后重试';
      setTestResults(prev => ({
        ...prev,
        [item.key]: {
          key: item.key, name: item.name, status: 'error', matchedPaths: [],
          discoveredGroups: 0, parsedSessions: 0, usageRows: 0, totalTokens: 0, parseErrors: 0,
          models: [], projects: [], latestActivityAt: null, elapsedMs: 0, message,
        },
      }));
    } finally {
      setTesting(prev => ({ ...prev, [item.key]: false }));
    }
  }

  function openCreate() {
    setForm(EMPTY_FORM);
    setFormMode('create');
    setNotice(null);
  }

  function openEdit(item: WorkbenchItemView) {
    setForm(formFromItem(item));
    setFormMode('edit');
    setNotice(null);
  }

  async function submitForm(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setNotice(null);
    const logPaths = form.logPathsText.split('\n').map(line => line.trim()).filter(Boolean);
    const fileExtensions = splitList(form.fileExtensionsText);
    const models = splitList(form.modelsText);
    try {
      if (formMode === 'create') {
        await api('/api/workbenches', {
          method: 'POST',
          body: {
            key: form.key.trim().toLowerCase(),
            name: form.name.trim(),
            vendor: form.vendor.trim(),
            region: form.region,
            category: form.category,
            color: form.color,
            preset: form.preset,
            logPaths,
            fileExtensions: fileExtensions.length ? fileExtensions : ['.jsonl', '.json'],
            models,
            docsUrl: form.docsUrl.trim(),
            changelogUrl: form.changelogUrl.trim(),
            updateMechanism: form.updateMechanism.trim(),
            connectivityPrinciple: form.connectivityPrinciple.trim(),
            enabled: form.enabled,
          },
        });
        setNotice({ kind: 'ok', text: `已新增自定义 AI 工具「${form.name.trim()}」，设备心跳后自动下发采集，可直接点击「测试日志获取」验证。` });
      } else {
        await api(`/api/workbenches/${encodeURIComponent(form.key)}`, {
          method: 'PATCH',
          body: {
            name: form.name.trim(),
            vendor: form.vendor.trim(),
            region: form.region,
            category: form.category,
            color: form.color,
            preset: form.preset,
            logPaths,
            fileExtensions: fileExtensions.length ? fileExtensions : ['.jsonl', '.json'],
            models,
            docsUrl: form.docsUrl.trim(),
            changelogUrl: form.changelogUrl.trim(),
            updateMechanism: form.updateMechanism.trim(),
            connectivityPrinciple: form.connectivityPrinciple.trim(),
            enabled: form.enabled,
          },
        });
        setNotice({ kind: 'ok', text: `已更新自定义 AI 工具「${form.name.trim()}」。` });
      }
      setFormMode('closed');
      await load();
    } catch (problem) {
      const code = problem instanceof ApiError ? problem.code : '';
      const detail = problem instanceof ApiError && Array.isArray(problem.details)
        ? (problem.details[0] as { message?: string } | undefined)?.message
        : undefined;
      setNotice({
        kind: 'error',
        text: code === 'SOURCE_CONFLICT'
          ? '该工具标识已存在，请更换标识'
          : detail || '保存失败：请检查工具标识、~/ 日志路径及 HTTPS 文档地址格式',
      });
    } finally {
      setSaving(false);
    }
  }

  async function toggleCustomEnabled(item: WorkbenchItemView) {
    setNotice(null);
    try {
      await api(`/api/workbenches/${encodeURIComponent(item.key)}`, {
        method: 'PATCH',
        body: { enabled: !item.enabled },
      });
      setNotice({ kind: 'ok', text: `已${item.enabled ? '停用' : '启用'}「${item.name}」。` });
      await load();
    } catch {
      setNotice({ kind: 'error', text: '切换状态失败，请稍后重试' });
    }
  }

  async function removeCustom(item: WorkbenchItemView) {
    if (!window.confirm(`确认删除自定义 AI 工具「${item.name}」（${item.key}）？已入库的历史用量仍会保留。`)) return;
    setNotice(null);
    try {
      await api(`/api/workbenches/${encodeURIComponent(item.key)}`, { method: 'DELETE' });
      setNotice({ kind: 'ok', text: `已删除自定义 AI 工具「${item.name}」。` });
      await load();
    } catch {
      setNotice({ kind: 'error', text: '删除失败，请稍后重试' });
    }
  }

  if (error) return <div className="info form-error" role="alert">{error}</div>;
  if (!data) return <div className="viz-empty" aria-busy="true">加载中</div>;

  return (
    <>
      <div className="metrics">
        <div className="metric">
          <span>已支持 AI 工作台</span>
          <strong>{items.length}</strong>
          <small>内置 Top {builtinCount} · 自定义 {customCount}</small>
        </div>
        <div className="metric">
          <span>国内外生态覆盖</span>
          <strong>{globalCount} / {cnCount}</strong>
          <small>国际 {globalCount} 款 · 国内 {cnCount} 款</small>
        </div>
        <div className="metric">
          <span>近 30 天有数据</span>
          <strong>{activeCount}</strong>
          <small>已稳定上报至团队台账</small>
        </div>
        <div className="metric">
          <span>本机日志探测</span>
          <strong style={{ fontSize: 18, padding: '5px 0' }}>
            {data.canTestLocal ? <span className="bd green" style={{ fontSize: 13 }}>可实时测试</span> : <span className="bd gray" style={{ fontSize: 13 }}>仅本机可用</span>}
          </strong>
          <small>{data.canTestLocal ? '只读扫描验证，不上传数据' : '远端部署请在客户端运行 scan'}</small>
        </div>
      </div>

      <section className="panel">
        <div className="panel-head">
          <div>
            <h3>自动采集原理、联通逻辑与官方更新适配机制</h3>
            <p className="muted" style={{ margin: '4px 0 0' }}>
              所有工作台统一遵循「本机只读探测 → 隐私与项目过滤 → 设备令牌幂等上报 → 格式演进自愈」闭环
            </p>
          </div>
          <span className="bd blue">Top 20 内置 + 可扩展注册表</span>
        </div>
        <div className="panel-body" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
          {data.pipeline.map(stage => (
            <div key={stage.step} style={{ border: '1px solid var(--line)', borderRadius: 10, padding: 14, background: 'var(--bg-subtle, #fafbfe)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                <span className="bd blue" style={{ fontFamily: 'monospace' }}>{stage.step}</span>
                <b style={{ fontSize: 14 }}>{stage.title}</b>
              </div>
              <p style={{ margin: '0 0 6px', fontSize: 13, color: 'var(--ink)' }}>{stage.summary}</p>
              <p className="muted" style={{ margin: 0, fontSize: 12, lineHeight: 1.55 }}>{stage.detail}</p>
            </div>
          ))}
        </div>
      </section>

      {notice && (
        <div className={`info ${notice.kind === 'error' ? 'form-error' : ''}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
          {notice.text}
        </div>
      )}

      {formMode !== 'closed' && (
        <section className="panel" aria-label={formMode === 'create' ? '新增自定义 AI 工具' : '编辑自定义 AI 工具'}>
          <div className="panel-head">
            <h3>{formMode === 'create' ? '新增自定义 AI 工作台 / 工具' : `编辑自定义 AI 工具：${form.name}`}</h3>
            <button className="btn sm" type="button" onClick={() => setFormMode('closed')}>收起</button>
          </div>
          <form className="panel-body" onSubmit={event => void submitForm(event)} style={{ display: 'grid', gap: 14 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
              <label style={{ display: 'grid', gap: 6 }}>
                <span className="muted">工具标识（小写字母/数字/下划线）*</span>
                <input
                  className="input"
                  required
                  disabled={formMode === 'edit' || saving}
                  placeholder="如 kiro_ide / internal_agent"
                  value={form.key}
                  onChange={event => setForm(prev => ({ ...prev, key: event.target.value }))}
                />
              </label>
              <label style={{ display: 'grid', gap: 6 }}>
                <span className="muted">显示名称 *</span>
                <input
                  className="input"
                  required
                  disabled={saving}
                  placeholder="如 AWS Kiro"
                  value={form.name}
                  onChange={event => setForm(prev => ({ ...prev, name: event.target.value }))}
                />
              </label>
              <label style={{ display: 'grid', gap: 6 }}>
                <span className="muted">厂商 / 组织 *</span>
                <input
                  className="input"
                  required
                  disabled={saving}
                  placeholder="如 AWS / 内部研发平台"
                  value={form.vendor}
                  onChange={event => setForm(prev => ({ ...prev, vendor: event.target.value }))}
                />
              </label>
              <label style={{ display: 'grid', gap: 6 }}>
                <span className="muted">区域归属</span>
                <select className="input" disabled={saving} value={form.region} onChange={event => setForm(prev => ({ ...prev, region: event.target.value as WorkbenchRegion }))}>
                  <option value="global">国际</option>
                  <option value="cn">国内</option>
                </select>
              </label>
              <label style={{ display: 'grid', gap: 6 }}>
                <span className="muted">工具形态</span>
                <select className="input" disabled={saving} value={form.category} onChange={event => setForm(prev => ({ ...prev, category: event.target.value as WorkbenchCategory }))}>
                  <option value="cli">CLI 代理</option>
                  <option value="ide">AI IDE</option>
                  <option value="desktop">桌面工作台</option>
                  <option value="extension">IDE 插件</option>
                </select>
              </label>
              <label style={{ display: 'grid', gap: 6 }}>
                <span className="muted">日志解析预设</span>
                <select className="input" disabled={saving} value={form.preset} onChange={event => setForm(prev => ({ ...prev, preset: event.target.value as CustomWorkbenchPreset }))}>
                  {(Object.keys(PRESET_LABEL) as CustomWorkbenchPreset[]).map(preset => (
                    <option key={preset} value={preset}>{PRESET_LABEL[preset]}</option>
                  ))}
                </select>
              </label>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 1fr', gap: 12 }}>
              <label style={{ display: 'grid', gap: 6 }}>
                <span className="muted">本机日志路径（每行一条，必须以 ~/ 开头，禁止 .. 或凭据目录）*</span>
                <textarea
                  className="input"
                  rows={3}
                  required
                  disabled={saving}
                  placeholder={'~/.kiro/sessions\n~/.kiro/logs'}
                  value={form.logPathsText}
                  onChange={event => setForm(prev => ({ ...prev, logPathsText: event.target.value }))}
                />
              </label>
              <label style={{ display: 'grid', gap: 6 }}>
                <span className="muted">匹配扩展名（逗号分隔）</span>
                <input
                  className="input"
                  disabled={saving}
                  placeholder=".jsonl, .json"
                  value={form.fileExtensionsText}
                  onChange={event => setForm(prev => ({ ...prev, fileExtensionsText: event.target.value }))}
                />
                <span className="muted" style={{ fontSize: 12 }}>SQLite 预设可填 .db, .vscdb</span>
              </label>
              <label style={{ display: 'grid', gap: 6 }}>
                <span className="muted">常用模型（逗号分隔）</span>
                <input
                  className="input"
                  disabled={saving}
                  placeholder="Claude, DeepSeek, GPT"
                  value={form.modelsText}
                  onChange={event => setForm(prev => ({ ...prev, modelsText: event.target.value }))}
                />
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                  <input type="color" value={form.color} onChange={event => setForm(prev => ({ ...prev, color: event.target.value }))} />
                  <span>图表标识色</span>
                </label>
              </label>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <label style={{ display: 'grid', gap: 6 }}>
                <span className="muted">官方文档链接（HTTPS）</span>
                <input
                  className="input"
                  type="url"
                  disabled={saving}
                  placeholder="https://docs.example.com"
                  value={form.docsUrl}
                  onChange={event => setForm(prev => ({ ...prev, docsUrl: event.target.value }))}
                />
              </label>
              <label style={{ display: 'grid', gap: 6 }}>
                <span className="muted">官方更新日志 / Changelog（HTTPS）</span>
                <input
                  className="input"
                  type="url"
                  disabled={saving}
                  placeholder="https://github.com/org/repo/releases"
                  value={form.changelogUrl}
                  onChange={event => setForm(prev => ({ ...prev, changelogUrl: event.target.value }))}
                />
              </label>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <label style={{ display: 'grid', gap: 6 }}>
                <span className="muted">官方更新适配机制说明</span>
                <textarea
                  className="input"
                  rows={2}
                  disabled={saving}
                  placeholder="说明上游版本升级时如何跟踪日志字段变化与回退策略"
                  value={form.updateMechanism}
                  onChange={event => setForm(prev => ({ ...prev, updateMechanism: event.target.value }))}
                />
              </label>
              <label style={{ display: 'grid', gap: 6 }}>
                <span className="muted">采集原理与联通逻辑说明</span>
                <textarea
                  className="input"
                  rows={2}
                  disabled={saving}
                  placeholder="说明本机目录扫描、Token 字段提取及上报链路"
                  value={form.connectivityPrinciple}
                  onChange={event => setForm(prev => ({ ...prev, connectivityPrinciple: event.target.value }))}
                />
              </label>
            </div>

            <div className="form-actions" style={{ justifyContent: 'space-between' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={form.enabled}
                  disabled={saving}
                  onChange={event => setForm(prev => ({ ...prev, enabled: event.target.checked }))}
                />
                <span>保存后立即启用并随设备心跳下发采集</span>
              </label>
              <div className="row-actions">
                <button className="btn" type="button" disabled={saving} onClick={() => setFormMode('closed')}>取消</button>
                <button className="btn primary" type="submit" disabled={saving}>{saving ? '保存中…' : formMode === 'create' ? '保存并启用' : '保存修改'}</button>
              </div>
            </div>
          </form>
        </section>
      )}

      <section className="panel">
        <div className="panel-head" style={{ flexWrap: 'wrap', gap: 12 }}>
          <div>
            <h3>支持的 AI 工作台与客户端清单</h3>
            <p className="muted" style={{ margin: '4px 0 0' }}>
              查看官方文档、更新适配机制与本机联通逻辑，支持逐项实时测试日志获取并随时新增工具
            </p>
          </div>
          <div className="top-actions" style={{ flexWrap: 'wrap' }}>
            <input
              className="input"
              aria-label="搜索 AI 工作台"
              placeholder="搜索名称、厂商或模型…"
              value={query}
              onChange={event => setQuery(event.target.value)}
              style={{ width: 210 }}
            />
            <button className="btn primary" type="button" onClick={openCreate}>+ 新增 AI 工具</button>
          </div>
        </div>

        <div className="panel-body" style={{ paddingBottom: 12 }}>
          <div className="chips">
            {([
              ['all', `全部 (${items.length})`],
              ['global', `国际 (${globalCount})`],
              ['cn', `国内 (${cnCount})`],
              ['active', `近 30 天活跃 (${activeCount})`],
              ['custom', `自定义 (${customCount})`],
            ] as const).map(([key, label]) => (
              <button key={key} type="button" className={`chip ${filter === key ? 'on' : ''}`} onClick={() => setFilter(key)}>
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>工作台 / 厂商</th>
                <th>形态与口径</th>
                <th>默认本机日志路径</th>
                <th className="r">近 30 天数据</th>
                <th>官方文档与更新</th>
                <th className="r">联通测试与管理</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 && (
                <tr><td colSpan={6} className="muted" style={{ textAlign: 'center', padding: 24 }}>没有匹配的 AI 工作台</td></tr>
              )}
              {filtered.map(item => {
                const isExpanded = Boolean(expanded[item.key]);
                const probe = testResults[item.key];
                const isTesting = Boolean(testing[item.key]);
                const fidelity = FIDELITY_LABEL[item.tokenFidelity];
                return [
                  <tr key={item.key}>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <span style={{ width: 10, height: 10, borderRadius: 3, background: item.color, flexShrink: 0 }} />
                        <div>
                          <div className="cell-title" style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <span>{item.name}</span>
                            <span className={`bd ${item.region === 'cn' ? 'green' : 'blue'}`}>{item.region === 'cn' ? '国内' : '国际'}</span>
                            {item.builtin ? <span className="bd gray">内置</span> : <span className="bd purple">自定义</span>}
                            {!item.enabled && <span className="bd amber">已停用</span>}
                          </div>
                          <div className="cell-sub">{item.vendor} · <code>{item.key}</code></div>
                        </div>
                      </div>
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 4 }}>
                        <span className="bd gray">{CATEGORY_LABEL[item.category]}</span>
                        <span className="bd gray">{item.protocol.toUpperCase()}</span>
                        <span className={`bd ${fidelity.tone}`}>{fidelity.label}</span>
                      </div>
                      <div className="cell-sub">{item.models.length ? item.models.slice(0, 3).join(' / ') : '通用模型'}</div>
                    </td>
                    <td>
                      <code style={{ fontSize: 12, wordBreak: 'break-all' }}>{item.pathHint || '—'}</code>
                    </td>
                    <td className="r">
                      <div style={{ fontWeight: 600 }}>{item.orgStats.tokens30d > 0 ? tokens(item.orgStats.tokens30d) : '—'}</div>
                      <div className="cell-sub">
                        {item.orgStats.sessions30d > 0
                          ? `${item.orgStats.sessions30d} 会话${item.orgStats.lastActivityAt ? ` · ${shanghaiTime(item.orgStats.lastActivityAt)}` : ''}`
                          : '暂无上报'}
                      </div>
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', fontSize: 13 }}>
                        {item.docsUrl ? <a className="link" href={item.docsUrl} target="_blank" rel="noopener noreferrer">官方文档 ↗</a> : <span className="muted">无文档</span>}
                        {item.changelogUrl ? <a className="link" href={item.changelogUrl} target="_blank" rel="noopener noreferrer">更新日志 ↗</a> : null}
                      </div>
                    </td>
                    <td className="r">
                      <div className="row-actions" style={{ justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                        <button
                          className="btn sm primary"
                          type="button"
                          disabled={isTesting || !data.canTestLocal}
                          title={!data.canTestLocal ? '当前环境未启用本机采集探测' : undefined}
                          onClick={() => void runTest(item)}
                        >
                          {isTesting ? '探测中…' : '测试日志获取'}
                        </button>
                        <button
                          className="btn sm"
                          type="button"
                          aria-expanded={isExpanded}
                          onClick={() => setExpanded(prev => ({ ...prev, [item.key]: !prev[item.key] }))}
                        >
                          {isExpanded ? '收起原理' : '原理与更新'}
                        </button>
                        {!item.builtin && (
                          <>
                            <button className="btn sm" type="button" onClick={() => openEdit(item)}>编辑</button>
                            <button className="btn sm" type="button" onClick={() => void toggleCustomEnabled(item)}>{item.enabled ? '停用' : '启用'}</button>
                            <button className="btn sm" type="button" onClick={() => void removeCustom(item)}>删除</button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>,
                  (isExpanded || probe) && (
                    <tr key={`${item.key}-detail`}>
                      <td colSpan={6} style={{ background: 'var(--bg-subtle, #f8fafc)', padding: '14px 18px' }}>
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 14 }}>
                          <div>
                            <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>采集原理与联通逻辑</div>
                            <div style={{ fontSize: 13, lineHeight: 1.6 }}>{item.connectivityPrinciple}</div>
                          </div>
                          <div>
                            <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>官方更新与格式演进适配机制</div>
                            <div style={{ fontSize: 13, lineHeight: 1.6 }}>{item.updateMechanism}</div>
                          </div>
                          <div>
                            <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>扫描路径清单</div>
                            <ul style={{ margin: 0, paddingLeft: 16, fontSize: 12, lineHeight: 1.6 }}>
                              {item.logPaths.map(path => <li key={path}><code>{path}</code></li>)}
                            </ul>
                          </div>
                        </div>

                        {probe && (
                          <div
                            role="status"
                            style={{
                              marginTop: 12,
                              padding: 12,
                              borderRadius: 8,
                              border: `1px solid ${probe.status === 'ok' ? '#86efac' : probe.status === 'error' ? '#fca5a5' : '#cbd5e1'}`,
                              background: probe.status === 'ok' ? '#f0fdf4' : probe.status === 'error' ? '#fef2f2' : '#ffffff',
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 6 }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                <span className={`bd ${probe.status === 'ok' ? 'green' : probe.status === 'error' ? 'amber' : 'gray'}`}>
                                  {probe.status === 'ok' ? '日志获取成功' : probe.status === 'not_found' ? '未发现日志' : probe.status === 'empty' ? '无有效用量' : '探测异常'}
                                </span>
                                <b style={{ fontSize: 13 }}>{probe.message}</b>
                              </div>
                              <span className="muted" style={{ fontSize: 12 }}>耗时 {probe.elapsedMs}ms</span>
                            </div>
                            <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 12, color: 'var(--ink)' }}>
                              <span>命中文件组：<b>{probe.discoveredGroups}</b></span>
                              <span>解析会话：<b>{probe.parsedSessions}</b></span>
                              <span>小时用量行：<b>{probe.usageRows}</b></span>
                              <span>Token 总计：<b>{tokens(probe.totalTokens)}</b></span>
                              <span>解析异常：<b>{probe.parseErrors}</b></span>
                              {probe.latestActivityAt && <span>最近活跃：<b>{shanghaiTime(probe.latestActivityAt)}</b></span>}
                            </div>
                            {probe.models.length > 0 && (
                              <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
                                识别模型：{probe.models.join(' · ')}
                                {probe.projects.length > 0 ? ` ｜ 识别项目：${probe.projects.join('、')}` : ''}
                              </div>
                            )}
                            {probe.matchedPaths.length > 0 && (
                              <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                                命中样例路径：{probe.matchedPaths.slice(0, 3).join(' ； ')}
                              </div>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  ),
                ];
              })}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
