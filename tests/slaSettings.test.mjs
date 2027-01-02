import assert from 'node:assert/strict';

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://test:test@127.0.0.1:5432/test';
process.env.ENCRYPTION_SECRET = process.env.ENCRYPTION_SECRET || '0'.repeat(64);

const {
  isValidIsoDate,
  validateSlaSettingsInput,
  buildErrorBudget,
  groupIntoBuckets,
} = await import('../dist-server/server/slaSettings.js');

// 1. Date validation
assert.equal(isValidIsoDate('2026-01-15'), true);
assert.equal(isValidIsoDate('2026-02-30'), false);
assert.equal(isValidIsoDate('2026/01/15'), false);
assert.equal(isValidIsoDate('invalid'), false);

// 2. Settings validation
assert.equal(validateSlaSettingsInput({ slaTarget: 99.95, sliTarget: 99.99, scanStartDate: '2026-01-01' }).ok, true);
assert.equal(validateSlaSettingsInput({ slaTarget: 99.9, sliTarget: 99.9, scanStartDate: '' }).ok, true);
assert.equal(validateSlaSettingsInput({ slaTarget: 0, sliTarget: 99.9 }).ok, false);
assert.equal(validateSlaSettingsInput({ slaTarget: 101, sliTarget: 99.9 }).ok, false);
assert.equal(validateSlaSettingsInput({ slaTarget: 99.9, sliTarget: 99.9, scanStartDate: '2026-02-30' }).ok, false);

// 3. Error budget math (30 days = 2,592,000s; 99.9% allows 2,592s)
const healthy = buildErrorBudget(30 * 86400, 99.9, 600);
assert.equal(healthy.allowedDownSec, 2592);
assert.equal(healthy.remainingBudgetSec, 1992);
assert.equal(healthy.status, 'HEALTHY');

const atRisk = buildErrorBudget(30 * 86400, 99.9, 2000);
assert.equal(atRisk.status, 'AT_RISK');

const exhausted = buildErrorBudget(30 * 86400, 99.9, 3000);
assert.equal(exhausted.remainingBudgetSec, 0);
assert.equal(exhausted.status, 'EXHAUSTED');

// 4. Weighted bucket grouping (Month / Quarter / Half / Year) + scanStartDate filter
const dailyRows = [
  { date: '2026-01-10', totalChecks: 100, upChecks: 50, totalLatencyMs: 10000, downtimeSec: 0 }, // 50% (before scanStartDate when filtered)
  { date: '2026-02-10', totalChecks: 900, upChecks: 891, totalLatencyMs: 90000, downtimeSec: 0 }, // 99%
  { date: '2026-04-10', totalChecks: 100, upChecks: 100, totalLatencyMs: 5000, downtimeSec: 0 }, // 100%
  { date: '2026-08-10', totalChecks: 100, upChecks: 98, totalLatencyMs: 8000, downtimeSec: 0 }, // 98%
];
const incidents = [
  { startMs: Date.parse('2026-02-10T10:00:00Z'), endMs: Date.parse('2026-02-10T10:10:00Z') }, // 600s
  { startMs: Date.parse('2026-02-10T10:05:00Z'), endMs: Date.parse('2026-02-10T10:10:00Z') }, // overlapping!
];
const nowMs = Date.parse('2026-09-01T00:00:00Z');

// Weighted Q1 2026 = (50 + 891) / (100 + 900) = 941 / 1000 = 94.1% (NOT average of 50% and 99% = 74.5%)
const qNoFilter = groupIntoBuckets(dailyRows, incidents, 'quarter', 99.9, 99.5, null, nowMs);
const q1 = qNoFilter.find(r => r.key === '2026-Q1');
assert.ok(q1);
assert.equal(q1.availabilityPercent, 94.1);
assert.equal(q1.downtimeSec, 600); // overlapping incident counted once!
assert.equal(q1.slaMet, false);

// With scanStartDate = 2026-02-01, January row is excluded → Q1 is 891/900 = 99%
const qFiltered = groupIntoBuckets(dailyRows, incidents, 'quarter', 99.0, 99.5, '2026-02-01', nowMs);
const q1Filtered = qFiltered.find(r => r.key === '2026-Q1');
assert.ok(q1Filtered);
assert.equal(q1Filtered.availabilityPercent, 99);
assert.equal(q1Filtered.slaMet, true);
assert.equal(q1Filtered.sliMet, false);

// 6-Month grouping (H1 = Q1 + Q2, H2 = Aug)
const halves = groupIntoBuckets(dailyRows, incidents, 'half', 99.9, 99.9, '2026-02-01', nowMs);
const h1 = halves.find(r => r.key === '2026-H1');
const h2 = halves.find(r => r.key === '2026-H2');
assert.ok(h1 && h2);
assert.equal(h1.totalChecks, 1000);
assert.equal(h1.upChecks, 991);
assert.equal(h1.availabilityPercent, 99.1);
assert.equal(h2.availabilityPercent, 98);

// Yearly grouping
const years = groupIntoBuckets(dailyRows, incidents, 'year', 99.9, 99.9, '2026-02-01', nowMs);
const y2026 = years.find(r => r.key === '2026');
assert.ok(y2026);
assert.equal(y2026.totalChecks, 1100);
assert.equal(y2026.upChecks, 1089);
assert.equal(y2026.availabilityPercent, 99);

console.log('ALL_SLA_SETTINGS_TESTS_PASSED');
