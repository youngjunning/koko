export function sendStations(res, workers) {
  const snapshot = workers.map(({ metrics, workerId, status, workerVersion, capabilities, lastHeartbeat }) => ({
    workerId, status, workerVersion, capabilities, lastHeartbeat,
    connectedDevices: status === 'online' ? metrics?.connectedDevices ?? null : null,
  }));
  return res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
  }).end(JSON.stringify({ success: true, data: { state: 'ready', workers: snapshot } }));
}

export function isNextAsset(path) {
  return path.startsWith('/_next/static/') && path.slice('/_next/static/'.length).split('/').every(
    segment => /^[a-zA-Z0-9_.-]+$/.test(segment) && segment !== '.' && segment !== '..'
  );
}

export function redirectToStations(res) {
  return res.writeHead(307, { Location: '/stations', 'Cache-Control': 'no-store' }).end();
}

export function serveStationsPage(req, res, handler) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return handler(req, res);
}
