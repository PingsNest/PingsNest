import assert from 'node:assert/strict';

// Provide dummy env vars purely so db.ts import guard passes without connecting to Postgres
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://test:test@127.0.0.1:5432/test';
process.env.ENCRYPTION_SECRET = process.env.ENCRYPTION_SECRET || '0'.repeat(64);

const {
  calculateServiceGroupHealth,
  mergeDowntimeIntervals,
  slugifyGroupName,
} = await import('../dist-server/server/serviceGroups.js');

const up = (isCritical = false, lat = 100) => ({
  status: 'active',
  isUp: true,
  lastCheck: '2027-01-01T00:00:00Z',
  isCritical,
  lastLatency: lat,
});
const down = (isCritical = false, lat = 500) => ({
  status: 'active',
  isUp: false,
  lastCheck: '2027-01-01T00:00:00Z',
  isCritical,
  lastLatency: lat,
});
const paused = (isCritical = false) => ({
  status: 'paused',
  isUp: false,
  lastCheck: '2027-01-01T00:00:00Z',
  isCritical,
  lastLatency: null,
});
const unknown = (isCritical = false) => ({
  status: 'active',
  isUp: null,
  lastCheck: null,
  isCritical,
  lastLatency: null,
});

// 1. Empty and paused / unknown states
assert.equal(calculateServiceGroupHealth([], 'STRICT').status, 'NO_DATA');
assert.equal(calculateServiceGroupHealth([paused(), paused(true)], 'STRICT').status, 'PAUSED');
assert.equal(calculateServiceGroupHealth([unknown(), unknown(true)], 'STRICT').status, 'NO_DATA');
assert.equal(calculateServiceGroupHealth([unknown(true)], 'CRITICAL_ONLY').status, 'NO_DATA');

// Never treat unknown as UP
const partialUnknown = calculateServiceGroupHealth([up(), unknown()], 'STRICT');
assert.equal(partialUnknown.status, 'DEGRADED');
assert.equal(partialUnknown.upComponents, 1);
assert.equal(partialUnknown.unknownComponents, 1);

// 2. STRICT policy
assert.equal(calculateServiceGroupHealth([up(), up(), up()], 'STRICT').status, 'OPERATIONAL');
assert.equal(calculateServiceGroupHealth([up(), down(), up()], 'STRICT').status, 'DEGRADED');
assert.equal(calculateServiceGroupHealth([down(true), up(), up()], 'STRICT').status, 'DEGRADED');
assert.equal(calculateServiceGroupHealth([down(), down()], 'STRICT').status, 'MAJOR_OUTAGE');
assert.equal(calculateServiceGroupHealth([down(), paused()], 'STRICT').status, 'MAJOR_OUTAGE');
assert.equal(calculateServiceGroupHealth([up(), paused()], 'STRICT').status, 'OPERATIONAL');

// 3. CRITICAL_ONLY policy
assert.equal(calculateServiceGroupHealth([up(true), down(false)], 'CRITICAL_ONLY').status, 'OPERATIONAL');
assert.equal(calculateServiceGroupHealth([up(true), down(true), up(false)], 'CRITICAL_ONLY').status, 'DEGRADED');
assert.equal(calculateServiceGroupHealth([down(true), up(false), up(false)], 'CRITICAL_ONLY').status, 'MAJOR_OUTAGE');
// Falls back to all active when no components marked critical
assert.equal(calculateServiceGroupHealth([up(false), down(false)], 'CRITICAL_ONLY').status, 'DEGRADED');
assert.equal(calculateServiceGroupHealth([down(false), down(false)], 'CRITICAL_ONLY').status, 'MAJOR_OUTAGE');

// 4. DEGRADED_OK policy
assert.equal(calculateServiceGroupHealth([up(true), up(false)], 'DEGRADED_OK').status, 'OPERATIONAL');
assert.equal(calculateServiceGroupHealth([up(true), down(false)], 'DEGRADED_OK').status, 'DEGRADED');
assert.equal(calculateServiceGroupHealth([down(true), up(false)], 'DEGRADED_OK').status, 'MAJOR_OUTAGE');
assert.equal(calculateServiceGroupHealth([down(false), down(false)], 'DEGRADED_OK').status, 'MAJOR_OUTAGE');

// 5. Latency average ignores null/paused
const latRes = calculateServiceGroupHealth([up(false, 120), up(false, 150), up(false, 165), paused()], 'STRICT');
assert.equal(latRes.avgLatency, 145);
assert.equal(latRes.totalComponents, 4);
assert.equal(latRes.activeComponents, 3);
assert.equal(latRes.pausedComponents, 1);

// 6. Overlapping downtime interval merging (no double counting!)
assert.equal(mergeDowntimeIntervals([]), 0);
// Completely overlapping 10-min + 5-min outage = 600s (NOT 900s)
assert.equal(
  mergeDowntimeIntervals([
    { startMs: 0, endMs: 600_000 },
    { startMs: 120_000, endMs: 420_000 },
  ]),
  600
);
// Partially overlapping + disjoint: [0, 100s] U [60s, 180s] U [300s, 360s] = 180 + 60 = 240s
assert.equal(
  mergeDowntimeIntervals([
    { startMs: 0, endMs: 100_000 },
    { startMs: 60_000, endMs: 180_000 },
    { startMs: 300_000, endMs: 360_000 },
  ]),
  240
);
// Clipping to reporting window [100s, 200s]
assert.equal(
  mergeDowntimeIntervals([{ startMs: 0, endMs: 300_000 }], 100_000, 200_000),
  100
);

// 7. Slug generation
assert.equal(slugifyGroupName('Product XYZ'), 'product-xyz');
assert.equal(slugifyGroupName('  API Gateway / Auth v2!  '), 'api-gateway-auth-v2');
assert.equal(slugifyGroupName('---'), 'service-group');

console.log('ALL_SERVICE_GROUP_TESTS_PASSED');
