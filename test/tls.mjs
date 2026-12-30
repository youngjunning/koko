import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function ephemeralTls(t) {
  const directory = mkdtempSync(join(tmpdir(), 'koko-worker-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const key = join(directory, 'key.pem');
  const cert = join(directory, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', key, '-out', cert, '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1'],
  { stdio: 'ignore' });
  const tokenFile = join(directory, 'worker-token');
  writeFileSync(tokenFile, 'fixture-worker\n', { mode: 0o600 });
  return { options: { key: readFileSync(key), cert: readFileSync(cert) }, key, cert, tokenFile };
}
