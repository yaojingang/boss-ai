import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api.js';
import { useAuth } from './auth.js';
import { Icon } from './icons.js';

/** 先同步本人日志，再按页面需要更新当天工作，最后重新读取当前筛选的数据。 */
export function useSyncRefresh({ loading, failed, scope, reload, updateDaily = false }: {
  loading: boolean; failed: boolean; scope: string; reload: () => void; updateDaily?: boolean;
}) {
  const { me } = useAuth();
  const [phase, setPhase] = useState<'collecting' | 'generating' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [completed, setCompleted] = useState(false);
  const [note, setNote] = useState('数据已刷新');
  const requestId = useRef(0);
  const acting = useRef(false);
  const owner = useRef(me.member.id);

  useEffect(() => {
    requestId.current += 1;
    acting.current = false;
    setPhase(null);
    setError(null);
    setCompleted(false);
    if (owner.current !== me.member.id) { owner.current = me.member.id; reload(); }
    return () => { requestId.current += 1; };
  }, [me.member.id, scope]);

  const run = async () => {
    if (acting.current || loading) return;
    const id = ++requestId.current;
    const memberId = me.member.id;
    const current = () => id === requestId.current;
    acting.current = true;
    setPhase('collecting');
    setError(null);
    setCompleted(false);
    setNote('数据已刷新');
    let synced = false;
    let warning: string | null = null;
    try {
      if (window.location.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]', '::1'].includes(window.location.hostname)) {
        const result = await api<{ rejected: number }>('/api/collector/sync', { method: 'POST' });
        if (!current()) return;
        if (result.rejected > 0) warning = '部分日志同步失败，已更新成功上传的数据，请重试';
      }
      synced = true;
      if (updateDaily) {
        setPhase('generating');
        const today = await api<{ date: string; member: { id: string }; digest: { status: 'draft' | 'confirmed' } | null }>('/api/digests');
        if (!current()) return;
        if (today.member.id !== memberId) { setError('登录账号已变更，请刷新页面后重试'); return; }
        if (today.digest?.status === 'confirmed') setNote('用量已刷新，已保留确认日报');
        else {
          const result = await api<{ digest?: { status: string } }>('/api/digests/generate', { method: 'POST', body: { date: today.date, memberId } });
          if (!current()) return;
          if (result.digest?.status === 'confirmed') setNote('用量已刷新，已保留确认日报');
        }
      }
      setError(warning);
      setCompleted(true);
      reload();
    } catch (problem) {
      if (!current()) return;
      const code = problem instanceof ApiError ? problem.code : '';
      const message = code === 'RATE_LIMITED' ? synced ? '任务与日报生成过于频繁，请稍后重试' : '采集过于频繁，请稍后重试'
        : synced ? '任务与日报更新失败，请重试'
          : code === 'LOCAL_COLLECTOR_NOT_CONFIGURED' ? '本机采集未启用，请先配置并配对采集器'
            : code === 'LOCAL_COLLECTOR_BUSY' ? '采集器正在同步，请稍后重试'
              : code === 'NOT_FOUND' ? '当前账号未绑定本机采集器，请使用绑定账号登录' : '日志同步失败，请稍后重试';
      setError([warning, message].filter(Boolean).join('；'));
      if (synced) { setCompleted(true); reload(); }
    } finally {
      if (current()) { acting.current = false; setPhase(null); }
    }
  };

  return {
    run, error, pending: phase !== null, disabled: phase !== null || loading,
    label: phase === 'collecting' ? '采集并同步中…' : phase === 'generating' ? '更新任务与日报中…' : loading && completed ? '刷新中…' : '刷新数据',
    status: completed && !loading && phase === null && !error ? failed ? '刷新失败，请重试' : note : '',
  };
}

export function RefreshButton({ refresh }: { refresh: ReturnType<typeof useSyncRefresh> }) {
  return <>
    <button className="btn" type="button" aria-label="刷新数据" aria-busy={refresh.disabled} disabled={refresh.disabled} onClick={() => void refresh.run()}><Icon name="refresh" />{refresh.label}</button>
    <span className="muted" role="status" style={{ alignSelf: 'center' }}>{refresh.status}</span>
  </>;
}
