import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api.js';
import { shanghaiTime, tokens } from './format.js';

type Tool = 'codex' | 'claude_code';
interface Device { id: string; name: string; platform: string; pairedAt: string; lastSeenAt: string | null; lastSyncAt: string | null; pendingSessions?: number; parseErrors?: number; lastError?: string | null }
interface Status {
  privacy?: { uploadPrompts: boolean };
  canManagePrivacy?: boolean;
  member: { id: string; name: string };
  devices: Device[];
  tools: { tool: Tool; sessionsToday: number; tokensToday: number; lastActivityAt: string | null }[];
}

const WORKBENCH: Record<Tool, { label: string; path: string }> = {
  codex: { label: 'Codex', path: '~/.codex/sessions' },
  claude_code: { label: 'Claude Code', path: '~/.claude/projects' },
};

const latest = (values: (string | null)[]) => values.filter((value): value is string => Boolean(value)).sort().at(-1) ?? null;

export function CollectorPage() {
  const [distribution, setDistribution] = useState<{ file: string } | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState(false);
  const [pairing, setPairing] = useState<{ code: string; expiresAt: string } | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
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
  const devices = status?.devices ?? [];
  const pending = devices.reduce((sum, device) => sum + (device.pendingSessions ?? 0), 0);
  const parseErrors = devices.reduce((sum, device) => sum + (device.parseErrors ?? 0), 0);
  // 与原型一致：只有一台设备时以设备名作为标题，多台时在表格下列出
  const single = devices.length === 1 ? devices[0]! : null;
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
      <div className="grid-73">
        <section className="panel">
          <div className="panel-head">
            <h3>{single ? single.name : '我的设备'}{devices.length > 1 && <span className="count">{devices.length}</span>}</h3>
            <div className="top-actions">
              {devices.length > 0 ? <span className="bd green">已绑定</span> : <span className="bd gray">未绑定</span>}
              {single && removeDevice(single)}
            </div>
          </div>
          <div className="table-wrap">
            <table>
              <thead><tr><th>工作台</th><th>日志位置</th><th className="r">今日会话</th><th className="r">今日 Token</th><th>状态</th></tr></thead>
              <tbody>
                {(status?.tools ?? []).map(row => (
                  <tr key={row.tool}>
                    <td className="cell-title">{WORKBENCH[row.tool].label}</td>
                    <td className="num" style={{ color: 'var(--sub)' }}>{WORKBENCH[row.tool].path}</td>
                    <td className="r">{row.sessionsToday}</td>
                    <td className="r">{tokens(row.tokensToday)}</td>
                    <td>{row.sessionsToday > 0
                      ? <span className="bd green">已采集</span>
                      : <span className="bd gray">{status!.devices.length ? '今日无会话' : '未连接'}</span>}</td>
                  </tr>
                ))}
                <tr>
                  <td className="cell-title">Cursor</td>
                  <td className="num" style={{ color: 'var(--sub)' }}>~/Library/Application Support/Cursor</td>
                  <td className="r">—</td><td className="r">—</td>
                  <td><span className="bd gray">未启用</span></td>
                </tr>
              </tbody>
            </table>
          </div>
          {devices.length > 1 && (
            <div className="panel-body">
              <div className="grant-list">
                {devices.map(device => (
                  <div className="grant-row" key={device.id}>
                    <div>
                      <div className="cell-title">{device.name}</div>
                      <div className="cell-sub">{device.platform} · 绑定于 {shanghaiTime(device.pairedAt)} · 最近同步 {shanghaiTime(device.lastSyncAt)}</div>
                    </div>
                    {removeDevice(device)}
                  </div>
                ))}
              </div>
            </div>
          )}
          <div className="muted" style={{ padding: '12px 24px' }}>{lastSync ? `最近同步 ${shanghaiTime(lastSync)}` : devices.length ? '尚未同步' : '在下方生成配对码绑定本机'} · 采集器按会话、模型、小时增量上传</div>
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
        <div className="panel-head">
          <h3>安装采集器</h3>
          <div className="top-actions">
          {packageUrl ? <a className="btn" href={packageUrl} download>下载安装包</a> : <button className="btn" type="button" disabled title="安装包尚未发布，开发环境可使用本地安装包">下载安装包</button>}
          <button className="btn solid" type="button" disabled={busy} aria-busy={busy} onClick={() => void act(async () => {
            setPairing(await api('/api/devices/pairing-codes', { method: 'POST' }));
          }, '配对码生成失败，请稍后重试')}>生成配对码</button>
          </div>
        </div>
        <div className="panel-body">
          <p className="muted">员工和管理员均可绑定本人的设备。项目目录在本机设置，完整路径和代码留在本机。</p>
          {pairing && (
            <div className="info">
              <strong style={{ fontSize: 20, letterSpacing: '.08em' }}>{pairing.code}</strong>
              <div>10 分钟内有效（至 {shanghaiTime(pairing.expiresAt).slice(6)}），只能使用一次；设备令牌只能写入你本人的数据</div>
            </div>
          )}
          <pre className="code">
            <span className="c"># 需 Node.js 24，安装后保留原有配对和项目设置</span>{'\n'}
            {packageUrl ? `npm install -g "${packageUrl}"` : 'npm install -g ./boss-ai-collector-0.1.0.tgz'}{'\n'}
            boss-collector pair {pairing?.code ?? '<配对码>'} --server {server}{'\n'}
            <span className="c"># 选择允许采集的项目，包含子目录；可多次添加</span>{'\n'}
            boss-collector projects add "/完整/项目目录"{'\n'}
            boss-collector projects list{'\n'}
            <span className="c"># 安装对应 AI 工作台的 Skill</span>{'\n'}
            boss-collector skill install codex{'\n'}
            boss-collector skill install claude{'\n'}
            <span className="c"># 预览将要上传的内容（不发送）</span>{'\n'}
            boss-collector scan{'\n'}
            <span className="c"># 上传；之后每次运行只上传有变化的会话</span>{'\n'}
            boss-collector sync{'\n'}
            <span className="c"># 每 15 分钟同步；macOS 和 Windows 登录后自启</span>{'\n'}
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
