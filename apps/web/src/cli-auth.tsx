import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { AdminCliScope } from '../../../packages/contracts/src/admin-cli.js';
import { api, ApiError } from './api.js';
import { isSystemAdmin, useAuth } from './auth.js';

const SCOPE_LABELS: Record<AdminCliScope, string> = {
  'admin:self': '自身账号与改密',
  'admin:data:read': '查看后台数据与审计日志',
  'admin:members:read': '查看成员、部门与角色',
  'admin:members:write': '增改成员、部门、角色、OKR、任务复核与重置密码',
  'admin:data:delete': '执行受控删除与清理',
  'admin:site:write': '修改后台配置、工作台、接入源、推送、价值模型与站点路径',
  'admin:deploy': '发布与回滚前端页面',
};

/** 管理员 CLI 设备码确认页：由 boss-admin auth login 引导打开，展示申请设备与权限列表，确认后一次性下发令牌。 */
export function CliAuthPage() {
  const { me } = useAuth();
  const superAdmin = isSystemAdmin(me);
  const [params] = useSearchParams();
  const initialCode = (params.get('code') ?? '').trim().toUpperCase();
  const [code, setCode] = useState(initialCode);
  const [ttlDays, setTtlDays] = useState<string>('never');
  const [info, setInfo] = useState<{ deviceName: string; scopes: readonly AdminCliScope[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [approved, setApproved] = useState(false);
  const [busy, setBusy] = useState(false);
  const acting = useRef(false);

  useEffect(() => {
    if (!initialCode || !superAdmin) return;
    let active = true;
    void api<{ deviceName: string; scopes: readonly AdminCliScope[] }>(`/api/admin-cli/device/${encodeURIComponent(initialCode)}`)
      .then(result => { if (active) { setInfo(result); setError(null); } })
      .catch(failure => {
        if (!active) return;
        setError(failure instanceof ApiError && failure.status === 403 ? '当前账号权限不足，无法批准所请求的管理员权限' : '授权码无效或已过期，请重新运行 boss-admin auth login');
      });
    return () => { active = false; };
  }, [initialCode, superAdmin]);

  if (!superAdmin) {
    return (
      <section className="panel" aria-label="管理员 CLI 授权">
        <div className="panel-head"><h3>授权管理员 CLI（boss-admin）</h3></div>
        <div className="panel-body">
          <div className="form-error" role="alert">仅超级管理员可授权 boss-admin CLI 与页面在线发布，普通员工、部门负责人与非系统管理员无权操作。</div>
        </div>
      </section>
    );
  }

  async function inspect() {
    if (acting.current || !code.trim()) return;
    acting.current = true;
    setBusy(true);
    setError(null);
    try {
      setInfo(await api<{ deviceName: string; scopes: readonly AdminCliScope[] }>(`/api/admin-cli/device/${encodeURIComponent(code.trim().toUpperCase())}`));
    } catch (failure) {
      setInfo(null);
      setError(failure instanceof ApiError && failure.status === 403 ? '当前账号权限不足，无法批准所请求的管理员权限' : '授权码无效或已过期，请检查后重试');
    } finally {
      acting.current = false;
      setBusy(false);
    }
  }

  async function approve() {
    if (acting.current || !info) return;
    acting.current = true;
    setBusy(true);
    setError(null);
    try {
      await api('/api/admin-cli/device/approve', {
        method: 'POST',
        body: { userCode: code.trim().toUpperCase(), expiresInDays: ttlDays === 'never' ? null : Number(ttlDays) },
      });
      setApproved(true);
    } catch (failure) {
      setError(failure instanceof ApiError && failure.status === 403 ? '权限不足，无法批准授权' : '授权失败或授权码已过期');
    } finally {
      acting.current = false;
      setBusy(false);
    }
  }

  return (
    <section className="panel" aria-label="管理员 CLI 授权">
      <div className="panel-head"><h3>授权管理员 CLI（boss-admin）</h3></div>
      <div className="panel-body">
        {approved ? (
          <div className="info" role="status">已批准设备「{info?.deviceName}」的管理员 CLI 授权，请返回终端查看结果。</div>
        ) : (
          <>
            <div className="form-grid">
              <label className="field">授权码
                <input className="input num" aria-label="CLI 授权码" placeholder="XXXX-XXXX" value={code} disabled={busy} onChange={event => { setCode(event.target.value.toUpperCase()); setInfo(null); setError(null); }} />
              </label>
              <div className="field" style={{ alignSelf: 'end' }}>
                <button className="btn" type="button" disabled={busy || !code.trim()} onClick={() => void inspect()}>核对授权码</button>
              </div>
            </div>
            {info && (
              <div className="info" style={{ marginTop: 12 }}>
                <div><strong>申请设备：</strong>{info.deviceName}</div>
                <div style={{ marginTop: 8 }}><strong>申请权限：</strong></div>
                <div className="chips" style={{ marginTop: 6 }}>
                  {info.scopes.map(scope => <span key={scope} className="bd blue">{SCOPE_LABELS[scope] ?? scope}</span>)}
                </div>
                <label className="field" style={{ marginTop: 12, maxWidth: 280 }}>授权有效期
                  <select className="input" aria-label="CLI 授权有效期" value={ttlDays} disabled={busy} onChange={event => setTtlDays(event.target.value)}>
                    <option value="never">永不过期（推荐，手动吊销或改密失效）</option>
                    <option value="30">30 天</option>
                    <option value="90">90 天</option>
                    <option value="365">365 天</option>
                  </select>
                </label>
                <div className="form-actions" style={{ marginTop: 12 }}>
                  <button className="btn solid" type="button" disabled={busy} onClick={() => void approve()}>确认授权</button>
                </div>
              </div>
            )}
            {error && <div className="form-error" role="alert" style={{ marginTop: 12 }}>{error}</div>}
          </>
        )}
      </div>
    </section>
  );
}
