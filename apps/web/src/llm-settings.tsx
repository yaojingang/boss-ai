import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  isValidLlmBaseUrl,
  sameLlmEndpoint,
  type LlmSettingsView,
  type LlmTestResult,
} from '../../../packages/contracts/src/llm-settings.js';
import { api, ApiError } from './api.js';
import { shanghaiTime } from './format.js';

interface FormState {
  enabled: boolean;
  baseUrl: string;
  model: string;
  apiKey: string;
  clearApiKey: boolean;
  timeoutMs: number;
  dailyCallLimit: number;
  collectorSummarizeEnabled: boolean;
}

function formFromView(view: LlmSettingsView): FormState {
  return {
    enabled: view.enabled,
    baseUrl: view.baseUrl,
    model: view.model,
    apiKey: '',
    clearApiKey: false,
    timeoutMs: view.timeoutMs,
    dailyCallLimit: view.dailyCallLimit,
    collectorSummarizeEnabled: view.collectorSummarizeEnabled,
  };
}

const SOURCE_BADGE: Record<LlmSettingsView['activeSource'], { label: string; tone: string }> = {
  org: { label: '组织配置生效中', tone: 'green' },
  env: { label: '环境变量生效中', tone: 'blue' },
  none: { label: '未配置（规则模式）', tone: 'gray' },
};

/** 组织级总结模型配置页：统一配置 OpenAI 兼容模型，赋能采集器逐条总结与日报评估。 */
export function LlmSettingsPanel() {
  const [view, setView] = useState<LlmSettingsView | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [testResult, setTestResult] = useState<LlmTestResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [regenerating, setRegenerating] = useState(false);

  const load = useCallback(async () => {
    try {
      const next = await api<LlmSettingsView>('/api/llm-settings');
      setView(next);
      setForm(formFromView(next));
      setError(null);
    } catch (problem) {
      setError(problem instanceof ApiError && problem.status === 403
        ? '无权查看团队总结模型配置'
        : '总结模型配置加载失败，请稍后重试');
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  if (!view || !form) {
    return error
      ? <div className="info form-error" role="alert">{error}</div>
      : <div className="viz-empty" aria-busy="true">加载中</div>;
  }

  const badge = SOURCE_BADGE[view.activeSource];
  const effectiveModel = view.activeSource === 'org' ? view.model : view.activeSource === 'env' ? (view.envModel ?? '环境变量模型') : '未设置';
  const canReuseKey = view.hasApiKey && !form.clearApiKey && sameLlmEndpoint(form.baseUrl, view.baseUrl);
  const hasEffectiveKey = Boolean(form.apiKey.trim()) || canReuseKey;
  const needsReplacement = view.hasApiKey && !form.clearApiKey && !hasEffectiveKey;
  const baseUrlInvalid = Boolean(form.baseUrl.trim()) && !isValidLlmBaseUrl(form.baseUrl.trim());
  const formInvalid = needsReplacement || (form.enabled && (!form.baseUrl.trim() || baseUrlInvalid || !form.model.trim() || !hasEffectiveKey));
  const testDisabled = testing || saving || form.clearApiKey || needsReplacement || baseUrlInvalid
    || (Boolean(form.apiKey.trim()) && !form.baseUrl.trim());

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!view || !form || !view.canManage || saving || formInvalid) return;
    setSaving(true);
    setNotice(null);
    try {
      const updated = await api<LlmSettingsView>('/api/llm-settings', {
        method: 'PUT',
        body: {
          enabled: form.enabled,
          baseUrl: form.baseUrl.trim(),
          model: form.model.trim(),
          ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
          ...(form.clearApiKey ? { clearApiKey: true } : {}),
          timeoutMs: form.timeoutMs,
          dailyCallLimit: form.dailyCallLimit,
          collectorSummarizeEnabled: form.collectorSummarizeEnabled,
        },
      });
      setView(updated);
      setForm(formFromView(updated));
      setNotice({ kind: 'ok', text: '已保存总结模型配置' });
    } catch (problem) {
      setNotice({
        kind: 'error',
        text: problem instanceof ApiError && problem.status === 403
          ? '需要系统管理员权限才能修改总结模型配置'
          : '保存失败，请核对接口地址、模型名称与 API Key',
      });
    } finally {
      setSaving(false);
    }
  }

  async function testConnection() {
    if (!view || !form || !view.canManage || testDisabled) return;
    setTesting(true);
    setTestResult(null);
    setNotice(null);
    try {
      const result = await api<LlmTestResult>('/api/llm-settings/test', {
        method: 'POST',
        body: {
          ...(form.baseUrl.trim() ? { baseUrl: form.baseUrl.trim() } : {}),
          ...(form.model.trim() ? { model: form.model.trim() } : {}),
          ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
          timeoutMs: Math.min(form.timeoutMs, 30_000),
        },
      });
      setTestResult(result);
    } catch (problem) {
      setTestResult({
        ok: false,
        model: form.model.trim() || effectiveModel,
        latencyMs: 0,
        message: problem instanceof ApiError && problem.code === 'RATE_LIMITED'
          ? '测试过于频繁，请稍后再试'
          : '连接测试请求失败，请检查配置与网络',
      });
    } finally {
      setTesting(false);
    }
  }

  async function regenerateRecent() {
    if (!view || !view.canManage || regenerating) return;
    setRegenerating(true);
    setNotice(null);
    try {
      const result = await api<{ processed: number; updated: number; skipped: number; failed: number }>(
        '/api/digests/regenerate-recent',
        { method: 'POST', body: { days: 7 } },
      );
      setNotice({
        kind: result.failed > 0 ? 'error' : 'ok',
        text: result.processed === 0
          ? '近 7 天没有待刷新的未确认日报草稿'
          : `已刷新 ${result.updated} 份未确认日报（跳过 ${result.skipped} 份${result.failed ? `，失败 ${result.failed} 份` : ''}）`,
      });
      await load();
    } catch (problem) {
      setNotice({
        kind: 'error',
        text: problem instanceof ApiError && problem.code === 'RATE_LIMITED'
          ? '批量刷新过于频繁，请稍后再试'
          : '批量重生成失败，请稍后重试',
      });
    } finally {
      setRegenerating(false);
    }
  }

  return (
    <div className="stack">
      <div className="metrics">
        <div className="metric">
          <span>生效状态</span>
          <strong style={{ fontSize: 16, padding: '6px 0' }}><span className={`bd ${badge.tone}`} style={{ fontSize: 13 }}>{badge.label}</span></strong>
          <small>{view.updatedAt ? `最近更新 ${shanghaiTime(view.updatedAt)}` : '员工本机零配置，统一由团队承载'}</small>
        </div>
        <div className="metric">
          <span>当前模型</span>
          <strong style={{ fontSize: 18 }}>{effectiveModel}</strong>
          <small>{view.envConfigured ? `环境变量已备选：${view.envModel ?? '已配置'}` : '兼容任意 OpenAI Chat Completions 接口'}</small>
        </div>
        <div className="metric">
          <span>采集器逐条总结</span>
          <strong style={{ fontSize: 18 }}>{view.activeSource !== 'none' && view.collectorSummarizeEnabled ? '已开启' : '未开启'}</strong>
          <small>提交前按会话生成一句话总结、状态与待办</small>
        </div>
        <div className="metric">
          <span>今日调用额度</span>
          <strong>{view.quota.used} / {view.quota.limit}</strong>
          <small>剩余 {view.quota.remaining} 次（含会话总结与日报评估）</small>
        </div>
      </div>

      {notice && (
        <div className={`info${notice.kind === 'error' ? ' form-error' : ''}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
          {notice.text}
        </div>
      )}

      {testResult && (
        <div className={`info${testResult.ok ? '' : ' form-error'}`} role={testResult.ok ? 'status' : 'alert'}>
          {testResult.message}
        </div>
      )}

      <div className="grid-73">
        <section className="panel">
          <div className="panel-head">
            <h3>团队总结模型配置</h3>
            <span className="muted">API Key 加密落库，不下发至员工电脑</span>
          </div>
          <form className="panel-body stack" onSubmit={save}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: view.canManage ? 'pointer' : 'default' }}>
              <input
                type="checkbox"
                checked={form.enabled}
                disabled={!view.canManage || saving}
                onChange={event => setForm({ ...form, enabled: event.target.checked })}
              />
              <span><strong>启用团队总结模型</strong>（用于采集器单条会话总结、员工日报摘要、极简 ToDo 与任务价值评估）</span>
            </label>

            <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: view.canManage ? 'pointer' : 'default' }}>
              <input
                type="checkbox"
                checked={form.collectorSummarizeEnabled}
                disabled={!view.canManage || saving}
                onChange={event => setForm({ ...form, collectorSummarizeEnabled: event.target.checked })}
              />
              <span><strong>采集器按会话逐条一句话总结后提交</strong>（原始对话留在本机，只上传脱敏精炼后的任务总结、状态与待办）</span>
            </label>

            <div className="form-grid" style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}>
              <label className="field">
                <span>接口地址（OpenAI 兼容）</span>
                <input
                  className="input"
                  type="url"
                  placeholder="https://api.deepseek.com/v1"
                  value={form.baseUrl}
                  disabled={!view.canManage || saving}
                  onChange={event => {
                    const baseUrl = event.target.value;
                    setForm({ ...form, baseUrl, apiKey: sameLlmEndpoint(baseUrl, form.baseUrl) ? form.apiKey : '' });
                    setTestResult(null);
                    setNotice(null);
                  }}
                />
                {baseUrlInvalid && <span className="field-error">必须使用 HTTPS（本机调试可用 http://127.0.0.1）</span>}
              </label>

              <label className="field">
                <span>模型标识</span>
                <input
                  className="input"
                  type="text"
                  placeholder="deepseek-chat / gpt-4o-mini / qwen-plus"
                  value={form.model}
                  disabled={!view.canManage || saving}
                  onChange={event => setForm({ ...form, model: event.target.value })}
                />
              </label>

              <label className="field">
                <span>API Key</span>
                <input
                  className="input"
                  type="password"
                  autoComplete="new-password"
                  placeholder={canReuseKey ? `已保存（${view.apiKeyHint ?? '••••'}），留空保持不变` : '输入供应商 API Key'}
                  value={form.apiKey}
                  disabled={!view.canManage || saving}
                  onChange={event => setForm({ ...form, apiKey: event.target.value, clearApiKey: false })}
                />
                {view.hasApiKey && (
                  <small className="muted">
                    当前密钥：{form.clearApiKey ? '将在保存后清除' : (view.apiKeyHint ?? '已保存')}
                    {view.canManage && !form.clearApiKey && (
                      <>
                        {' · '}
                        <button className="link" type="button" onClick={() => setForm({ ...form, apiKey: '', clearApiKey: true })}>清除密钥</button>
                      </>
                    )}
                  </small>
                )}
              </label>

              <div className="form-grid" style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}>
                <label className="field">
                  <span>每日调用上限</span>
                  <input
                    className="input"
                    type="number"
                    min={1}
                    max={10000}
                    value={form.dailyCallLimit}
                    disabled={!view.canManage || saving}
                    onChange={event => setForm({ ...form, dailyCallLimit: Math.max(1, Number(event.target.value) || 300) })}
                  />
                </label>

                <label className="field">
                  <span>超时时间（毫秒）</span>
                  <input
                    className="input"
                    type="number"
                    min={5000}
                    max={300000}
                    step={1000}
                    value={form.timeoutMs}
                    disabled={!view.canManage || saving}
                    onChange={event => setForm({ ...form, timeoutMs: Math.max(5000, Number(event.target.value) || 120000) })}
                  />
                </label>
              </div>
            </div>

            {formInvalid && (
              <div className="field-error" role="status">
                {needsReplacement ? '更换接口地址后，请重新输入 API Key。' : '启用团队总结模型前，请完整填写有效的接口地址、模型标识和 API Key。'}
              </div>
            )}

            {view.canManage && (
              <div className="form-actions" style={{ marginTop: 8 }}>
                <button className="btn" type="button" disabled={testDisabled} onClick={() => void testConnection()}>
                  {testing ? '测试中…' : '测试连接'}
                </button>
                <button className="btn primary" type="submit" disabled={saving || formInvalid}>
                  {saving ? '保存中…' : '保存配置'}
                </button>
              </div>
            )}
          </form>
        </section>

        <div className="stack">
          <section className="panel">
            <div className="panel-head"><h3>工作原理与隐私保障</h3></div>
            <div className="panel-body stack" style={{ gap: 10, fontSize: 13, color: 'var(--sub)' }}>
              <p style={{ margin: 0 }}>1. 员工采集器在本地扫描每个 AI 会话的用户提问与助手结论，先做路径与密钥脱敏。</p>
              <p style={{ margin: 0 }}>2. 通过受控接口调用此处配置的团队模型，将每条会话提炼成「一句话任务总结 + 完成状态 + 后续待办」，本地按哈希缓存避免重复计费。</p>
              <p style={{ margin: 0 }}>3. 服务端不落库任何原始对话片段，仅保存精炼后的任务总结并汇总到员工日报与极简 ToDo。</p>
            </div>
          </section>

          <section className="panel">
            <div className="panel-head"><h3>批量刷新未确认日报</h3></div>
            <div className="panel-body stack" style={{ gap: 12 }}>
              <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                新配置或更换模型后，可立即使用当前模型重新生成近 7 天尚未确认的员工日报草稿；已确认的日报保持锁定不被覆盖。
              </p>
              <div>
                <button className="btn" type="button" disabled={!view.canManage || regenerating || saving} onClick={() => void regenerateRecent()}>
                  {regenerating ? '重生成中…' : '重生成近 7 天未确认日报'}
                </button>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
