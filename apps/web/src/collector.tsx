import { useCallback, useEffect, useRef, useState } from 'react';
import { labelOfTool, TOOL_LABEL, TOOL_PATH_HINT, TOOLS } from '../../../packages/contracts/src/collector.js';
import { api, ApiError } from './api.js';
import { adminHref, getAdminBasePath } from './base-path.js';
import { shanghaiTime, tokens } from './format.js';

type DeviceHealth = 'online' | 'degraded' | 'offline';
type PolicyMode = 'selected' | 'all' | 'keywords';

interface DiscoveredProject {
  projectKey: string;
  displayName: string;
  sessionCount: number;
  lastActivityAt: string | null;
}

interface MixedProjectRule {
  projectKey: string;
  includeKeywords: string[];
}

interface DevicePolicy {
  version: number;
  mode: PolicyMode;
  enabledProjectKeys: string[];
  excludeKeywords: string[];
  mixedProjectRules: MixedProjectRule[];
  globalIncludeKeywords: string[];
}

interface Device {
  id: string;
  name: string;
  platform: string;
  pairedAt: string;
  lastSeenAt: string | null;
  lastSyncAt: string | null;
  heartbeatAt?: string | null;
  collectorVersion?: string | null;
  syncIntervalMinutes?: number | null;
  pendingSessions?: number;
  parseErrors?: number;
  lastError?: string | null;
  health?: DeviceHealth;
  policyVersion?: number;
  policySyncedVersion?: number;
  canManagePolicy?: boolean;
  policy?: DevicePolicy;
  discoveredProjects?: DiscoveredProject[];
}

interface Status {
  privacy?: { uploadPrompts: boolean };
  canManagePrivacy?: boolean;
  member: { id: string; name: string };
  devices: Device[];
  tools: { tool: string; sessionsToday: number; tokensToday: number; lastActivityAt: string | null }[];
}

const WORKBENCH: Record<string, { label: string; path: string }> = Object.fromEntries(
  TOOLS.map(tool => [tool, { label: TOOL_LABEL[tool], path: TOOL_PATH_HINT[tool] }]),
);
const PRIMARY_COLLECTOR_TOOLS = new Set(['codex', 'claude_code', 'antigravity', 'gemini_cli', 'cursor', 'workbuddy']);

const SUGGESTED_EXCLUDES = ['个人简历', '体检报告', '旅游攻略', '个人财务'];
const latest = (values: (string | null)[]) => values.filter((value): value is string => Boolean(value)).sort().at(-1) ?? null;

function validateKeywords(raw: string, label: string): { ok: true; keywords: string[] } | { ok: false; error: string } {
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const part of raw.split(/[\n,，、;；]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed.length < 2 || trimmed.length > 40) {
      return { ok: false, error: `${label}中的“${trimmed}”长度须为 2–40 字，未保存以避免规则被静默忽略` };
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    keywords.push(trimmed);
  }
  if (keywords.length > 50) {
    return { ok: false, error: `${label}最多设置 50 条（当前 ${keywords.length} 条）` };
  }
  return { ok: true, keywords };
}

function healthBadge(device: Device) {
  if (device.health === 'degraded') return <span className="bd amber">同步异常</span>;
  if (device.health === 'offline') return <span className="bd gray">已离线</span>;
  if (device.health === 'online') return <span className="bd green">在线运行中</span>;
  return <span className="bd green">已绑定</span>;
}

function DevicePolicyPanel({ device, onSaved }: { device: Device; onSaved: () => Promise<void> }) {
  const initial = device.policy ?? {
    version: device.policyVersion ?? 0,
    mode: 'selected' as PolicyMode,
    enabledProjectKeys: [],
    excludeKeywords: [],
    mixedProjectRules: [],
    globalIncludeKeywords: [],
  };
  const [mode, setMode] = useState<PolicyMode>(initial.mode);
  const [enabledKeys, setEnabledKeys] = useState<string[]>(initial.enabledProjectKeys);
  const [excludeText, setExcludeText] = useState(initial.excludeKeywords.join('，'));
  const [globalText, setGlobalText] = useState(initial.globalIncludeKeywords.join('，'));
  const [mixedMap, setMixedMap] = useState<Record<string, string>>(() =>
    Object.fromEntries(initial.mixedProjectRules.map(rule => [rule.projectKey, rule.includeKeywords.join('，')])));
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  useEffect(() => {
    if (!device.policy) return;
    setMode(device.policy.mode);
    setEnabledKeys(device.policy.enabledProjectKeys);
    setExcludeText(device.policy.excludeKeywords.join('，'));
    setGlobalText(device.policy.globalIncludeKeywords.join('，'));
    setMixedMap(Object.fromEntries(device.policy.mixedProjectRules.map(rule => [rule.projectKey, rule.includeKeywords.join('，')])));
  }, [device.policy]);

  const discovered = device.discoveredProjects ?? [];
  const toggleProject = (key: string) => {
    setEnabledKeys(current => current.includes(key) ? current.filter(item => item !== key) : [...current, key]);
  };

  const applySuggestedExcludes = () => {
    const existing = excludeText.split(/[\n,，、;；]+/).map(part => part.trim()).filter(Boolean);
    const seen = new Set(existing.map(item => item.toLowerCase()));
    const merged = [...existing, ...SUGGESTED_EXCLUDES.filter(item => !seen.has(item.toLowerCase()))];
    setExcludeText(merged.join('，'));
  };

  const save = async () => {
    setNotice(null);
    const excludeValidated = validateKeywords(excludeText, '隐私排除词');
    if (!excludeValidated.ok) {
      setNotice({ kind: 'error', text: excludeValidated.error });
      return;
    }
    const globalValidated = mode === 'keywords' ? validateKeywords(globalText, '全局工作关键词') : { ok: true as const, keywords: [] };
    if (!globalValidated.ok) {
      setNotice({ kind: 'error', text: globalValidated.error });
      return;
    }
    if (mode === 'keywords' && globalValidated.keywords.length === 0) {
      setNotice({ kind: 'error', text: '“仅按工作关键词”模式至少需要填写 1 个工作关键词（2–40 字）' });
      return;
    }
    const mixedProjectRules: MixedProjectRule[] = [];
    if (mode === 'selected') {
      for (const [projectKey, text] of Object.entries(mixedMap)) {
        if (enabledKeys.includes(projectKey) || !text.trim()) continue;
        const name = discovered.find(item => item.projectKey === projectKey)?.displayName ?? projectKey;
        const validated = validateKeywords(text, `「${name}」工作关键词`);
        if (!validated.ok) {
          setNotice({ kind: 'error', text: validated.error });
          return;
        }
        if (validated.keywords.length > 0) mixedProjectRules.push({ projectKey, includeKeywords: validated.keywords });
      }
    }
    setSaving(true);
    try {
      await api(`/api/devices/${device.id}/policy`, {
        method: 'PATCH',
        body: {
          expectedVersion: device.policy?.version ?? device.policyVersion ?? 0,
          mode,
          enabledProjectKeys: mode === 'selected' ? enabledKeys : [],
          excludeKeywords: excludeValidated.keywords,
          mixedProjectRules,
          globalIncludeKeywords: globalValidated.keywords,
        },
      });
      await onSaved();
      setNotice({ kind: 'ok', text: '采集规则已保存，设备将在下次心跳（通常 15 分钟内）自动生效' });
    } catch (error) {
      setNotice({
        kind: 'error',
        text: error instanceof ApiError && error.status === 409
          ? '该设备的采集规则刚被更新，请刷新页面后重试'
          : '采集规则保存失败，请检查关键词长度（每条 2–40 字）后重试',
      });
    } finally {
      setSaving(false);
    }
  };

  const synced = (device.policySyncedVersion ?? 0) >= (device.policy?.version ?? device.policyVersion ?? 0);

  return (
    <div className="panel-body" style={{ borderTop: '1px solid var(--line)', display: 'grid', gap: 12 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <div>
          <strong>采集目录与本地筛选（{device.name}）</strong>
          <div className="cell-sub">完整磁盘路径与对话原文留在本机，关键词仅在员工电脑离线匹配</div>
        </div>
        <span className={synced ? 'bd green' : 'bd blue'}>
          {synced ? `已生效 v${device.policy?.version ?? 0}` : `待设备同步 v${device.policy?.version ?? 0}`}
        </span>
      </div>

      {notice && <div className={notice.kind === 'error' ? 'info form-error' : 'info'} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.text}</div>}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }} role="radiogroup" aria-label={`采集模式 ${device.name}`}>
        {([
          ['selected', '仅勾选的工作项目（推荐）'],
          ['all', '全部项目（配合排除词）'],
          ['keywords', '仅按工作关键词（不限目录）'],
        ] as const).map(([value, label]) => (
          <button
            key={value}
            type="button"
            className={mode === value ? 'btn sm solid' : 'btn sm'}
            aria-pressed={mode === value}
            onClick={() => setMode(value)}
          >
            {label}
          </button>
        ))}
      </div>

      {mode === 'selected' && (
        <div style={{ display: 'grid', gap: 8 }}>
          <div className="cell-sub">已发现的本地项目（仅目录名，按近 30 天活跃排序）：</div>
          {discovered.length === 0 ? (
            <div className="muted">等待本机采集器上报项目清单；可在本机运行 <code>boss-collector sync</code> 立即刷新。</div>
          ) : (
            <div className="grant-list">
              {discovered.map(project => {
                const checked = enabledKeys.includes(project.projectKey);
                return (
                  <div className="grant-row" key={project.projectKey} style={{ alignItems: 'flex-start', flexDirection: 'column', gap: 6 }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleProject(project.projectKey)}
                      />
                      <span className="cell-title">{project.displayName}</span>
                      <span className="cell-sub">近 30 天 {project.sessionCount} 个会话</span>
                    </label>
                    {!checked && (
                      <input
                        className="input"
                        style={{ width: '100%', maxWidth: 420 }}
                        aria-label={`${project.displayName} 工作关键词`}
                        placeholder="可选：混杂目录工作关键词（逗号分隔，命中才上传）"
                        value={mixedMap[project.projectKey] ?? ''}
                        onChange={event => setMixedMap(prev => ({ ...prev, [project.projectKey]: event.target.value }))}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {mode === 'keywords' && (
        <div style={{ display: 'grid', gap: 6 }}>
          <label className="cell-sub" htmlFor={`global-kw-${device.id}`}>全局工作关键词（逗号分隔，仅上传命中的工作会话；注意可能漏掉未提业务词的常规排障对话）：</label>
          <input
            id={`global-kw-${device.id}`}
            className="input"
            placeholder="例如：BOSS AI, 客户交付, 需求评审"
            value={globalText}
            onChange={event => setGlobalText(event.target.value)}
          />
        </div>
      )}

      <div style={{ display: 'grid', gap: 6 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <label className="cell-sub" htmlFor={`exclude-kw-${device.id}`}>隐私排除词（黑名单，命中后直接在本机拦截不上传，每条 2–40 字，逗号分隔）：</label>
          <button type="button" className="btn sm" onClick={applySuggestedExcludes}>填入建议排除词</button>
        </div>
        <input
          id={`exclude-kw-${device.id}`}
          className="input"
          placeholder="例如：个人简历, 体检报告, 旅游攻略"
          value={excludeText}
          onChange={event => setExcludeText(event.target.value)}
        />
      </div>

      <div className="row-actions">
        <button type="button" className="btn sm solid" disabled={saving} aria-busy={saving} onClick={() => void save()}>
          {saving ? '保存中…' : '保存采集规则'}
        </button>
      </div>
    </div>
  );
}

export function CollectorPage() {
  const [distribution, setDistribution] = useState<{ file: string } | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState(false);
  const [pairing, setPairing] = useState<{ code: string; expiresAt: string } | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [platformTab, setPlatformTab] = useState<'unix' | 'windows'>('unix');
  const [copied, setCopied] = useState(false);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [copiedSkillCmd, setCopiedSkillCmd] = useState(false);
  const acting = useRef(false);

  const act = async (work: () => Promise<void>, message: string) => {
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    setActionError(null);
    try { await work(); }
    catch (error) {
      setActionError(error instanceof ApiError && error.status === 401 ? '会话已过期，请重新登录'
        : error instanceof ApiError && error.status === 403 ? '操作未获授权，请刷新页面后重试' : message);
    } finally { acting.current = false; setBusy(false); }
  };

  const load = useCallback(async () => {
    try {
      setStatus(await api<Status>('/api/collector'));
      setError(false);
    } catch {
      setError(true);
    }
  }, []);

  useEffect(() => {
    void load();
    void api<{ version?: unknown; file?: unknown; sha256?: unknown; size?: unknown }>('/downloads/manifest.json').then(value => {
      if (typeof value.version === 'string' && /^\d+\.\d+\.\d+$/.test(value.version) && value.file === `boss-ai-collector-${value.version}.tgz`
        && typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.sha256) && typeof value.size === 'number' && Number.isSafeInteger(value.size) && value.size > 0) setDistribution({ file: value.file });
    }).catch(() => {});
  }, [load]);

  const lastSync = status ? latest(status.devices.map(device => device.lastSyncAt)) : null;
  const server = window.location.origin;
  const packageUrl = distribution ? server + '/downloads/' + distribution.file : null;
  const installTarget = packageUrl ? `"${packageUrl}"` : './boss-ai-collector-0.1.0.tgz';
  const codeArg = pairing?.code ?? (platformTab === 'windows' ? '"<配对码>"' : '<配对码>');
  const oneLineSetup = platformTab === 'windows'
    ? `npm install -g ${installTarget}; if ($?) { boss-collector setup ${codeArg} --server ${server} }`
    : `npm install -g ${installTarget} && boss-collector setup ${codeArg} --server ${server}`;
  const skillInstallCmd = platformTab === 'windows'
    ? `$dst = "$HOME\\.agents\\skills"; New-Item -ItemType Directory -Force -Path $dst | Out-Null; Invoke-WebRequest "${server}/api/skills/packages/boss-collector.zip" -OutFile "$env:TEMP\\boss-collector.zip"; Expand-Archive -Force "$env:TEMP\\boss-collector.zip" $dst`
    : `mkdir -p ~/.agents/skills && curl -fsSL "${server}/api/skills/packages/boss-collector.tgz" | tar -xz -C ~/.agents/skills`;
  const aiOnboardingPrompt = `请使用 boss-collector Skill 帮我将本机接入 BOSS AI：服务器地址 ${server}${packageUrl ? `，采集器安装包 "${packageUrl}"` : ''}，我的配对码是 ${pairing?.code ?? '<请先点击上方生成配对码>'}。请先检查本机是否安装 boss-collector 并运行 discover --json 列出近 30 天项目让我确认采集目录与排除项，确认后完成 setup 装配并开启 15 分钟自动同步。`;

  const copyOneLine = async () => {
    try {
      await navigator.clipboard?.writeText(oneLineSetup);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* 剪贴板不可用时忽略 */ }
  };

  const copyAiPrompt = async () => {
    try {
      await navigator.clipboard?.writeText(aiOnboardingPrompt);
      setCopiedPrompt(true);
      setTimeout(() => setCopiedPrompt(false), 2000);
    } catch { /* 剪贴板不可用时忽略 */ }
  };

  const copySkillInstall = async () => {
    try {
      await navigator.clipboard?.writeText(skillInstallCmd);
      setCopiedSkillCmd(true);
      setTimeout(() => setCopiedSkillCmd(false), 2000);
    } catch { /* 剪贴板不可用时忽略 */ }
  };

  const devices = status?.devices ?? [];
  const pending = devices.reduce((sum, device) => sum + (device.pendingSessions ?? 0), 0);
  const parseErrors = devices.reduce((sum, device) => sum + (device.parseErrors ?? 0), 0);
  const offlineCount = devices.filter(device => device.health === 'offline').length;
  // 与原型一致：只有一台设备时以设备名作为标题，多台时在表格下列出
  const single = devices.length === 1 ? devices[0]! : null;
  const manageableDevices = devices.filter(device => device.canManagePolicy);
  const removeDevice = (device: Device) => confirming === device.id ? (
    <div className="row-actions">
      <span className="muted">移除后该设备的令牌立即失效，需要重新配对才能上传</span>
      <button className="btn sm" type="button" disabled={busy} onClick={() => setConfirming(null)}>取消</button>
      <button className="btn sm solid" type="button" disabled={busy} aria-busy={busy} onClick={() => void act(async () => {
        await api(`/api/devices/${device.id}`, { method: 'DELETE' });
        setConfirming(null);
        await load();
      }, '设备移除失败，请稍后重试')}>确认移除</button>
    </div>
  ) : <button className="btn sm" type="button" disabled={busy} aria-label={`移除 ${device.name}`} onClick={() => setConfirming(device.id)}>移除</button>;

  return (
    <>
      {error && <div className="info form-error" role="alert">采集状态加载失败，请稍后重试</div>}
      {actionError && <div className="info form-error" role="alert">{actionError}</div>}
      {(pending > 0 || parseErrors > 0 || devices.some(device => device.lastError)) && <div className="info" role="status">待上传 {pending} 个会话 · {parseErrors} 个日志解析异常。请在成员电脑运行 boss-collector status 查看，联网后会自动重试。</div>}
      {offlineCount > 0 && <div className="info" role="status">有 {offlineCount} 台设备超过 2 小时未上报心跳，请确认电脑已运行 <code>boss-collector start --every 15m</code>。</div>}
      <div className="grid-73">
        <section className="panel">
          <div className="panel-head">
            <h3>{single ? single.name : '我的设备'}{devices.length > 1 && <span className="count">{devices.length}</span>}</h3>
            <div className="top-actions">
              {single ? healthBadge(single) : devices.length > 0 ? <span className="bd green">已绑定</span> : <span className="bd gray">未绑定</span>}
              {single && removeDevice(single)}
            </div>
          </div>
          <div className="table-wrap">
            <table>
              <thead><tr><th>工作台</th><th>日志位置</th><th className="r">今日会话</th><th className="r">今日 Token</th><th>状态</th></tr></thead>
              <tbody>
                {(() => {
                  const allTools = status?.tools ?? [];
                  const visible = allTools.filter(row => PRIMARY_COLLECTOR_TOOLS.has(row.tool) || row.sessionsToday > 0 || row.lastActivityAt !== null || !(row.tool in WORKBENCH));
                  const rows = visible.length ? visible : allTools;
                  return rows.map(row => (
                    <tr key={row.tool}>
                      <td className="cell-title">{WORKBENCH[row.tool]?.label ?? labelOfTool(row.tool)}</td>
                      <td className="num" style={{ color: 'var(--sub)' }}>{WORKBENCH[row.tool]?.path ?? '自定义本机日志路径'}</td>
                      <td className="r">{row.sessionsToday}</td>
                      <td className="r">{tokens(row.tokensToday)}</td>
                      <td>{row.sessionsToday > 0
                        ? <span className="bd green">已采集</span>
                        : <span className="bd gray">{status!.devices.length ? '今日无会话' : '未连接'}</span>}</td>
                    </tr>
                  ));
                })()}
              </tbody>
            </table>
          </div>
          {status?.canManagePrivacy && (
            <div className="muted" style={{ padding: '8px 24px 0', fontSize: 12 }}>
              已支持世界主流 Top 20 及自定义 AI 工作台自动采集 · <a className="link" href={adminHref(getAdminBasePath() ?? '/', '/workbenches')}>前往管理全部工作台、官方文档与日志测试 →</a>
            </div>
          )}
          {devices.length > 1 && (
            <div className="panel-body">
              <div className="grant-list">
                {devices.map(device => (
                  <div className="grant-row" key={device.id}>
                    <div>
                      <div className="cell-title">{device.name} {healthBadge(device)}</div>
                      <div className="cell-sub">
                        {device.platform}{device.collectorVersion ? ` · v${device.collectorVersion}` : ''} · 绑定于 {shanghaiTime(device.pairedAt)} · 最近同步 {shanghaiTime(device.lastSyncAt)}
                        {device.heartbeatAt ? ` · 最近心跳 ${shanghaiTime(device.heartbeatAt)}` : ''}
                      </div>
                    </div>
                    {removeDevice(device)}
                  </div>
                ))}
              </div>
            </div>
          )}
          <div className="muted" style={{ padding: '12px 24px' }}>
            {lastSync ? `最近同步 ${shanghaiTime(lastSync)}` : devices.length ? '尚未同步' : '在下方生成配对码绑定本机'} · 采集器按会话、模型、小时增量上传
            {single?.heartbeatAt ? ` · 最近心跳 ${shanghaiTime(single.heartbeatAt)}` : ''}
          </div>
          {manageableDevices.map(device => (
            <DevicePolicyPanel key={device.id} device={device} onSaved={load} />
          ))}
        </section>
        <section className="panel">
          <div className="panel-head"><h3>上传内容</h3></div>
          <div className="panel-body kv" style={{ gridTemplateColumns: '1fr auto' }}>
            <span>Token 统计（按会话、模型、小时）</span><span className="bd green">上传</span>
            <span>项目目录名</span><span className="bd green">上传</span>
            <span>首条指令摘要（90 字，脱敏）</span><span className="bd blue">{status?.privacy?.uploadPrompts === false ? '组织已关闭' : '员工可关闭'}</span>
            <span>完整对话原文</span><span className="bd gray">不上传</span>
            <span>文件内容与代码</span><span className="bd gray">不上传</span>
          </div>
          {status?.canManagePrivacy && <div className="panel-body" style={{ paddingTop: 0 }}><button className="btn sm" type="button" disabled={busy} onClick={() => void act(async () => {
            await api('/api/collector/privacy', { method: 'PATCH', body: { uploadPrompts: !status.privacy?.uploadPrompts } });
            await load();
          }, '摘要上传设置保存失败，请稍后重试')}>{status.privacy?.uploadPrompts ? '关闭组织摘要上传' : '开启组织摘要上传'}</button></div>}
        </section>
      </div>

      <section className="panel">
        <div className="panel-head" style={{ flexWrap: 'wrap', gap: 10 }}>
          <h3>安装采集器与员工配套 Skill</h3>
          <div className="top-actions" style={{ flexWrap: 'wrap' }}>
            <a className="btn" href="/api/skills/packages/boss-collector.zip" download>下载采集 Skill（.zip）</a>
            {packageUrl ? <a className="btn" href={packageUrl} download>下载安装包</a> : <button className="btn" type="button" disabled title="安装包尚未发布，开发环境可使用本地安装包">下载安装包</button>}
            <button className="btn solid" type="button" disabled={busy} aria-busy={busy} onClick={() => void act(async () => {
              setPairing(await api('/api/devices/pairing-codes', { method: 'POST' }));
            }, '配对码生成失败，请稍后重试')}>生成配对码</button>
          </div>
        </div>
        <div className="panel-body" style={{ display: 'grid', gap: 14 }}>
          <p className="muted">员工和管理员均可绑定本人的设备。项目目录在本机设置（绑定后也可在上方直接勾选目录名与本地排除词），完整路径和代码留在本机。</p>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
            <div style={{ border: '1px solid var(--line)', borderRadius: 10, padding: 12, minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                <span className="bd blue">第 1 步</span>
                <strong style={{ fontSize: 13 }}>安装配套 Skill 与 CLI</strong>
              </div>
              <div className="cell-sub" style={{ lineHeight: 1.55 }}>
                需本机具备 Node.js 24。点击右上角「下载采集 Skill（.zip）」解压至 <code>~/.agents/skills/</code>（或 <code>~/.claude/skills/</code>），或直接运行下方一键命令自动安装。
              </div>
            </div>
            <div style={{ border: '1px solid var(--line)', borderRadius: 10, padding: 12, minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                <span className="bd blue">第 2 步</span>
                <strong style={{ fontSize: 13 }}>生成本人一次性配对码</strong>
              </div>
              <div className="cell-sub" style={{ lineHeight: 1.55 }}>
                点击右上角「生成配对码」获取 10 分钟有效的一次性授权码；签发的设备令牌严格绑定你本人账号，无法写入或读取他人数据。
              </div>
            </div>
            <div style={{ border: '1px solid var(--line)', borderRadius: 10, padding: 12, minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                <span className="bd blue">第 3 步</span>
                <strong style={{ fontSize: 13 }}>对话自动接入或终端装配</strong>
              </div>
              <div className="cell-sub" style={{ lineHeight: 1.55 }}>
                推荐复制下方「AI 接入指令」发给 Codex / Claude Code / Cursor 自动引导选目录并装配；也可直接在终端执行一键装配命令。
              </div>
            </div>
            <div style={{ border: '1px solid var(--line)', borderRadius: 10, padding: 12, minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                <span className="bd green">第 4 步</span>
                <strong style={{ fontSize: 13 }}>网页勾选目录与验证心跳</strong>
              </div>
              <div className="cell-sub" style={{ lineHeight: 1.55 }}>
                配对完成后本页上方即刻显示「在线运行中」及近 30 天本地项目名，随时在网页勾选工作项目、设置隐私排除词，下次心跳自动生效。
              </div>
            </div>
          </div>

          {pairing && (
            <div className="info">
              <strong style={{ fontSize: 20, letterSpacing: '.08em' }}>{pairing.code}</strong>
              <div>10 分钟内有效（至 {shanghaiTime(pairing.expiresAt).slice(6)}），只能使用一次；设备令牌只能写入你本人的数据</div>
            </div>
          )}

          <div style={{ display: 'grid', gap: 8 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <strong style={{ fontSize: 13 }}>方式 A（推荐）：安装 Skill 后复制指令发给 AI 助手自动完成接入</strong>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button type="button" className="btn sm" onClick={() => void copySkillInstall()}>{copiedSkillCmd ? '已复制 Skill 安装命令' : '复制 Skill 一键安装命令'}</button>
                <button type="button" className="btn sm solid" onClick={() => void copyAiPrompt()}>{copiedPrompt ? '已复制 AI 指令' : '复制 AI 接入指令'}</button>
              </div>
            </div>
            <div className="info" style={{ fontSize: 12, wordBreak: 'break-word', lineHeight: 1.6 }}>
              {aiOnboardingPrompt}
            </div>
          </div>

          <div style={{ display: 'grid', gap: 8 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <strong style={{ fontSize: 13 }}>方式 B：终端一键装配命令</strong>
                <button type="button" className={platformTab === 'unix' ? 'btn sm solid' : 'btn sm'} onClick={() => setPlatformTab('unix')}>macOS / Linux 一键安装</button>
                <button type="button" className={platformTab === 'windows' ? 'btn sm solid' : 'btn sm'} onClick={() => setPlatformTab('windows')}>Windows PowerShell</button>
              </div>
              <button type="button" className="btn sm" onClick={() => void copyOneLine()}>{copied ? '已复制命令' : '复制一键装配命令'}</button>
            </div>
            <div className="info" style={{ fontFamily: 'var(--mono, monospace)', fontSize: 12, wordBreak: 'break-all' }} aria-label="一键装配命令">
              <code>{oneLineSetup}</code>
            </div>
          </div>
          <pre className="code">
            <span className="c"># 需 Node.js 24，安装后保留原有配对和项目设置（也可使用上方 setup 一键完成）</span>{'\n'}
            {packageUrl ? `npm install -g "${packageUrl}"` : 'npm install -g ./boss-ai-collector-0.1.0.tgz'}{'\n'}
            boss-collector pair {pairing?.code ?? '<配对码>'} --server {server}{'\n'}
            <span className="c"># 选择允许采集的项目，包含子目录；可多次添加</span>{'\n'}
            boss-collector projects add "/完整/项目目录"{'\n'}
            boss-collector projects list{'\n'}
            <span className="c"># 安装对应 AI 工作台的 Skill 与 Claude Code 准实时 Hook</span>{'\n'}
            boss-collector skill install codex{'\n'}
            boss-collector skill install claude{'\n'}
            boss-collector hook install claude{'\n'}
            <span className="c"># 预览将要上传的内容（不发送）</span>{'\n'}
            boss-collector scan{'\n'}
            <span className="c"># 上传；之后每次运行只上传有变化的会话</span>{'\n'}
            boss-collector sync{'\n'}
            <span className="c"># 每 15 分钟同步；macOS、Windows 与 Linux(systemd) 登录后自启</span>{'\n'}
            boss-collector start --every 15m{'\n'}
            boss-collector status{'\n'}
            <span className="c"># 移除项目；清空清单后不再采集任何项目</span>{'\n'}
            boss-collector projects remove "/完整/项目目录"{'\n'}
            boss-collector projects clear{'\n'}
            boss-collector stop{'\n'}
            <span className="c"># 关闭首条指令摘要上传</span>{'\n'}
            boss-collector prompts off
          </pre>
        </div>
      </section>
    </>
  );
}
