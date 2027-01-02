import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://test:test@127.0.0.1:5432/test_pingsnest';
process.env.ENCRYPTION_SECRET = process.env.ENCRYPTION_SECRET || '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const { requireAuth, requireOperator, requireAdmin } = await import('../dist-server/server/middleware/auth.js');

function createMockRes() {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (payload) => { res.body = payload; return res; };
  return res;
}

// 1. requireAuth rejects missing Authorization header
{
  const req = { headers: {} };
  const res = createMockRes();
  let calledNext = false;
  await requireAuth(req, res, () => { calledNext = true; });
  assert.equal(calledNext, false);
  assert.equal(res.statusCode, 401);
}

// 2. requireOperator enforces role
{
  const resViewer = createMockRes();
  let nextViewer = false;
  requireOperator({ userObj: { role: 'viewer' } }, resViewer, () => { nextViewer = true; });
  assert.equal(nextViewer, false);
  assert.equal(resViewer.statusCode, 403);

  const resOp = createMockRes();
  let nextOp = false;
  requireOperator({ userObj: { role: 'operator' } }, resOp, () => { nextOp = true; });
  assert.equal(nextOp, true);

  const resAdmin = createMockRes();
  let nextAdmin = false;
  requireOperator({ userObj: { role: 'admin' } }, resAdmin, () => { nextAdmin = true; });
  assert.equal(nextAdmin, true);
}

// 3. requireAdmin enforces admin role
{
  const resOp = createMockRes();
  let nextOp = false;
  requireAdmin({ userObj: { role: 'operator' } }, resOp, () => { nextOp = true; });
  assert.equal(nextOp, false);
  assert.equal(resOp.statusCode, 403);

  const resAdmin = createMockRes();
  let nextAdmin = false;
  requireAdmin({ userObj: { role: 'admin' } }, resAdmin, () => { nextAdmin = true; });
  assert.equal(nextAdmin, true);
}

// 4. server/index.ts consolidates auth middleware and removes stale UA
const serverIndex = fs.readFileSync(path.join(repoRoot, 'server/index.ts'), 'utf8');
assert.ok(serverIndex.includes("from './middleware/auth.js'"));
assert.ok(!serverIndex.includes('function requireAuth('));
assert.ok(!serverIndex.includes('function requireOperator('));
assert.ok(!serverIndex.includes('function requireAdmin('));
assert.ok(!serverIndex.includes('API-Gateway-Monitor-Synthetics/1.0'));
assert.ok(serverIndex.includes('PingsNest-Synthetics/1.0'));

// 5. UrlMonitor.tsx uses shared MonitorContext WS instead of opening a duplicate socket
const urlMonitorSrc = fs.readFileSync(path.join(repoRoot, 'src/components/UrlMonitor.tsx'), 'utf8');
assert.ok(!urlMonitorSrc.includes('new WebSocket('));
assert.ok(urlMonitorSrc.includes('useMonitor()'));

// 6. useWebSocket.ts tracks explicitToken and MonitorContext exposes syncAuthToken
const wsHookSrc = fs.readFileSync(path.join(repoRoot, 'src/hooks/useWebSocket.ts'), 'utf8');
assert.ok(wsHookSrc.includes('explicitToken'));
assert.ok(wsHookSrc.includes('retryDelay * 2'));
const ctxSrc = fs.readFileSync(path.join(repoRoot, 'src/context/MonitorContext.tsx'), 'utf8');
assert.ok(ctxSrc.includes('syncAuthToken'));

// 7. Stale package name & metrics labels cleaned up
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
assert.equal(pkg.name, 'pingsnest');
const metricsSrc = fs.readFileSync(path.join(repoRoot, 'server/metrics.ts'), 'utf8');
assert.ok(!metricsSrc.includes('API Gateway Monitor'));
assert.ok(!metricsSrc.includes('TimescaleDB'));

console.log('ALL_RELEASE_3_CLEANUP_TESTS_PASSED');
