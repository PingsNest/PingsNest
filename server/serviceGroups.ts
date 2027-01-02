import crypto from 'crypto';
import { query, pool } from './db.js';
import type { SlaPeriodResult, SlaResult } from './slaRollup.js';

export type HealthMode = 'STRICT' | 'CRITICAL_ONLY' | 'DEGRADED_OK';
export type HealthStatus = 'OPERATIONAL' | 'DEGRADED' | 'MAJOR_OUTAGE' | 'PAUSED' | 'NO_DATA';
export type ComponentRole = 'frontend' | 'backend' | 'api_gateway' | 'database' | 'custom';

export const ALLOWED_HEALTH_MODES = new Set<HealthMode>(['STRICT', 'CRITICAL_ONLY', 'DEGRADED_OK']);
export const ALLOWED_COMPONENT_ROLES = new Set<ComponentRole>(['frontend', 'backend', 'api_gateway', 'database', 'custom']);

export interface ServiceGroupRecord {
  id: string;
  name: string;
  slug: string;
  description: string;
  healthMode: HealthMode;
  sloTarget: number;
  showOnPublicStatus: boolean;
  alertChannelConfig?: Record<string, any> | null;
  tenantId: string;
  createdAt: string;
  updatedAt: string;
}

export interface ServiceGroupMemberInput {
  status: string;
  isUp?: boolean | null;
  lastCheck?: string | null;
  isCritical: boolean;
  lastLatency?: number | null;
}

export interface ServiceGroupMember {
  id: string;
  serviceGroupId: string;
  targetId: string;
  role: ComponentRole;
  isCritical: boolean;
  displayOrder: number;
  createdAt: string;
  // Joined target fields
  name: string;
  url: string;
  method: string;
  status: 'active' | 'paused';
  isUp: boolean | null;
  lastStatusCode: number | null;
  lastStatusText: string | null;
  lastLatency: number | null;
  lastCheck: string | null;
  certExpDays: number | null;
  recentPings: { isUp: boolean; latency: number; timestamp: string }[];
  showOnPublicStatus: boolean;
  uptime24h?: number | null;
}

export interface ServiceGroupHealthSummary {
  status: HealthStatus;
  healthMode: HealthMode;
  totalComponents: number;
  activeComponents: number;
  pausedComponents: number;
  upComponents: number;
  downComponents: number;
  unknownComponents: number;
  criticalTotal: number;
  criticalDown: number;
  criticalUnknown: number;
  avgLatency: number | null;
}

export interface GroupSloResult {
  serviceGroupId: string;
  targetSloPercent: number;
  windowDays: number;
  allowedDownSec: number;
  consumedDownSec: number;
  remainingBudgetSec: number;
  remainingBudgetPercent: number;
  burnRateStatus: 'NORMAL' | 'MODERATE_BURN' | 'CRITICAL_BURN';
  incidentCount: number;
  componentCount: number;
}

export function slugifyGroupName(name: string): string {
  return (
    name
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'service-group'
  );
}

/**
 * Filters targets to only those permitted on public endpoints (/api/status/public, SVG badges, RSS, /ws/public).
 */
export function filterPublicTargets<T extends { id: string; showOnPublicStatus?: boolean }>(
  targets: T[],
  visibleTargetIds: Set<string> | null
): T[] {
  return targets.filter(t => {
    if (t.showOnPublicStatus === false) return false;
    if (visibleTargetIds !== null && !visibleTargetIds.has(t.id)) return false;
    return true;
  });
}

/**
 * Weighted portfolio SLA calculation across targets using actual check counts (never averages %).
 */
export function computeWeightedPortfolioSla(
  periods: Array<{ total: number; up: number; avgLatency?: number }>
): { ratio: number | null; total: number; up: number; avgLatency: number | null } {
  let total = 0;
  let up = 0;
  let latencySum = 0;
  for (const p of periods) {
    const t = Number(p.total) || 0;
    const u = Number(p.up) || 0;
    const lat = Number(p.avgLatency) || 0;
    total += t;
    up += u;
    latencySum += lat * t;
  }
  if (total === 0) {
    return { ratio: null, total: 0, up: 0, avgLatency: null };
  }
  return {
    ratio: Math.round((up / total) * 10000) / 100,
    total,
    up,
    avgLatency: Math.round(latencySum / total),
  };
}

/**
 * Deterministic Service Group health calculation.
 * Never treats paused or unknown (never-checked) components as healthy (UP).
 */
export function calculateServiceGroupHealth(
  members: ServiceGroupMemberInput[],
  healthMode: HealthMode = 'STRICT'
): ServiceGroupHealthSummary {
  const mode: HealthMode = ALLOWED_HEALTH_MODES.has(healthMode) ? healthMode : 'STRICT';
  const totalComponents = members.length;

  const pausedMembers = members.filter(m => m.status === 'paused');
  const activeMembers = members.filter(m => m.status !== 'paused');

  const classify = (list: ServiceGroupMemberInput[]) => {
    let up = 0;
    let down = 0;
    let unknown = 0;
    const latencies: number[] = [];

    for (const m of list) {
      const hasResult = Boolean(m.lastCheck) && typeof m.isUp === 'boolean';
      if (!hasResult) {
        unknown++;
      } else if (m.isUp) {
        up++;
        if (typeof m.lastLatency === 'number' && Number.isFinite(m.lastLatency) && m.lastLatency >= 0) {
          latencies.push(m.lastLatency);
        }
      } else {
        down++;
        if (typeof m.lastLatency === 'number' && Number.isFinite(m.lastLatency) && m.lastLatency >= 0) {
          latencies.push(m.lastLatency);
        }
      }
    }
    return { up, down, unknown, latencies };
  };

  const activeStats = classify(activeMembers);
  const criticalActive = activeMembers.filter(m => m.isCritical);
  const criticalStats = classify(criticalActive);

  const avgLatency =
    activeStats.latencies.length > 0
      ? Math.round(activeStats.latencies.reduce((acc, v) => acc + v, 0) / activeStats.latencies.length)
      : null;

  let status: HealthStatus = 'NO_DATA';

  if (totalComponents === 0) {
    status = 'NO_DATA';
  } else if (activeMembers.length === 0) {
    status = 'PAUSED';
  } else if (mode === 'CRITICAL_ONLY' && criticalActive.length > 0) {
    const knownCrit = criticalStats.up + criticalStats.down;
    if (knownCrit === 0) {
      status = 'NO_DATA';
    } else if (criticalStats.down === criticalActive.length) {
      status = 'MAJOR_OUTAGE';
    } else if (criticalStats.down > 0 || criticalStats.unknown > 0) {
      status = 'DEGRADED';
    } else {
      status = 'OPERATIONAL';
    }
  } else if (mode === 'DEGRADED_OK') {
    const knownActive = activeStats.up + activeStats.down;
    if (knownActive === 0) {
      status = 'NO_DATA';
    } else if (criticalStats.down > 0 || activeStats.down === activeMembers.length) {
      status = 'MAJOR_OUTAGE';
    } else if (activeStats.down > 0 || activeStats.unknown > 0) {
      status = 'DEGRADED';
    } else {
      status = 'OPERATIONAL';
    }
  } else {
    // STRICT (and fallback for CRITICAL_ONLY when no components are marked critical)
    const knownActive = activeStats.up + activeStats.down;
    if (knownActive === 0) {
      status = 'NO_DATA';
    } else if (activeStats.down === activeMembers.length) {
      status = 'MAJOR_OUTAGE';
    } else if (activeStats.down > 0 || activeStats.unknown > 0) {
      status = 'DEGRADED';
    } else {
      status = 'OPERATIONAL';
    }
  }

  return {
    status,
    healthMode: mode,
    totalComponents,
    activeComponents: activeMembers.length,
    pausedComponents: pausedMembers.length,
    upComponents: activeStats.up,
    downComponents: activeStats.down,
    unknownComponents: activeStats.unknown,
    criticalTotal: criticalActive.length,
    criticalDown: criticalStats.down,
    criticalUnknown: criticalStats.unknown,
    avgLatency,
  };
}

/**
 * Merges overlapping [startMs, endMs] intervals clipped to [windowStartMs, windowEndMs]
 * and returns the total unique downtime in seconds (prevents double-counting simultaneous outages).
 */
export function mergeDowntimeIntervals(
  intervals: Array<{ startMs: number; endMs: number }>,
  windowStartMs?: number,
  windowEndMs?: number
): number {
  const clipped: Array<{ startMs: number; endMs: number }> = [];
  for (const iv of intervals) {
    let s = iv.startMs;
    let e = iv.endMs;
    if (!Number.isFinite(s) || !Number.isFinite(e)) continue;
    if (typeof windowStartMs === 'number') s = Math.max(s, windowStartMs);
    if (typeof windowEndMs === 'number') e = Math.min(e, windowEndMs);
    if (e > s) clipped.push({ startMs: s, endMs: e });
  }
  if (clipped.length === 0) return 0;

  clipped.sort((a, b) => a.startMs - b.startMs);
  const merged: Array<{ startMs: number; endMs: number }> = [{ ...clipped[0] }];
  for (let i = 1; i < clipped.length; i++) {
    const curr = clipped[i];
    const last = merged[merged.length - 1];
    if (curr.startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, curr.endMs);
    } else {
      merged.push({ ...curr });
    }
  }

  const totalMs = merged.reduce((sum, iv) => sum + (iv.endMs - iv.startMs), 0);
  return Math.round(totalMs / 1000);
}

function emptyPeriod(source: SlaPeriodResult['source']): SlaPeriodResult {
  return { ratio: 100, total: 0, up: 0, avgLatency: 0, downtimeSec: 0, source };
}

function computeRatio(up: number, total: number): number {
  return total > 0 ? Math.round((up / total) * 10000) / 100 : 100;
}

function computeAvgLatency(totalMs: number, total: number): number {
  return total > 0 ? Math.round(totalMs / total) : 0;
}

function toIso(val: unknown): string {
  if (!val) return new Date().toISOString();
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function mapGroupRow(r: any): ServiceGroupRecord {
  return {
    id: r.id,
    name: r.name,
    slug: r.slug,
    description: r.description || '',
    healthMode: ALLOWED_HEALTH_MODES.has(r.healthMode) ? r.healthMode : 'STRICT',
    sloTarget: typeof r.sloTarget === 'number' ? r.sloTarget : Number(r.sloTarget) || 99.9,
    showOnPublicStatus: r.showOnPublicStatus !== false,
    alertChannelConfig: r.alertChannelConfig || null,
    tenantId: r.tenantId || 'default-tenant',
    createdAt: toIso(r.createdAt),
    updatedAt: toIso(r.updatedAt),
  };
}

function mapMemberRow(r: any): ServiceGroupMember {
  let recentPings: { isUp: boolean; latency: number; timestamp: string }[] = [];
  if (Array.isArray(r.recentPings)) recentPings = r.recentPings;
  else if (typeof r.recentPings === 'string') {
    try {
      const parsed = JSON.parse(r.recentPings);
      if (Array.isArray(parsed)) recentPings = parsed;
    } catch {}
  }

  return {
    id: r.id,
    serviceGroupId: r.serviceGroupId,
    targetId: r.targetId,
    role: ALLOWED_COMPONENT_ROLES.has(r.role) ? r.role : 'custom',
    isCritical: Boolean(r.isCritical),
    displayOrder: Number(r.displayOrder) || 0,
    createdAt: toIso(r.createdAt),
    name: r.targetName,
    url: r.targetUrl,
    method: r.targetMethod || 'GET',
    status: r.targetStatus === 'paused' ? 'paused' : 'active',
    isUp: typeof r.isUp === 'boolean' ? r.isUp : null,
    lastStatusCode: typeof r.lastStatusCode === 'number' ? r.lastStatusCode : null,
    lastStatusText: r.lastStatusText || null,
    lastLatency: typeof r.lastLatency === 'number' ? r.lastLatency : null,
    lastCheck: r.lastCheck || null,
    certExpDays: typeof r.certExpDays === 'number' ? r.certExpDays : null,
    recentPings,
    showOnPublicStatus: r.targetShowOnPublicStatus !== false,
  };
}

async function generateUniqueSlug(name: string, excludeId?: string): Promise<string> {
  const base = slugifyGroupName(name);
  let candidate = base;
  let suffix = 2;
  while (true) {
    const { rows } = excludeId
      ? await query(`SELECT id FROM service_groups WHERE slug = $1 AND id <> $2 LIMIT 1`, [candidate, excludeId])
      : await query(`SELECT id FROM service_groups WHERE slug = $1 LIMIT 1`, [candidate]);
    if (rows.length === 0) return candidate;
    candidate = `${base}-${suffix++}`;
  }
}

/**
 * Loads all Service Groups with member components, 24h weighted uptime, active incidents,
 * and computed health in a fixed number of queries (no N+1).
 */
export async function listServiceGroupsWithSummary() {
  const [groupRes, memberRes, uptimeRes, incRes] = await Promise.all([
    query(`SELECT * FROM service_groups ORDER BY LOWER(name) ASC`),
    query(`
      SELECT
        m.id, m."serviceGroupId", m."targetId", m.role, m."isCritical", m."displayOrder", m."createdAt",
        t.name AS "targetName", t.url AS "targetUrl", t.method AS "targetMethod",
        t.status AS "targetStatus", t."isUp", t."lastStatusCode", t."lastStatusText",
        t."lastLatency", t."lastCheck", t."certExpDays", t."recentPings",
        t."showOnPublicStatus" AS "targetShowOnPublicStatus"
      FROM service_group_targets m
      INNER JOIN targets t ON t.id = m."targetId"
      ORDER BY m."displayOrder" ASC, LOWER(t.name) ASC
    `),
    query<{ targetId: string; total: string; up_checks: string }>(`
      SELECT "targetId", COUNT(*)::text AS total,
             SUM(CASE WHEN "isUp" THEN 1 ELSE 0 END)::text AS up_checks
      FROM pings
      WHERE timestamp >= NOW() - INTERVAL '24 hours'
      GROUP BY "targetId"
    `),
    query<{ targetId: string; cnt: string }>(`
      SELECT "targetId", COUNT(*)::text AS cnt
      FROM url_incidents
      WHERE "isResolved" = false
      GROUP BY "targetId"
    `),
  ]);

  const uptimeMap = new Map<string, { total: number; up: number }>();
  for (const r of uptimeRes.rows) {
    uptimeMap.set(r.targetId, { total: Number(r.total) || 0, up: Number(r.up_checks) || 0 });
  }

  const activeIncMap = new Map<string, number>();
  for (const r of incRes.rows) {
    activeIncMap.set(r.targetId, Number(r.cnt) || 0);
  }

  const membersByGroup = new Map<string, ServiceGroupMember[]>();
  for (const row of memberRes.rows) {
    const member = mapMemberRow(row);
    const stats = uptimeMap.get(member.targetId);
    member.uptime24h = stats && stats.total > 0 ? computeRatio(stats.up, stats.total) : null;
    const list = membersByGroup.get(member.serviceGroupId) || [];
    list.push(member);
    membersByGroup.set(member.serviceGroupId, list);
  }

  const groups = groupRes.rows.map(r => {
    const group = mapGroupRow(r);
    const members = membersByGroup.get(group.id) || [];
    const health = calculateServiceGroupHealth(members, group.healthMode);

    // Weighted 24h uptime across all member targets (SUM(up) / SUM(total), never averaged %)
    let totalChecks = 0;
    let upChecks = 0;
    let activeIncidents = 0;
    for (const m of members) {
      const s = uptimeMap.get(m.targetId);
      if (s) {
        totalChecks += s.total;
        upChecks += s.up;
      }
      activeIncidents += activeIncMap.get(m.targetId) || 0;
    }

    return {
      ...group,
      health,
      uptime24h: totalChecks > 0 ? computeRatio(upChecks, totalChecks) : null,
      totalChecks24h: totalChecks,
      activeIncidents,
      components: members,
    };
  });

  return groups;
}

export async function getServiceGroupById(groupId: string) {
  const { rows } = await query(`SELECT * FROM service_groups WHERE id = $1 LIMIT 1`, [groupId]);
  if (rows.length === 0) return null;
  return mapGroupRow(rows[0]);
}

export async function getServiceGroupMembers(groupId: string): Promise<ServiceGroupMember[]> {
  const [memberRes, uptimeRes] = await Promise.all([
    query(
      `SELECT
        m.id, m."serviceGroupId", m."targetId", m.role, m."isCritical", m."displayOrder", m."createdAt",
        t.name AS "targetName", t.url AS "targetUrl", t.method AS "targetMethod",
        t.status AS "targetStatus", t."isUp", t."lastStatusCode", t."lastStatusText",
        t."lastLatency", t."lastCheck", t."certExpDays", t."recentPings",
        t."showOnPublicStatus" AS "targetShowOnPublicStatus"
      FROM service_group_targets m
      INNER JOIN targets t ON t.id = m."targetId"
      WHERE m."serviceGroupId" = $1
      ORDER BY m."displayOrder" ASC, LOWER(t.name) ASC`,
      [groupId]
    ),
    query<{ targetId: string; total: string; up_checks: string }>(
      `SELECT p."targetId", COUNT(*)::text AS total,
              SUM(CASE WHEN p."isUp" THEN 1 ELSE 0 END)::text AS up_checks
       FROM pings p
       INNER JOIN service_group_targets m ON m."targetId" = p."targetId"
       WHERE m."serviceGroupId" = $1 AND p.timestamp >= NOW() - INTERVAL '24 hours'
       GROUP BY p."targetId"`,
      [groupId]
    ),
  ]);

  const uptimeMap = new Map<string, { total: number; up: number }>();
  for (const r of uptimeRes.rows) {
    uptimeMap.set(r.targetId, { total: Number(r.total) || 0, up: Number(r.up_checks) || 0 });
  }

  return memberRes.rows.map(row => {
    const member = mapMemberRow(row);
    const stats = uptimeMap.get(member.targetId);
    member.uptime24h = stats && stats.total > 0 ? computeRatio(stats.up, stats.total) : null;
    return member;
  });
}

export async function createServiceGroup(input: {
  name: string;
  description?: string;
  healthMode?: HealthMode;
  sloTarget?: number;
  showOnPublicStatus?: boolean;
  targets?: Array<{ targetId: string; role?: ComponentRole; isCritical?: boolean; displayOrder?: number }>;
}) {
  const cleanName = input.name.trim();
  const slug = await generateUniqueSlug(cleanName);
  const id = `sg-${crypto.randomUUID()}`;
  const healthMode: HealthMode = input.healthMode && ALLOWED_HEALTH_MODES.has(input.healthMode) ? input.healthMode : 'STRICT';
  const sloTarget =
    typeof input.sloTarget === 'number' && Number.isFinite(input.sloTarget) && input.sloTarget >= 0 && input.sloTarget <= 100
      ? input.sloTarget
      : 99.9;
  const showOnPublicStatus = input.showOnPublicStatus !== false;
  const description = (input.description || '').trim();

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO service_groups (id, name, slug, description, "healthMode", "sloTarget", "showOnPublicStatus", "tenantId")
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'default-tenant')
       RETURNING *`,
      [id, cleanName, slug, description, healthMode, sloTarget, showOnPublicStatus]
    );

    if (Array.isArray(input.targets) && input.targets.length > 0) {
      const targetIds = Array.from(new Set(input.targets.map(t => t.targetId).filter(Boolean)));
      const { rows: existingTargets } = await client.query(
        `SELECT id FROM targets WHERE id = ANY($1::text[])`,
        [targetIds]
      );
      const validIds = new Set(existingTargets.map((r: any) => r.id));

      for (let i = 0; i < input.targets.length; i++) {
        const t = input.targets[i];
        if (!t?.targetId || !validIds.has(t.targetId)) continue;
        const role: ComponentRole = t.role && ALLOWED_COMPONENT_ROLES.has(t.role) ? t.role : 'custom';
        const isCritical = Boolean(t.isCritical);
        const order = typeof t.displayOrder === 'number' && Number.isInteger(t.displayOrder) ? t.displayOrder : i;
        await client.query(
          `INSERT INTO service_group_targets (id, "serviceGroupId", "targetId", role, "isCritical", "displayOrder")
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT ("serviceGroupId", "targetId") DO NOTHING`,
          [`sgt-${crypto.randomUUID()}`, id, t.targetId, role, isCritical, order]
        );
      }
    }

    await client.query('COMMIT');
    return mapGroupRow(rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function updateServiceGroup(
  groupId: string,
  input: {
    name?: string;
    description?: string;
    healthMode?: HealthMode;
    sloTarget?: number;
    showOnPublicStatus?: boolean;
  }
) {
  const existing = await getServiceGroupById(groupId);
  if (!existing) return null;

  const nextName = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : existing.name;
  const nextSlug = nextName.toLowerCase() !== existing.name.toLowerCase() ? await generateUniqueSlug(nextName, groupId) : existing.slug;
  const nextDesc = typeof input.description === 'string' ? input.description.trim() : existing.description;
  const nextMode: HealthMode =
    input.healthMode && ALLOWED_HEALTH_MODES.has(input.healthMode) ? input.healthMode : existing.healthMode;
  const nextSlo =
    typeof input.sloTarget === 'number' && Number.isFinite(input.sloTarget) && input.sloTarget >= 0 && input.sloTarget <= 100
      ? input.sloTarget
      : existing.sloTarget;
  const nextPublic = typeof input.showOnPublicStatus === 'boolean' ? input.showOnPublicStatus : existing.showOnPublicStatus;

  const { rows } = await query(
    `UPDATE service_groups
     SET name = $1, slug = $2, description = $3, "healthMode" = $4, "sloTarget" = $5, "showOnPublicStatus" = $6, "updatedAt" = NOW()
     WHERE id = $7
     RETURNING *`,
    [nextName, nextSlug, nextDesc, nextMode, nextSlo, nextPublic, groupId]
  );
  return rows[0] ? mapGroupRow(rows[0]) : null;
}

export async function replaceServiceGroupTargets(
  groupId: string,
  members: Array<{ targetId: string; role?: ComponentRole; isCritical?: boolean; displayOrder?: number }>
) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const groupCheck = await client.query(`SELECT id FROM service_groups WHERE id = $1 LIMIT 1`, [groupId]);
    if (groupCheck.rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'Service group not found', status: 404 as const };
    }

    const deduped: Array<{ targetId: string; role: ComponentRole; isCritical: boolean; displayOrder: number }> = [];
    const seen = new Set<string>();
    for (let i = 0; i < members.length; i++) {
      const m = members[i];
      if (!m || typeof m.targetId !== 'string' || !m.targetId.trim()) continue;
      if (seen.has(m.targetId)) continue;
      seen.add(m.targetId);
      deduped.push({
        targetId: m.targetId.trim(),
        role: m.role && ALLOWED_COMPONENT_ROLES.has(m.role) ? m.role : 'custom',
        isCritical: Boolean(m.isCritical),
        displayOrder: typeof m.displayOrder === 'number' && Number.isInteger(m.displayOrder) ? m.displayOrder : i,
      });
    }

    if (deduped.length > 0) {
      const ids = deduped.map(d => d.targetId);
      const { rows: found } = await client.query(`SELECT id FROM targets WHERE id = ANY($1::text[])`, [ids]);
      const foundSet = new Set(found.map((r: any) => r.id));
      const missing = ids.filter(id => !foundSet.has(id));
      if (missing.length > 0) {
        await client.query('ROLLBACK');
        return { ok: false, error: `Unknown monitor target ID(s): ${missing.join(', ')}`, status: 400 as const };
      }
    }

    await client.query(`DELETE FROM service_group_targets WHERE "serviceGroupId" = $1`, [groupId]);
    for (const item of deduped) {
      await client.query(
        `INSERT INTO service_group_targets (id, "serviceGroupId", "targetId", role, "isCritical", "displayOrder")
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [`sgt-${crypto.randomUUID()}`, groupId, item.targetId, item.role, item.isCritical, item.displayOrder]
      );
    }

    await client.query(`UPDATE service_groups SET "updatedAt" = NOW() WHERE id = $1`, [groupId]);
    await client.query('COMMIT');
    return { ok: true as const };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function addTargetsToServiceGroup(
  groupId: string,
  items: Array<{ targetId: string; role?: ComponentRole; isCritical?: boolean; displayOrder?: number }>
) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const groupCheck = await client.query(`SELECT id FROM service_groups WHERE id = $1 LIMIT 1`, [groupId]);
    if (groupCheck.rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'Service group not found', status: 404 as const };
    }

    const ids = Array.from(new Set(items.map(i => (typeof i.targetId === 'string' ? i.targetId.trim() : '')).filter(Boolean)));
    if (ids.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'At least one valid targetId is required', status: 400 as const };
    }

    const { rows: found } = await client.query(`SELECT id FROM targets WHERE id = ANY($1::text[])`, [ids]);
    const foundSet = new Set(found.map((r: any) => r.id));
    const missing = ids.filter(id => !foundSet.has(id));
    if (missing.length > 0) {
      await client.query('ROLLBACK');
      return { ok: false, error: `Unknown monitor target ID(s): ${missing.join(', ')}`, status: 400 as const };
    }

    const { rows: maxRows } = await client.query(
      `SELECT COALESCE(MAX("displayOrder"), -1)::int AS "maxOrder" FROM service_group_targets WHERE "serviceGroupId" = $1`,
      [groupId]
    );
    let nextOrder = Number(maxRows[0]?.maxOrder ?? -1) + 1;

    let added = 0;
    for (const item of items) {
      const targetId = typeof item.targetId === 'string' ? item.targetId.trim() : '';
      if (!targetId) continue;
      const role: ComponentRole = item.role && ALLOWED_COMPONENT_ROLES.has(item.role) ? item.role : 'custom';
      const isCritical = Boolean(item.isCritical);
      const order = typeof item.displayOrder === 'number' && Number.isInteger(item.displayOrder) ? item.displayOrder : nextOrder++;
      const { rowCount } = await client.query(
        `INSERT INTO service_group_targets (id, "serviceGroupId", "targetId", role, "isCritical", "displayOrder")
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT ("serviceGroupId", "targetId") DO UPDATE SET
           role = EXCLUDED.role,
           "isCritical" = EXCLUDED."isCritical"`,
        [`sgt-${crypto.randomUUID()}`, groupId, targetId, role, isCritical, order]
      );
      if (rowCount && rowCount > 0) added++;
    }

    await client.query(`UPDATE service_groups SET "updatedAt" = NOW() WHERE id = $1`, [groupId]);
    await client.query('COMMIT');
    return { ok: true as const, added };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ─── Weighted Group SLA Aggregation (reuses pings / daily / monthly rollups) ─
async function getGroupSlaFromRaw(targetIds: string[], hours = 24): Promise<SlaPeriodResult> {
  if (targetIds.length === 0) return emptyPeriod('raw');
  try {
    const { rows } = await query(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN "isUp" THEN 1 ELSE 0 END) AS up_checks,
              COALESCE(SUM(latency), 0) AS total_latency
       FROM pings
       WHERE "targetId" = ANY($1::text[])
         AND timestamp >= NOW() - ($2 || ' hours')::INTERVAL`,
      [targetIds, String(hours)]
    );
    const total = Number(rows[0]?.total || 0);
    const up = Number(rows[0]?.up_checks || 0);
    const lat = Number(rows[0]?.total_latency || 0);

    // Unique (non-double-counted) downtime from incidents overlapping the window
    const nowMs = Date.now();
    const startMs = nowMs - hours * 3600 * 1000;
    const { rows: incRows } = await query(
      `SELECT "startedAt", "endedAt", "isResolved"
       FROM url_incidents
       WHERE "targetId" = ANY($1::text[])
         AND ("endedAt" IS NULL OR "endedAt" >= $2)`,
      [targetIds, new Date(startMs).toISOString()]
    );
    const downtimeSec = mergeDowntimeIntervals(
      incRows.map(r => ({
        startMs: new Date(r.startedAt).getTime(),
        endMs: r.endedAt ? new Date(r.endedAt).getTime() : nowMs,
      })),
      startMs,
      nowMs
    );

    return { ratio: computeRatio(up, total), total, up, avgLatency: computeAvgLatency(lat, total), downtimeSec, source: 'raw' };
  } catch {
    return emptyPeriod('raw');
  }
}

async function getGroupSlaFromRawToday(targetIds: string[]): Promise<SlaPeriodResult> {
  if (targetIds.length === 0) return emptyPeriod('raw');
  try {
    const { rows } = await query(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN "isUp" THEN 1 ELSE 0 END) AS up_checks,
              COALESCE(SUM(latency), 0) AS total_latency
       FROM pings
       WHERE "targetId" = ANY($1::text[])
         AND timestamp >= DATE_TRUNC('day', NOW() AT TIME ZONE 'UTC')`,
      [targetIds]
    );
    const total = Number(rows[0]?.total || 0);
    const up = Number(rows[0]?.up_checks || 0);
    const lat = Number(rows[0]?.total_latency || 0);
    return { ratio: computeRatio(up, total), total, up, avgLatency: computeAvgLatency(lat, total), downtimeSec: 0, source: 'raw' };
  } catch {
    return emptyPeriod('raw');
  }
}

async function getGroupSlaFromDaily(targetIds: string[], days: number): Promise<SlaPeriodResult> {
  if (targetIds.length === 0) return emptyPeriod('daily');
  try {
    const { rows } = await query(
      `SELECT COALESCE(SUM(total_checks), 0) AS total,
              COALESCE(SUM(up_checks), 0) AS up_checks,
              COALESCE(SUM(total_latency_ms), 0) AS total_latency
       FROM sla_daily_rollups
       WHERE "targetId" = ANY($1::text[])
         AND date >= CURRENT_DATE - ($2 || ' days')::INTERVAL`,
      [targetIds, String(days)]
    );
    const total = Number(rows[0]?.total || 0);
    const up = Number(rows[0]?.up_checks || 0);
    const lat = Number(rows[0]?.total_latency || 0);

    const nowMs = Date.now();
    const startMs = nowMs - days * 86400 * 1000;
    const { rows: incRows } = await query(
      `SELECT "startedAt", "endedAt"
       FROM url_incidents
       WHERE "targetId" = ANY($1::text[])
         AND ("endedAt" IS NULL OR "endedAt" >= $2)`,
      [targetIds, new Date(startMs).toISOString()]
    );
    const downtimeSec = mergeDowntimeIntervals(
      incRows.map(r => ({
        startMs: new Date(r.startedAt).getTime(),
        endMs: r.endedAt ? new Date(r.endedAt).getTime() : nowMs,
      })),
      startMs,
      nowMs
    );

    return { ratio: computeRatio(up, total), total, up, avgLatency: computeAvgLatency(lat, total), downtimeSec, source: 'daily' };
  } catch {
    return emptyPeriod('daily');
  }
}

async function getGroupSlaFromMonthly(targetIds: string[], months: number): Promise<SlaPeriodResult> {
  if (targetIds.length === 0) return emptyPeriod('monthly');
  try {
    const { rows } = await query(
      `SELECT COALESCE(SUM(total_checks), 0) AS total,
              COALESCE(SUM(up_checks), 0) AS up_checks,
              COALESCE(SUM(total_latency_ms), 0) AS total_latency,
              COALESCE(MAX(downtime_sec), 0) AS downtime_sec
       FROM sla_monthly_rollups
       WHERE "targetId" = ANY($1::text[])
         AND (year * 12 + month) >= (EXTRACT(YEAR FROM NOW())::INT * 12 + EXTRACT(MONTH FROM NOW())::INT - $2)`,
      [targetIds, months]
    );
    const total = Number(rows[0]?.total || 0);
    const up = Number(rows[0]?.up_checks || 0);
    const lat = Number(rows[0]?.total_latency || 0);
    const down = Number(rows[0]?.downtime_sec || 0);
    return { ratio: computeRatio(up, total), total, up, avgLatency: computeAvgLatency(lat, total), downtimeSec: down, source: 'monthly' };
  } catch {
    return emptyPeriod('monthly');
  }
}

async function getGroupSlaFromDailyPlusRaw(targetIds: string[], days: number): Promise<SlaPeriodResult> {
  const [daily, raw] = await Promise.all([
    getGroupSlaFromDaily(targetIds, days),
    getGroupSlaFromRawToday(targetIds),
  ]);
  const total = daily.total + raw.total;
  const up = daily.up + raw.up;
  const lat = daily.avgLatency * daily.total + raw.avgLatency * raw.total;
  return {
    ratio: computeRatio(up, total),
    total,
    up,
    avgLatency: computeAvgLatency(lat, total),
    downtimeSec: daily.downtimeSec,
    source: 'mixed',
  };
}

export interface LatencyPercentiles {
  p50: number | null;
  p95: number | null;
  p99: number | null;
  sampleCount: number;
}

export async function getLatencyPercentiles(targetIds: string[], hours = 24): Promise<LatencyPercentiles> {
  if (targetIds.length === 0) {
    return { p50: null, p95: null, p99: null, sampleCount: 0 };
  }
  try {
    const { rows } = await query<{ p50: number | null; p95: number | null; p99: number | null; cnt: string }>(
      `SELECT
         PERCENTILE_CONT(0.50) WITHIN GROUP (ORDER BY latency) AS p50,
         PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY latency) AS p95,
         PERCENTILE_CONT(0.99) WITHIN GROUP (ORDER BY latency) AS p99,
         COUNT(*)::text AS cnt
       FROM pings
       WHERE "targetId" = ANY($1::text[])
         AND timestamp >= NOW() - ($2 || ' hours')::INTERVAL`,
      [targetIds, String(hours)]
    );
    const cnt = Number(rows[0]?.cnt || 0);
    if (cnt === 0) return { p50: null, p95: null, p99: null, sampleCount: 0 };
    return {
      p50: rows[0]?.p50 !== null && rows[0]?.p50 !== undefined ? Math.round(Number(rows[0].p50)) : null,
      p95: rows[0]?.p95 !== null && rows[0]?.p95 !== undefined ? Math.round(Number(rows[0].p95)) : null,
      p99: rows[0]?.p99 !== null && rows[0]?.p99 !== undefined ? Math.round(Number(rows[0].p99)) : null,
      sampleCount: cnt,
    };
  } catch {
    return { p50: null, p95: null, p99: null, sampleCount: 0 };
  }
}

export async function getServiceGroupSla(
  groupId: string
): Promise<{ sla: SlaResult; componentUptime: Record<string, SlaPeriodResult>; percentiles: LatencyPercentiles }> {
  const { rows: memberRows } = await query<{ targetId: string }>(
    `SELECT "targetId" FROM service_group_targets WHERE "serviceGroupId" = $1`,
    [groupId]
  );
  const targetIds = memberRows.map(r => r.targetId);

  const [s24h, s7d, s1m, s3m, s6m, s1y, s2y, perCompRes, percentiles] = await Promise.all([
    getGroupSlaFromRaw(targetIds, 24),
    getGroupSlaFromDailyPlusRaw(targetIds, 7),
    getGroupSlaFromDailyPlusRaw(targetIds, 30),
    getGroupSlaFromMonthly(targetIds, 3),
    getGroupSlaFromMonthly(targetIds, 6),
    getGroupSlaFromMonthly(targetIds, 12),
    getGroupSlaFromMonthly(targetIds, 24),
    targetIds.length > 0
      ? query<{ targetId: string; total: string; up_checks: string; total_latency: string }>(
          `SELECT "targetId", COUNT(*)::text AS total,
                  SUM(CASE WHEN "isUp" THEN 1 ELSE 0 END)::text AS up_checks,
                  COALESCE(SUM(latency), 0)::text AS total_latency
           FROM pings
           WHERE "targetId" = ANY($1::text[])
             AND timestamp >= NOW() - INTERVAL '24 hours'
           GROUP BY "targetId"`,
          [targetIds]
        )
      : Promise.resolve({ rows: [] as { targetId: string; total: string; up_checks: string; total_latency: string }[] }),
    getLatencyPercentiles(targetIds, 24),
  ]);

  const componentUptime: Record<string, SlaPeriodResult> = {};
  for (const r of perCompRes.rows) {
    const total = Number(r.total) || 0;
    const up = Number(r.up_checks) || 0;
    const lat = Number(r.total_latency) || 0;
    componentUptime[r.targetId] = {
      ratio: computeRatio(up, total),
      total,
      up,
      avgLatency: computeAvgLatency(lat, total),
      downtimeSec: 0,
      source: 'raw',
    };
  }

  return {
    sla: { '24h': s24h, '7d': s7d, '1m': s1m, '3m': s3m, '6m': s6m, '1y': s1y, '2y': s2y },
    componentUptime,
    percentiles,
  };
}

export async function getServiceGroupSlo(groupId: string, overrideTargetPercent?: number): Promise<GroupSloResult | null> {
  const group = await getServiceGroupById(groupId);
  if (!group) return null;

  const { rows: memberRows } = await query<{ targetId: string }>(
    `SELECT "targetId" FROM service_group_targets WHERE "serviceGroupId" = $1`,
    [groupId]
  );
  const targetIds = memberRows.map(r => r.targetId);

  const windowDays = 30;
  const nowMs = Date.now();
  const windowStartMs = nowMs - windowDays * 24 * 3600 * 1000;
  const targetSloPercent =
    typeof overrideTargetPercent === 'number' && Number.isFinite(overrideTargetPercent) && overrideTargetPercent >= 0 && overrideTargetPercent <= 100
      ? overrideTargetPercent
      : group.sloTarget;
  const allowedDownSec = Math.round(windowDays * 24 * 3600 * ((100 - targetSloPercent) / 100));

  let consumedDownSec = 0;
  let incidentCount = 0;

  if (targetIds.length > 0) {
    const { rows: incRows } = await query(
      `SELECT "startedAt", "endedAt"
       FROM url_incidents
       WHERE "targetId" = ANY($1::text[])
         AND ("endedAt" IS NULL OR "endedAt" >= $2)`,
      [targetIds, new Date(windowStartMs).toISOString()]
    );
    incidentCount = incRows.length;
    consumedDownSec = mergeDowntimeIntervals(
      incRows.map(r => ({
        startMs: new Date(r.startedAt).getTime(),
        endMs: r.endedAt ? new Date(r.endedAt).getTime() : nowMs,
      })),
      windowStartMs,
      nowMs
    );
  }

  const remainingBudgetSec = Math.max(0, allowedDownSec - consumedDownSec);
  const remainingBudgetPercent =
    allowedDownSec > 0 ? Math.max(0, Math.round((remainingBudgetSec / allowedDownSec) * 100)) : 100;

  let burnRateStatus: GroupSloResult['burnRateStatus'] = 'NORMAL';
  if (remainingBudgetPercent < 20) burnRateStatus = 'CRITICAL_BURN';
  else if (remainingBudgetPercent < 50) burnRateStatus = 'MODERATE_BURN';

  return {
    serviceGroupId: groupId,
    targetSloPercent,
    windowDays,
    allowedDownSec,
    consumedDownSec,
    remainingBudgetSec,
    remainingBudgetPercent,
    burnRateStatus,
    incidentCount,
    componentCount: targetIds.length,
  };
}

export async function getServiceGroupIncidents(groupId: string, limit = 50) {
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
  const { rows } = await query(
    `SELECT
       i.id, i."targetId", i."targetName", i."targetUrl",
       i."startedAt", i."endedAt", i."durationSec", i."statusCode",
       i."errorReason", i."isResolved",
       m.role AS "componentRole", m."isCritical"
     FROM url_incidents i
     INNER JOIN service_group_targets m ON m."targetId" = i."targetId"
     WHERE m."serviceGroupId" = $1
     ORDER BY i."isResolved" ASC, i."startedAt" DESC
     LIMIT $2`,
    [groupId, safeLimit]
  );

  return rows.map(r => ({
    id: r.id,
    targetId: r.targetId,
    targetName: r.targetName,
    targetUrl: r.targetUrl,
    componentRole: ALLOWED_COMPONENT_ROLES.has(r.componentRole) ? r.componentRole : 'custom',
    isCritical: Boolean(r.isCritical),
    startedAt: toIso(r.startedAt),
    endedAt: r.endedAt ? toIso(r.endedAt) : undefined,
    durationSec: typeof r.durationSec === 'number' ? r.durationSec : undefined,
    statusCode: typeof r.statusCode === 'number' ? r.statusCode : undefined,
    errorReason: r.errorReason || undefined,
    isResolved: Boolean(r.isResolved),
  }));
}

/**
 * Looks up public-visible Service Groups containing public-visible targets for /api/status/public.
 * Never exposes private headers, bodies, assertions, or alert configs.
 */
export async function getPublicServiceGroups(visibleTargetIds: Set<string> | null) {
  const [groupRes, memberRes] = await Promise.all([
    query(`SELECT id, name, slug, description, "healthMode", "sloTarget", "showOnPublicStatus" FROM service_groups WHERE "showOnPublicStatus" = true ORDER BY LOWER(name) ASC`),
    query(`
      SELECT
        m."serviceGroupId", m."targetId", m.role, m."isCritical", m."displayOrder",
        t.name AS "targetName", t.url AS "targetUrl", t.method AS "targetMethod",
        t.status AS "targetStatus", t."isUp", t."lastStatusCode",
        t."lastLatency", t."lastCheck", t."certExpDays", t."recentPings",
        t."showOnPublicStatus" AS "targetShowOnPublicStatus"
      FROM service_group_targets m
      INNER JOIN targets t ON t.id = m."targetId"
      ORDER BY m."displayOrder" ASC, LOWER(t.name) ASC
    `),
  ]);

  const membersByGroup = new Map<string, any[]>();
  for (const r of memberRes.rows) {
    if (r.targetShowOnPublicStatus === false) continue;
    if (visibleTargetIds !== null && !visibleTargetIds.has(r.targetId)) continue;
    let recentPings: any[] = [];
    if (Array.isArray(r.recentPings)) recentPings = r.recentPings;
    const list = membersByGroup.get(r.serviceGroupId) || [];
    list.push({
      id: r.targetId,
      name: r.targetName,
      url: r.targetUrl,
      method: r.targetMethod || 'GET',
      role: ALLOWED_COMPONENT_ROLES.has(r.role) ? r.role : 'custom',
      isCritical: Boolean(r.isCritical),
      status: r.targetStatus === 'paused' ? 'paused' : 'active',
      isUp: typeof r.isUp === 'boolean' ? r.isUp : null,
      lastStatusCode: typeof r.lastStatusCode === 'number' ? r.lastStatusCode : null,
      lastLatency: typeof r.lastLatency === 'number' ? r.lastLatency : null,
      lastCheck: r.lastCheck || null,
      recentPings,
    });
    membersByGroup.set(r.serviceGroupId, list);
  }

  return groupRes.rows
    .map(g => {
      const components = membersByGroup.get(g.id) || [];
      if (components.length === 0) return null;
      const health = calculateServiceGroupHealth(components, g.healthMode);
      return {
        id: g.id,
        name: g.name,
        slug: g.slug,
        description: g.description || '',
        healthMode: health.healthMode,
        status: health.status,
        upComponents: health.upComponents,
        totalComponents: health.totalComponents,
        activeComponents: health.activeComponents,
        avgLatency: health.avgLatency,
        components,
      };
    })
    .filter(Boolean);
}

/**
 * Returns lightweight Service Group context for enriching alert notifications.
 */
export async function getServiceGroupsForTarget(targetId: string): Promise<Array<{ id: string; name: string; role: string; isCritical: boolean; healthStatus: HealthStatus }>> {
  try {
    const { rows } = await query<{ serviceGroupId: string }>(
      `SELECT "serviceGroupId" FROM service_group_targets WHERE "targetId" = $1`,
      [targetId]
    );
    if (rows.length === 0) return [];
    const groupIds = rows.map(r => r.serviceGroupId);

    const [groupRes, memberRes] = await Promise.all([
      query(`SELECT id, name, "healthMode" FROM service_groups WHERE id = ANY($1::text[])`, [groupIds]),
      query(
        `SELECT m."serviceGroupId", m."targetId", m.role, m."isCritical",
                t.status AS "targetStatus", t."isUp", t."lastCheck", t."lastLatency"
         FROM service_group_targets m
         INNER JOIN targets t ON t.id = m."targetId"
         WHERE m."serviceGroupId" = ANY($1::text[])`,
        [groupIds]
      ),
    ]);

    const membersByGroup = new Map<string, any[]>();
    for (const r of memberRes.rows) {
      const list = membersByGroup.get(r.serviceGroupId) || [];
      list.push(r);
      membersByGroup.set(r.serviceGroupId, list);
    }

    return groupRes.rows.map(g => {
      const mems = membersByGroup.get(g.id) || [];
      const self = mems.find(m => m.targetId === targetId);
      const health = calculateServiceGroupHealth(
        mems.map(m => ({
          status: m.targetStatus || 'active',
          isUp: m.isUp,
          lastCheck: m.lastCheck,
          isCritical: Boolean(m.isCritical),
          lastLatency: m.lastLatency,
        })),
        g.healthMode
      );
      return {
        id: g.id,
        name: g.name,
        role: self?.role || 'custom',
        isCritical: Boolean(self?.isCritical),
        healthStatus: health.status,
      };
    });
  } catch {
    return [];
  }
}
