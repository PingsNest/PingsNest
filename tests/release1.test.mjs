import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import WebSocket from 'ws';

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://test:test@127.0.0.1:5432/test';
process.env.ENCRYPTION_SECRET = process.env.ENCRYPTION_SECRET || '0'.repeat(64);

const { filterPublicTargets, computeWeightedPortfolioSla } = await import('../dist-server/server/serviceGroups.js');
const { sanitizePublicTargetPayload, initWebSocketServer } = await import('../dist-server/server/ws.js');

// 1. SVG badge / public visibility privacy boundaries
const targets = [
  { id: 'pub-1', showOnPublicStatus: true },
  { id: 'pub-2', showOnPublicStatus: true },
  { id: 'priv-flag', showOnPublicStatus: false },
  { id: 'default-vis' },
];
assert.deepEqual(filterPublicTargets(targets, null).map(t => t.id), ['pub-1', 'pub-2', 'default-vis']);
assert.deepEqual(filterPublicTargets(targets, new Set(['pub-1', 'priv-flag'])).map(t => t.id), ['pub-1']);
assert.deepEqual(filterPublicTargets(targets, new Set([])), []);

// 2. Weighted portfolio SLA (must weight by check counts, never average %)
const weighted = computeWeightedPortfolioSla([
  { total: 100, up: 50, avgLatency: 500 },   // 50%
  { total: 900, up: 891, avgLatency: 100 },  // 99%
  { total: 0, up: 0, avgLatency: 0 },        // no checks
]);
assert.equal(weighted.total, 1000);
assert.equal(weighted.up, 941);
assert.equal(weighted.ratio, 94.1); // NOT average (50+99+100)/3 = 83%
assert.equal(weighted.avgLatency, 140);

const emptyWeighted = computeWeightedPortfolioSla([{ total: 0, up: 0 }]);
assert.equal(emptyWeighted.ratio, null);
assert.equal(emptyWeighted.avgLatency, null);

// 3. Public WebSocket payload sanitization (must strip private fields)
const sanitized = sanitizePublicTargetPayload({
  id: 't1',
  name: 'Public API',
  url: 'https://secret-internal.example.com/health?key=abc',
  method: 'POST',
  headers: '{"Authorization":"Bearer SECRET"}',
  body: '{"password":"pw"}',
  assertions: [{ type: 'body_regex', expectedValue: 'ok' }],
  steps: [{ name: 'login' }],
  lastStatusText: 'internal error trace',
  status: 'active',
  isUp: true,
  lastLatency: 84,
  lastCheck: '2027-01-02T00:00:00Z',
  recentPings: [{ isUp: true, latency: 84, timestamp: '2027-01-02T00:00:00Z' }],
});
assert.equal(sanitized.id, 't1');
assert.equal(sanitized.isUp, true);
assert.equal('url' in sanitized, false);
assert.equal('headers' in sanitized, false);
assert.equal('body' in sanitized, false);
assert.equal('assertions' in sanitized, false);
assert.equal('steps' in sanitized, false);
assert.equal('lastStatusText' in sanitized, false);

// 4. Static regression assertions on routes, branding, hash, fake metrics & docs
const serverIndex = fs.readFileSync('server/index.ts', 'utf8');
const idxAll = serverIndex.indexOf("app.get('/api/url-monitor/incidents/all'");
const idxParam = serverIndex.indexOf("app.get('/api/url-monitor/incidents/:id'");
assert.ok(idxAll > -1 && idxParam > -1 && idxAll < idxParam, 'incidents/all must be registered before incidents/:id');

const badgeRouteCount = (serverIndex.match(/\/api\/status\/badge\/:id\.svg/g) || []).length;
assert.equal(badgeRouteCount, 1, 'Expected exactly one /api/status/badge/:id.svg route');
assert.equal(serverIndex.includes('PINGSNES '), false, 'Found PINGSNES typo in server/index.ts');
assert.equal(serverIndex.includes("createHash('md5')"), false, 'MD5 hash still present in server/index.ts');
assert.equal(serverIndex.includes('TimescaleDB'), false, 'Stale TimescaleDB reference in server/index.ts');

const statusPortal = fs.readFileSync('src/components/StatusPortal.tsx', 'utf8');
assert.equal(statusPortal.includes('p90 is 34ms'), false, 'Hardcoded p90 metric still in StatusPortal.tsx');

const publicStatus = fs.readFileSync('src/components/PublicStatusPage.tsx', 'utf8');
assert.equal(publicStatus.includes('100% SLA uptime'), false, 'Hardcoded 100% SLA uptime still in PublicStatusPage.tsx');
assert.equal(publicStatus.includes('/ws/public'), true, 'PublicStatusPage.tsx must use /ws/public');

const readme = fs.readFileSync('README.md', 'utf8');
assert.equal(readme.includes('AWS SES'), false, 'Stale AWS SES mention in README.md');
assert.equal(readme.includes('LEGACY_AUTH_SALT'), false, 'Stale LEGACY_AUTH_SALT mention in README.md');
assert.equal(readme.includes('printed once to stdout'), false, 'Stale stdout password instruction in README.md');

// 5. Real WebSocket upgrade tests (/ws auth rejection, /ws/public accept, unknown path 404)
const srv = http.createServer();
initWebSocketServer(srv);
await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
const { port } = srv.address();

// 5a. /ws without token must close with 4401
const closeCode = await new Promise((resolve, reject) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  ws.on('close', code => resolve(code));
  ws.on('error', reject);
});
assert.equal(closeCode, 4401, '/ws without token must close with 4401');

// 5b. /ws/public accepts unauthenticated read-only connection and sends connected handshake
const pubMsg = await new Promise((resolve, reject) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/public`);
  ws.on('message', data => {
    const parsed = JSON.parse(data.toString());
    ws.close();
    resolve(parsed);
  });
  ws.on('error', reject);
});
assert.equal(pubMsg.type, 'connected');
assert.equal(pubMsg.scope, 'public');

// 5c. Unknown WS path rejected with 404
const unknownRejected = await new Promise(resolve => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/unknown`);
  ws.on('unexpected-response', (_req, res) => {
    resolve(res.statusCode);
    ws.terminate();
  });
  ws.on('error', () => resolve('error'));
});
assert.equal(unknownRejected, 404, 'Unknown WS upgrade path must return 404');

await new Promise(resolve => srv.close(resolve));
console.log('ALL_RELEASE_1_TESTS_PASSED');
process.exit(0);
