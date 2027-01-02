const labels = { online: '在线', registered: '等待心跳', offline: '离线' };
const capabilityLabels = { 'phone-host.adb.v1': 'Phone Agent ADB 宿主', 'compare.v1': '比较 Worker' };

function stationRow({ workerId, status, metrics, capabilities = [], workerVersion, lastHeartbeat }) {
  // IDs and versions are limited to ASCII identifiers at configuration and registration.
  const time = lastHeartbeat === null ? '尚未收到' : new Date(lastHeartbeat).toISOString().slice(0, 19).replace('T', ' ');
  return `<tr>
    <th scope="row">${workerId}<small>${workerVersion ? 'v' + workerVersion : '尚未注册'}</small></th>
    <td data-label="状态"><span class="${status}">${labels[status]}</span></td>
    <td data-label="能力">${capabilities.map(value => capabilityLabels[value] ?? value).join('、') || '—'}</td>
    <td data-label="Android 连接数">${metrics?.connectedDevices ?? (status === 'online' ? '未上报' : '—')}</td>
    <td data-label="CPU">${metrics ? metrics.cpu + '%' : '—'}</td>
    <td data-label="内存">${metrics ? metrics.memory + '%' : '—'}</td>
    <td data-label="最近心跳 UTC">${time}</td>
  </tr>`;
}

export function renderStatus(workers) {
  const online = workers.filter(w => w.status === 'online');
  const devices = online.some(w => w.metrics.connectedDevices === null) ? '—'
    : online.reduce((sum, w) => sum + w.metrics.connectedDevices, 0);
  return `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>工位状态 · Koko Station · 小可工位</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f5f7fb;color:#182943;font:15px/1.55 system-ui,sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1096px;margin:auto;padding:0 32px 48px}
header,section{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
header{padding:25px 0;border-bottom:1px solid #dce2eb}
b{font-size:19px;display:flex;align-items:center;gap:10px}
b:before{content:"";width:19px;height:17px;border:6px solid #2555cf;border-radius:7px;box-shadow:inset 0 -5px #72e5ce}
section{margin:44px 0 24px}
h1{font-size:29px;margin:0;letter-spacing:.03em}
small,p,thead{color:#53647e;font-size:13px}
small{display:block;font-weight:400}
p{margin:18px 0}
strong{font-size:21px;margin:0 5px}
table{width:100%;border-collapse:separate;border-spacing:0;background:white;border:1px solid #dce2eb;border-radius:16px;overflow:hidden}
th,td{text-align:left;padding:19px 15px;overflow-wrap:anywhere}
th:first-child{padding-left:24px;max-width:260px}
thead{background:#ecf0f7}
thead th{font-weight:500;padding-block:12px}
tbody tr+tr>*{border-top:1px solid #e8edf3}
span{background:#eff2f6;color:#56657b;border-radius:20px;padding:4px 10px;font-size:13px;white-space:nowrap}
span:before{content:"";display:inline-block;width:7px;height:7px;background:currentColor;border-radius:50%;margin-right:6px;vertical-align:2px}
.online{color:#006850;background:#dcf7ee}
.registered{color:#8a5100;background:#fff2d9}
@media(max-width:800px){
main{padding:0 16px 32px}section{margin:24px 0 18px;gap:8px}h1{font-size:24px}
table,tbody,tr{display:block}thead{position:absolute;clip-path:inset(100%);width:1px;overflow:hidden}
tr{padding:15px}tr+tr{border-top:1px solid #dce2eb}tbody tr+tr>*{border:0}
th:first-child,td{padding:5px 0;display:flex;align-items:center;justify-content:space-between;gap:14px;max-width:none}
td:before{content:attr(data-label);color:#53647e;font-size:13px}}
</style>
<main>
<header><b>Koko Station · 小可工位</b><small>每 10 秒自动刷新</small></header>
<section><h1>工位状态</h1><div>在线 <strong>${online.length} / ${workers.length}</strong>　Android 连接数 <strong>${devices}</strong></div></section>
<table aria-label="工位列表">
<thead><tr><th>工位 / 版本</th><th>状态</th><th>能力</th><th>Android 连接数</th><th>CPU</th><th>内存</th><th>最近心跳 UTC</th></tr></thead>
<tbody>${workers.map(stationRow).join('')}</tbody></table>
<p>连接数来自在线工位的 ADB 上报，包含真机和模拟器。有在线工位未上报时不显示合计。设备连接后仍需单独确认是否可用。</p>
</main></html>`;
}
