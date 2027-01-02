'use client';

import { useEffect, useState } from 'react';

type Worker = {
  workerId: string;
  workerVersion: string | null;
  status: 'registered' | 'online' | 'offline';
  capabilities: string[];
  connectedDevices: number | null;
  lastHeartbeat: number | null;
};
type Snapshot = { state: 'ready'; workers: Worker[] } | { state: 'unconfigured' };
type Reply = { success: true; data: Snapshot } | { success: false; errorMessage: string };
type Status = Snapshot | { state: 'loading' } | { state: 'error'; message: string };
const statusLabels = { online: '在线', registered: '等待心跳', offline: '离线' } as const;
const capabilityLabels: Record<string, string> = { 'phone-host.adb.v1': 'Phone Agent ADB 宿主', 'compare.v1': '比较 Worker' };
const date = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'medium', timeStyle: 'medium', timeZone: 'Asia/Shanghai',
});

export function StationsConsole() {
  const [revision, setRevision] = useState(0);
  const [status, setStatus] = useState<Status>({ state: 'loading' });
  const [updating, setUpdating] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const response = await fetch('/api/stations', { cache: 'no-store', signal: controller.signal });
        const result: Reply = await response.json();
        if (controller.signal.aborted) return;
        setStatus(result.success ? result.data : { state: 'error', message: result.errorMessage });
        if (response.status !== 401 && response.status !== 403) timer = setTimeout(load, 10_000);
      } catch {
        if (controller.signal.aborted) return;
        setStatus({ state: 'error', message: '暂时无法查询工位状态，请稍后刷新。' });
        timer = setTimeout(load, 10_000);
      } finally {
        if (!controller.signal.aborted) setUpdating(false);
      }
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [revision]);

  const workers = status.state === 'ready' ? status.workers : [];
  const online = workers.filter(worker => worker.status === 'online');
  const devices = online.reduce<number | null>((sum, worker) =>
    sum === null || worker.connectedDevices === null ? null : sum + worker.connectedDevices, 0);
  const total = (value: number) => status.state === 'ready' ? value.toLocaleString('zh-CN') : '—';

  return (
    <>
      <header className="stations-heading">
        <div><h1>工位状态</h1><p>查看共享工位的在线状态和最近心跳。</p></div>
        <button type="button" disabled={updating} onClick={() => { setUpdating(true); setRevision(value => value + 1); }}>
          {updating ? '正在刷新' : '刷新状态'}
        </button>
      </header>
      <dl className="stations-summary">
        <div><dt>工位总数</dt><dd>{total(workers.length)}</dd></div>
        <div><dt>在线工位</dt><dd>{total(online.length)}</dd></div>
        <div><dt>已连接设备</dt><dd>{devices === null ? '—' : total(devices)}</dd></div>
      </dl>
      <section className="stations-panel" aria-labelledby="stations-workers" aria-busy={updating}>
        <h2 id="stations-workers">工位列表</h2>
        {status.state === 'loading' && <p className="stations-state" role="status">正在查询工位状态…</p>}
        {status.state === 'unconfigured' && <p className="stations-state">工位服务尚未接入。</p>}
        {status.state === 'error' && <p className="stations-state" role="alert">{status.message}</p>}
        {status.state === 'ready' && workers.length === 0 && <p className="stations-state">当前没有工位登记。</p>}
        {workers.length > 0 && (
          <div className="stations-table-wrap" tabIndex={0} role="region" aria-labelledby="stations-workers">
            <table className="stations-table">
              <thead><tr>
                <th scope="col">工位</th><th scope="col">状态</th><th scope="col">能力</th><th scope="col">已连接设备</th>
                <th scope="col">Worker 版本</th><th scope="col">最近心跳（北京时间）</th>
              </tr></thead>
              <tbody>{workers.map(worker => (
                <tr key={worker.workerId}>
                  <th scope="row">{worker.workerId}</th>
                  <td><span className="stations-status" data-state={worker.status}>{statusLabels[worker.status]}</span></td>
                  <td>{worker.capabilities.map(value => capabilityLabels[value] ?? value).join('、') || '—'}</td>
                  <td>{worker.connectedDevices ?? (worker.status === 'online' ? '未上报' : '—')}</td><td>{worker.workerVersion ?? '—'}</td>
                  <td>{worker.lastHeartbeat === null ? '—' : <time dateTime={new Date(worker.lastHeartbeat).toISOString()}>{date.format(worker.lastHeartbeat)}</time>}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
