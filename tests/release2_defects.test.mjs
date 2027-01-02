import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

// Required env guards before importing any server modules that transitively read config
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://test:test@127.0.0.1:5432/test_pingsnest';
process.env.ENCRYPTION_SECRET = process.env.ENCRYPTION_SECRET || '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const {
  SSL_ALERT_THRESHOLDS,
  checkSslAlertThreshold,
  parseSanDomains,
  extractPhaseTimings,
} = await import('../dist-server/server/diagnostics.js');

// 1. SSL expiry alert thresholds & deduplication
assert.deepEqual(SSL_ALERT_THRESHOLDS, [30, 14, 7, 1]);

assert.deepEqual(checkSslAlertThreshold(null, null), { shouldAlert: false, threshold: null, resetLastAlertDays: false });
assert.deepEqual(checkSslAlertThreshold(undefined, 14), { shouldAlert: false, threshold: 14, resetLastAlertDays: false });

// Healthy cert (>30 days) resets any prior alert watermark
assert.deepEqual(checkSslAlertThreshold(90, 7), { shouldAlert: false, threshold: null, resetLastAlertDays: true });
assert.deepEqual(checkSslAlertThreshold(31, 30), { shouldAlert: false, threshold: null, resetLastAlertDays: true });
assert.deepEqual(checkSslAlertThreshold(31, null), { shouldAlert: false, threshold: null, resetLastAlertDays: false });

// Initial crossing into 30d window
assert.deepEqual(checkSslAlertThreshold(30, null), { shouldAlert: true, threshold: 30, resetLastAlertDays: false });
assert.deepEqual(checkSslAlertThreshold(25, null), { shouldAlert: true, threshold: 30, resetLastAlertDays: false });

// Duplicate suppression within same threshold band
assert.deepEqual(checkSslAlertThreshold(24, 30), { shouldAlert: false, threshold: 30, resetLastAlertDays: false });
assert.deepEqual(checkSslAlertThreshold(15, 30), { shouldAlert: false, threshold: 30, resetLastAlertDays: false });

// Escalating crossings: 14 -> 7 -> 1
assert.deepEqual(checkSslAlertThreshold(14, 30), { shouldAlert: true, threshold: 14, resetLastAlertDays: false });
assert.deepEqual(checkSslAlertThreshold(10, 14), { shouldAlert: false, threshold: 14, resetLastAlertDays: false });
assert.deepEqual(checkSslAlertThreshold(7, 14), { shouldAlert: true, threshold: 7, resetLastAlertDays: false });
assert.deepEqual(checkSslAlertThreshold(2, 7), { shouldAlert: false, threshold: 7, resetLastAlertDays: false });
assert.deepEqual(checkSslAlertThreshold(1, 7), { shouldAlert: true, threshold: 1, resetLastAlertDays: false });
assert.deepEqual(checkSslAlertThreshold(1, 1), { shouldAlert: false, threshold: 1, resetLastAlertDays: false });

// Expired cert (negative days) triggers lowest bucket once
assert.deepEqual(checkSslAlertThreshold(-2, null), { shouldAlert: true, threshold: 1, resetLastAlertDays: false });
assert.deepEqual(checkSslAlertThreshold(-2, 1), { shouldAlert: false, threshold: 1, resetLastAlertDays: false });

// Renewed cert resets cleanly
assert.deepEqual(checkSslAlertThreshold(60, 1), { shouldAlert: false, threshold: null, resetLastAlertDays: true });

// Direct jump to urgent bucket (e.g. newly added cert expiring in 5 days)
assert.deepEqual(checkSslAlertThreshold(5, null), { shouldAlert: true, threshold: 7, resetLastAlertDays: false });

// 2. parseSanDomains: DNS + IP entries, dedup, cap, malformed/empty
assert.deepEqual(parseSanDomains(undefined), []);
assert.deepEqual(parseSanDomains(''), []);
assert.deepEqual(
  parseSanDomains('DNS:example.com, DNS:www.example.com, IP Address:1.2.3.4, DNS:example.com, URI:https://ignored.test'),
  ['example.com', 'www.example.com', '1.2.3.4']
);
const manySans = Array.from({ length: 40 }, (_, i) => `DNS:sub${i}.example.com`).join(', ');
const parsedMany = parseSanDomains(manySans);
assert.equal(parsedMany.length, 25);
assert.equal(parsedMany[0], 'sub0.example.com');

// 3. extractPhaseTimings: HTTPS, HTTP, missing marks, clamping
const ms = (n) => BigInt(n) * 1_000_000n;
const httpsTimings = extractPhaseTimings({
  startNs: ms(0),
  lookupNs: ms(12),
  connectNs: ms(32),
  secureConnectNs: ms(68),
  firstByteNs: ms(118),
  isHttps: true,
});
assert.deepEqual(httpsTimings, {
  dnsLatency: 12,
  tcpLatency: 20,
  tlsLatency: 36,
  ttfbLatency: 50,
  totalLatency: 118,
});

const httpTimings = extractPhaseTimings({
  startNs: ms(100),
  lookupNs: ms(108),
  connectNs: ms(128),
  firstByteNs: ms(158),
  isHttps: false,
});
assert.deepEqual(httpTimings, {
  dnsLatency: 8,
  tcpLatency: 20,
  tlsLatency: null,
  ttfbLatency: 30,
  totalLatency: 58,
});

const partialTimings = extractPhaseTimings({
  startNs: ms(50),
  lookupNs: ms(40), // negative delta clamped to 0
  isHttps: true,
});
assert.deepEqual(partialTimings, {
  dnsLatency: 0,
  tcpLatency: null,
  tlsLatency: null,
  ttfbLatency: null,
  totalLatency: 0,
});

// 4. Dead discordUrl column is no longer written by server/notifications.ts
const notifSrc = fs.readFileSync(path.join(repoRoot, 'server/notifications.ts'), 'utf8');
assert.ok(
  !notifSrc.includes('discordUrl'),
  'Expected server/notifications.ts to stop referencing dead discordUrl column'
);

// 5. Redis pub/sub clients attach error handlers to prevent unhandled ECONNREFUSED crashes
const wsSrc = fs.readFileSync(path.join(repoRoot, 'server/ws.ts'), 'utf8');
assert.ok(wsSrc.includes("pubClient.on('error'"), 'Expected pubClient error handler in server/ws.ts');
assert.ok(wsSrc.includes("subClient.on('error'"), 'Expected subClient error handler in server/ws.ts');

console.log('ALL_RELEASE_2_DEFECT_TESTS_PASSED');
