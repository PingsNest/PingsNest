import { query } from './db.js';
import { mergeDowntimeIntervals } from './serviceGroups.js';

export interface SlaSettings {
  slaTarget: number;
  sliTarget: number;
  scanStartDate: string | null; // YYYY-MM-DD or null for all history
  updatedAt: string | null;
}

export interface ErrorBudget {
  windowSec: number;
  targetPercent: number;
  allowedDownSec: number;
  consumedDownSec: number;
  remainingBudgetSec: number;
  remainingBudgetPercent: number;
  consumedBudgetPercent: number;
  status: 'HEALTHY' | 'AT_RISK' | 'EXHAUSTED';
}

export interface SlaBucketRow {
  key: string;
  label: string;
  startDate: string;
  endDate: string;
  totalChecks: number;
  upChecks: number;
  availabilityPercent: number | null;
  avgLatency: number;
  downtimeSec: number;
  slaMet: boolean | null;
  sliMet: boolean | null;
  slaBudget: ErrorBudget;
  sliBudget: ErrorBudget;
}

export interface DailyAggregateRow {
  date: string; // YYYY-MM-DD
  totalChecks: number;
  upChecks: number;
  totalLatencyMs: number;
  downtimeSec: number;
}

export interface IncidentSpan {
  startMs: number;
  endMs: number;
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isValidIsoDate(val: unknown): val is string {
  if (typeof val !== 'string') return false;
  const match = DATE_RE.exec(val.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

export function validateSlaSettingsInput(input: {
  slaTarget?: unknown;
  sliTarget?: unknown;
  scanStartDate?: unknown;
}): { ok: true; value: { slaTarget: number; sliTarget: number; scanStartDate: string | null } } | { ok: false; error: string } {
  const slaTarget = input.slaTarget === undefined || input.slaTarget === '' ? 99.9 : Number(input.slaTarget);
  const sliTarget = input.sliTarget === undefined || input.sliTarget === '' ? 99.9 : Number(input.sliTarget);

  if (!Number.isFinite(slaTarget) || slaTarget <= 0 || slaTarget > 100) {
    return { ok: false, error: 'SLA target must be a number greater than 0 and at most 100.' };
  }
  if (!Number.isFinite(sliTarget) || sliTarget <= 0 || sliTarget > 100) {
    return { ok: false, error: 'SLI target must be a number greater than 0 and at most 100.' };
  }

  let scanStartDate: string | null = null;
  if (input.scanStartDate !== undefined && input.scanStartDate !== null && String(input.scanStartDate).trim() !== '') {
    const trimmed = String(input.scanStartDate).trim();
    if (!isValidIsoDate(trimmed)) {
      return { ok: false, error: 'scanStartDate must be a valid YYYY-MM-DD date.' };
    }
    scanStartDate = trimmed;
  }

  return {
    ok: true,
    value: {
      slaTarget: Math.round(slaTarget * 10000) / 10000,
      sliTarget: Math.round(sliTarget * 10000) / 10000,
      scanStartDate,
    },
  };
}

export function buildErrorBudget(
  windowSec: number,
  targetPercent: number,
  consumedDownSec: number
): ErrorBudget {
  const safeWindow = Math.max(0, Math.round(windowSec));
  const safeConsumed = Math.max(0, Math.round(consumedDownSec));
  const allowedDownSec = Math.round(safeWindow * ((100 - targetPercent) / 100));
  const remainingBudgetSec = Math.max(0, allowedDownSec - safeConsumed);

  let remainingBudgetPercent = 100;
  let consumedBudgetPercent = 0;

  if (allowedDownSec === 0) {
    remainingBudgetPercent = safeConsumed === 0 ? 100 : 0;
    consumedBudgetPercent = safeConsumed === 0 ? 0 : 100;
  } else {
    remainingBudgetPercent = Math.max(0, Math.round((remainingBudgetSec / allowedDownSec) * 10000) / 100);
    consumedBudgetPercent = Math.min(100, Math.round((safeConsumed / allowedDownSec) * 10000) / 100);
  }

  let status: ErrorBudget['status'] = 'HEALTHY';
  if (safeConsumed > allowedDownSec || (allowedDownSec > 0 && remainingBudgetPercent <= 0)) {
    status = 'EXHAUSTED';
  } else if (remainingBudgetPercent < 30) {
    status = 'AT_RISK';
  }

  return {
    windowSec: safeWindow,
    targetPercent,
    allowedDownSec,
    consumedDownSec: safeConsumed,
    remainingBudgetSec,
    remainingBudgetPercent,
    consumedBudgetPercent,
    status,
  };
}

export async function getSlaSettings(): Promise<SlaSettings> {
  try {
    const { rows } = await query(`SELECT * FROM sla_settings WHERE id = 'default' LIMIT 1`);
    if (rows.length > 0) {
      const r = rows[0];
      const rawDate = r.scanStartDate;
      let dateStr: string | null = null;
      if (rawDate instanceof Date) dateStr = rawDate.toISOString().slice(0, 10);
      else if (typeof rawDate === 'string' && rawDate.trim()) dateStr = rawDate.trim().slice(0, 10);
      return {
        slaTarget: Number(r.slaTarget) || 99.9,
        sliTarget: Number(r.sliTarget) || 99.9,
        scanStartDate: dateStr,
        updatedAt: r.updatedAt instanceof Date ? r.updatedAt.toISOString() : r.updatedAt || null,
      };
    }
  } catch {}
  return { slaTarget: 99.9, sliTarget: 99.9, scanStartDate: null, updatedAt: null };
}

export async function saveSlaSettings(input: {
  slaTarget: number;
  sliTarget: number;
  scanStartDate: string | null;
}): Promise<SlaSettings> {
  const { rows } = await query(
    `INSERT INTO sla_settings (id, "slaTarget", "sliTarget", "scanStartDate", "updatedAt")
     VALUES ('default', $1, $2, $3, NOW())
     ON CONFLICT (id) DO UPDATE SET
       "slaTarget" = EXCLUDED."slaTarget",
       "sliTarget" = EXCLUDED."sliTarget",
       "scanStartDate" = EXCLUDED."scanStartDate",
       "updatedAt" = NOW()
     RETURNING *`,
    [input.slaTarget, input.sliTarget, input.scanStartDate]
  );
  const r = rows[0];
  const rawDate = r.scanStartDate;
  return {
    slaTarget: Number(r.slaTarget),
    sliTarget: Number(r.sliTarget),
    scanStartDate: rawDate instanceof Date ? rawDate.toISOString().slice(0, 10) : rawDate ? String(rawDate).slice(0, 10) : null,
    updatedAt: r.updatedAt instanceof Date ? r.updatedAt.toISOString() : String(r.updatedAt),
  };
}

function formatMonthLabel(year: number, month: number): string {
  const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${names[month - 1]} ${year}`;
}

function lastDayOfMonth(year: number, month: number): string {
  const d = new Date(Date.UTC(year, month, 0));
  return d.toISOString().slice(0, 10);
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function computeBucketBounds(
  granularity: 'month' | 'quarter' | 'half' | 'year',
  key: string
): { label: string; startDate: string; endDate: string; windowSec: number } {
  const now = new Date();
  const todayStr = now.toISOString().slice(0, 10);
  const nowMs = now.getTime();

  let startDate = todayStr;
  let endDate = todayStr;
  let label = key;

  if (granularity === 'month') {
    const [y, m] = key.split('-').map(Number);
    startDate = `${y}-${pad2(m)}-01`;
    endDate = lastDayOfMonth(y, m);
    label = formatMonthLabel(y, m);
  } else if (granularity === 'quarter') {
    const [yStr, qStr] = key.split('-Q');
    const y = Number(yStr);
    const q = Number(qStr);
    const startM = (q - 1) * 3 + 1;
    const endM = startM + 2;
    startDate = `${y}-${pad2(startM)}-01`;
    endDate = lastDayOfMonth(y, endM);
    label = `Q${q} ${y}`;
  } else if (granularity === 'half') {
    const [yStr, hStr] = key.split('-H');
    const y = Number(yStr);
    const h = Number(hStr);
    const startM = h === 1 ? 1 : 7;
    const endM = h === 1 ? 6 : 12;
    startDate = `${y}-${pad2(startM)}-01`;
    endDate = lastDayOfMonth(y, endM);
    label = `H${h} ${y}`;
  } else {
    const y = Number(key);
    startDate = `${y}-01-01`;
    endDate = `${y}-12-31`;
    label = `${y}`;
  }

  const startMs = Date.parse(`${startDate}T00:00:00.000Z`);
  const rawEndMs = Date.parse(`${endDate}T23:59:59.999Z`);
  const effectiveEndMs = Math.min(rawEndMs, nowMs);
  const windowSec = Math.max(86400, Math.round((effectiveEndMs - startMs) / 1000));

  return { label, startDate, endDate, windowSec };
}

/**
 * Pure bucket aggregation using weighted check counts (SUM(up) / SUM(total), never averaged %)
 * and merged non-overlapping incident downtime intervals clipped to each period.
 */
export function groupIntoBuckets(
  dailyRows: DailyAggregateRow[],
  incidents: IncidentSpan[],
  granularity: 'month' | 'quarter' | 'half' | 'year',
  slaTarget: number,
  sliTarget: number,
  scanStartDate: string | null,
  nowMs = Date.now()
): SlaBucketRow[] {
  const getKey = (dateStr: string): string => {
    const [yStr, mStr] = dateStr.split('-');
    const m = Number(mStr);
    if (granularity === 'month') return `${yStr}-${mStr}`;
    if (granularity === 'quarter') return `${yStr}-Q${Math.floor((m - 1) / 3) + 1}`;
    if (granularity === 'half') return `${yStr}-H${m <= 6 ? 1 : 2}`;
    return yStr;
  };

  const buckets = new Map<string, { totalChecks: number; upChecks: number; totalLatencyMs: number; fallbackDownSec: number }>();

  const ensureBucket = (key: string) => {
    let b = buckets.get(key);
    if (!b) {
      b = { totalChecks: 0, upChecks: 0, totalLatencyMs: 0, fallbackDownSec: 0 };
      buckets.set(key, b);
    }
    return b;
  };

  // Seed buckets from daily aggregate rows (filtered by scanStartDate)
  for (const r of dailyRows) {
    if (scanStartDate && r.date < scanStartDate) continue;
    const b = ensureBucket(getKey(r.date));
    b.totalChecks += r.totalChecks;
    b.upChecks += r.upChecks;
    b.totalLatencyMs += r.totalLatencyMs;
    b.fallbackDownSec += r.downtimeSec;
  }

  // Ensure buckets covering incidents within the scan window also appear
  const scanStartMs = scanStartDate ? Date.parse(`${scanStartDate}T00:00:00.000Z`) : null;
  for (const inc of incidents) {
    const effectiveStart = scanStartMs !== null ? Math.max(inc.startMs, scanStartMs) : inc.startMs;
    if (inc.endMs <= effectiveStart) continue;
    const dStr = new Date(effectiveStart).toISOString().slice(0, 10);
    ensureBucket(getKey(dStr));
  }

  // Always include the current period so users see current month/quarter/half/year budget
  const todayStr = new Date(nowMs).toISOString().slice(0, 10);
  if (!scanStartDate || todayStr >= scanStartDate) {
    ensureBucket(getKey(todayStr));
  }

  const keys = Array.from(buckets.keys()).sort((a, b) => b.localeCompare(a)); // newest first

  return keys.map(key => {
    const b = buckets.get(key)!;
    const bounds = computeBucketBounds(granularity, key);
    const effectiveStartDate = scanStartDate && scanStartDate > bounds.startDate ? scanStartDate : bounds.startDate;
    const startMs = Date.parse(`${effectiveStartDate}T00:00:00.000Z`);
    const rawEndMs = Date.parse(`${bounds.endDate}T23:59:59.999Z`);
    const endMs = Math.min(rawEndMs, nowMs);
    const windowSec = Math.max(0, Math.round((endMs - startMs) / 1000));

    const incidentDownSec = mergeDowntimeIntervals(incidents, startMs, endMs);
    const downtimeSec = incidentDownSec > 0 ? incidentDownSec : Math.round(b.fallbackDownSec);

    const availabilityPercent =
      b.totalChecks > 0 ? Math.round((b.upChecks / b.totalChecks) * 10000) / 100 : null;
    const avgLatency = b.totalChecks > 0 ? Math.round(b.totalLatencyMs / b.totalChecks) : 0;

    return {
      key,
      label: bounds.label,
      startDate: effectiveStartDate,
      endDate: bounds.endDate > todayStr ? todayStr : bounds.endDate,
      totalChecks: b.totalChecks,
      upChecks: b.upChecks,
      availabilityPercent,
      avgLatency,
      downtimeSec,
      slaMet: availabilityPercent === null ? null : availabilityPercent >= slaTarget,
      sliMet: availabilityPercent === null ? null : availabilityPercent >= sliTarget,
      slaBudget: buildErrorBudget(windowSec || 86400, slaTarget, downtimeSec),
      sliBudget: buildErrorBudget(windowSec || 86400, sliTarget, downtimeSec),
    };
  });
}

export async function generateSlaReport(options: {
  scope: 'global' | 'service_group' | 'target';
  id?: string;
  scanStartDateOverride?: string | null;
  slaTargetOverride?: number;
  sliTargetOverride?: number;
}) {
  const settings = await getSlaSettings();
  const slaTarget =
    typeof options.slaTargetOverride === 'number' && Number.isFinite(options.slaTargetOverride) && options.slaTargetOverride > 0 && options.slaTargetOverride <= 100
      ? options.slaTargetOverride
      : settings.slaTarget;
  const sliTarget =
    typeof options.sliTargetOverride === 'number' && Number.isFinite(options.sliTargetOverride) && options.sliTargetOverride > 0 && options.sliTargetOverride <= 100
      ? options.sliTargetOverride
      : settings.sliTarget;
  const scanStartDate =
    options.scanStartDateOverride !== undefined ? options.scanStartDateOverride : settings.scanStartDate;

  let targetIds: string[] = [];
  let scopeName = 'All Monitored Endpoints';

  if (options.scope === 'target' && options.id) {
    const { rows } = await query<{ id: string; name: string }>(`SELECT id, name FROM targets WHERE id = $1 LIMIT 1`, [options.id]);
    if (rows[0]) {
      targetIds = [rows[0].id];
      scopeName = rows[0].name;
    }
  } else if (options.scope === 'service_group' && options.id) {
    const { rows: grpRows } = await query<{ id: string; name: string }>(`SELECT id, name FROM service_groups WHERE id = $1 LIMIT 1`, [options.id]);
    if (grpRows[0]) {
      scopeName = grpRows[0].name;
      const { rows: memRows } = await query<{ targetId: string }>(`SELECT "targetId" FROM service_group_targets WHERE "serviceGroupId" = $1`, [options.id]);
      targetIds = memRows.map(r => r.targetId);
    }
  } else {
    const { rows } = await query<{ id: string }>(`SELECT id FROM targets`);
    targetIds = rows.map(r => r.id);
  }

  const nowMs = Date.now();
  const todayStr = new Date(nowMs).toISOString().slice(0, 10);

  if (targetIds.length === 0) {
    return {
      scope: options.scope,
      scopeId: options.id || null,
      scopeName,
      settings: { slaTarget, sliTarget, scanStartDate },
      customRange: {
        startDate: scanStartDate || todayStr,
        endDate: todayStr,
        totalChecks: 0,
        upChecks: 0,
        availabilityPercent: null,
        avgLatency: 0,
        downtimeSec: 0,
        slaMet: null,
        sliMet: null,
        slaBudget: buildErrorBudget(86400, slaTarget, 0),
        sliBudget: buildErrorBudget(86400, sliTarget, 0),
      },
      monthly: [],
      quarterly: [],
      halfYear: [],
      yearly: [],
    };
  }

  // Pull daily rollups + today's raw pings (no double counting) + monthly rollups older than daily retention + incidents
  const dateFilterDaily = scanStartDate ? `AND date >= $2::date` : '';
  const dailyParams = scanStartDate ? [targetIds, scanStartDate] : [targetIds];

  const [dailyRes, todayRawRes, monthlyFallbackRes, incRes] = await Promise.all([
    query<{ day: string | Date; total: string; up: string; lat: string; down: string }>(
      `SELECT date AS day,
              SUM(total_checks)::text AS total,
              SUM(up_checks)::text AS up,
              SUM(total_latency_ms)::text AS lat,
              MAX(downtime_sec)::text AS down
       FROM sla_daily_rollups
       WHERE "targetId" = ANY($1::text[]) ${dateFilterDaily}
       GROUP BY date
       ORDER BY date ASC`,
      dailyParams
    ),
    query<{ total: string; up: string; lat: string }>(
      `SELECT COUNT(*)::text AS total,
              SUM(CASE WHEN "isUp" THEN 1 ELSE 0 END)::text AS up,
              COALESCE(SUM(latency), 0)::text AS lat
       FROM pings
       WHERE "targetId" = ANY($1::text[])
         AND timestamp >= DATE_TRUNC('day', NOW() AT TIME ZONE 'UTC')`,
      [targetIds]
    ),
    query<{ year: number; month: number; total: string; up: string; lat: string; down: string }>(
      `SELECT year, month,
              SUM(total_checks)::text AS total,
              SUM(up_checks)::text AS up,
              SUM(total_latency_ms)::text AS lat,
              MAX(downtime_sec)::text AS down
       FROM sla_monthly_rollups
       WHERE "targetId" = ANY($1::text[])
       GROUP BY year, month
       ORDER BY year ASC, month ASC`,
      [targetIds]
    ),
    query<{ startedAt: Date | string; endedAt: Date | string | null }>(
      `SELECT "startedAt", "endedAt"
       FROM url_incidents
       WHERE "targetId" = ANY($1::text[])
         ${scanStartDate ? `AND ("endedAt" IS NULL OR "endedAt" >= $2::timestamptz)` : ''}`,
      scanStartDate ? [targetIds, `${scanStartDate}T00:00:00.000Z`] : [targetIds]
    ),
  ]);

  const dailyByDate = new Map<string, DailyAggregateRow>();
  const monthsWithDaily = new Set<string>();

  for (const r of dailyRes.rows) {
    const dateStr = r.day instanceof Date ? r.day.toISOString().slice(0, 10) : String(r.day).slice(0, 10);
    monthsWithDaily.add(dateStr.slice(0, 7));
    dailyByDate.set(dateStr, {
      date: dateStr,
      totalChecks: Number(r.total) || 0,
      upChecks: Number(r.up) || 0,
      totalLatencyMs: Number(r.lat) || 0,
      downtimeSec: Number(r.down) || 0,
    });
  }

  // Merge today's raw UTC pings without double counting if a daily row already exists for today
  const todayTotal = Number(todayRawRes.rows[0]?.total || 0);
  if (todayTotal > 0 && (!scanStartDate || todayStr >= scanStartDate)) {
    const existing = dailyByDate.get(todayStr);
    if (!existing) {
      dailyByDate.set(todayStr, {
        date: todayStr,
        totalChecks: todayTotal,
        upChecks: Number(todayRawRes.rows[0]?.up || 0),
        totalLatencyMs: Number(todayRawRes.rows[0]?.lat || 0),
        downtimeSec: 0,
      });
      monthsWithDaily.add(todayStr.slice(0, 7));
    }
  }

  // Backfill older months from sla_monthly_rollups ONLY if no daily rows exist for that month
  for (const mr of monthlyFallbackRes.rows) {
    const ym = `${mr.year}-${pad2(mr.month)}`;
    if (monthsWithDaily.has(ym)) continue;
    const synthDate = `${ym}-01`;
    if (scanStartDate && lastDayOfMonth(mr.year, mr.month) < scanStartDate) continue;
    dailyByDate.set(synthDate, {
      date: synthDate,
      totalChecks: Number(mr.total) || 0,
      upChecks: Number(mr.up) || 0,
      totalLatencyMs: Number(mr.lat) || 0,
      downtimeSec: Number(mr.down) || 0,
    });
  }

  const dailyRows = Array.from(dailyByDate.values()).sort((a, b) => a.date.localeCompare(b.date));
  const incidents: IncidentSpan[] = incRes.rows.map(r => ({
    startMs: new Date(r.startedAt).getTime(),
    endMs: r.endedAt ? new Date(r.endedAt).getTime() : nowMs,
  }));

  const monthly = groupIntoBuckets(dailyRows, incidents, 'month', slaTarget, sliTarget, scanStartDate, nowMs);
  const quarterly = groupIntoBuckets(dailyRows, incidents, 'quarter', slaTarget, sliTarget, scanStartDate, nowMs);
  const halfYear = groupIntoBuckets(dailyRows, incidents, 'half', slaTarget, sliTarget, scanStartDate, nowMs);
  const yearly = groupIntoBuckets(dailyRows, incidents, 'year', slaTarget, sliTarget, scanStartDate, nowMs);

  // Overall summary since scanStartDate (or earliest data date)
  const earliestDataDate = dailyRows[0]?.date || todayStr;
  const effectiveRangeStart = scanStartDate || earliestDataDate;
  const rangeStartMs = Date.parse(`${effectiveRangeStart}T00:00:00.000Z`);
  const rangeWindowSec = Math.max(86400, Math.round((nowMs - rangeStartMs) / 1000));

  let totalChecks = 0;
  let upChecks = 0;
  let totalLat = 0;
  for (const r of dailyRows) {
    if (scanStartDate && r.date < scanStartDate) continue;
    totalChecks += r.totalChecks;
    upChecks += r.upChecks;
    totalLat += r.totalLatencyMs;
  }

  const rangeDownSec = mergeDowntimeIntervals(incidents, rangeStartMs, nowMs);
  const availabilityPercent = totalChecks > 0 ? Math.round((upChecks / totalChecks) * 10000) / 100 : null;

  return {
    scope: options.scope,
    scopeId: options.id || null,
    scopeName,
    settings: { slaTarget, sliTarget, scanStartDate },
    customRange: {
      startDate: effectiveRangeStart,
      endDate: todayStr,
      totalChecks,
      upChecks,
      availabilityPercent,
      avgLatency: totalChecks > 0 ? Math.round(totalLat / totalChecks) : 0,
      downtimeSec: rangeDownSec,
      slaMet: availabilityPercent === null ? null : availabilityPercent >= slaTarget,
      sliMet: availabilityPercent === null ? null : availabilityPercent >= sliTarget,
      slaBudget: buildErrorBudget(rangeWindowSec, slaTarget, rangeDownSec),
      sliBudget: buildErrorBudget(rangeWindowSec, sliTarget, rangeDownSec),
    },
    monthly,
    quarterly,
    halfYear,
    yearly,
  };
}
