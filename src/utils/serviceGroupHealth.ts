export type HealthMode = 'STRICT' | 'CRITICAL_ONLY' | 'DEGRADED_OK';
export type HealthStatus = 'OPERATIONAL' | 'DEGRADED' | 'MAJOR_OUTAGE' | 'PAUSED' | 'NO_DATA';
export type ComponentRole = 'frontend' | 'backend' | 'api_gateway' | 'database' | 'custom';

export interface ServiceGroupMemberLike {
  status: string;
  isUp?: boolean | null;
  lastCheck?: string | null;
  isCritical: boolean;
  lastLatency?: number | null;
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

export function calculateServiceGroupHealth(
  members: ServiceGroupMemberLike[],
  healthMode: HealthMode = 'STRICT'
): ServiceGroupHealthSummary {
  const mode: HealthMode =
    healthMode === 'CRITICAL_ONLY' || healthMode === 'DEGRADED_OK' ? healthMode : 'STRICT';
  const totalComponents = members.length;
  const pausedMembers = members.filter(m => m.status === 'paused');
  const activeMembers = members.filter(m => m.status !== 'paused');

  const classify = (list: ServiceGroupMemberLike[]) => {
    let up = 0;
    let down = 0;
    let unknown = 0;
    const latencies: number[] = [];
    for (const m of list) {
      const hasResult = Boolean(m.lastCheck) && typeof m.isUp === 'boolean';
      if (!hasResult) {
        unknown++;
      } else {
        if (m.isUp) up++;
        else down++;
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
    if (knownCrit === 0) status = 'NO_DATA';
    else if (criticalStats.down === criticalActive.length) status = 'MAJOR_OUTAGE';
    else if (criticalStats.down > 0 || criticalStats.unknown > 0) status = 'DEGRADED';
    else status = 'OPERATIONAL';
  } else if (mode === 'DEGRADED_OK') {
    const knownActive = activeStats.up + activeStats.down;
    if (knownActive === 0) status = 'NO_DATA';
    else if (criticalStats.down > 0 || activeStats.down === activeMembers.length) status = 'MAJOR_OUTAGE';
    else if (activeStats.down > 0 || activeStats.unknown > 0) status = 'DEGRADED';
    else status = 'OPERATIONAL';
  } else {
    const knownActive = activeStats.up + activeStats.down;
    if (knownActive === 0) status = 'NO_DATA';
    else if (activeStats.down === activeMembers.length) status = 'MAJOR_OUTAGE';
    else if (activeStats.down > 0 || activeStats.unknown > 0) status = 'DEGRADED';
    else status = 'OPERATIONAL';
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

export function getHealthDisplay(status: HealthStatus): { label: string; color: string; bg: string; border: string } {
  switch (status) {
    case 'OPERATIONAL':
      return {
        label: 'Operational',
        color: 'var(--color-success)',
        bg: 'rgba(34, 197, 94, 0.1)',
        border: 'rgba(34, 197, 94, 0.25)',
      };
    case 'DEGRADED':
      return {
        label: 'Degraded',
        color: 'var(--color-warning)',
        bg: 'rgba(234, 179, 8, 0.1)',
        border: 'rgba(234, 179, 8, 0.25)',
      };
    case 'MAJOR_OUTAGE':
      return {
        label: 'Major Outage',
        color: 'var(--color-error)',
        bg: 'rgba(239, 68, 68, 0.1)',
        border: 'rgba(239, 68, 68, 0.25)',
      };
    case 'PAUSED':
      return {
        label: 'Paused',
        color: 'var(--text-muted)',
        bg: 'rgba(148, 163, 184, 0.1)',
        border: 'rgba(148, 163, 184, 0.22)',
      };
    default:
      return {
        label: 'No Data',
        color: 'var(--text-secondary)',
        bg: 'rgba(148, 163, 184, 0.08)',
        border: 'rgba(148, 163, 184, 0.2)',
      };
  }
}

export function formatComponentRole(role: string): string {
  switch (role) {
    case 'frontend': return 'Frontend';
    case 'backend': return 'Backend';
    case 'api_gateway': return 'API Gateway';
    case 'database': return 'Database';
    default: return 'Custom';
  }
}

export function formatDuration(seconds?: number): string {
  if (!seconds || seconds <= 0) return '0s';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

/** Computes a linear-interpolated percentile (e.g. 90 for p90). Returns null when no valid samples exist. */
export function computeLatencyPercentile(samples: Array<number | null | undefined>, percentile: number): number | null {
  const valid = samples.filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const idx = (Math.min(100, Math.max(0, percentile)) / 100) * (valid.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return Math.round(valid[lo]);
  const weight = idx - lo;
  return Math.round(valid[lo] * (1 - weight) + valid[hi] * weight);
}

/** Weighted availability % across targets' recentPings. Returns null when zero checks exist. */
export function computeWeightedUptimeFromPings(
  targets: Array<{ recentPings?: Array<{ isUp: boolean }> }>
): { percent: number | null; up: number; total: number } {
  let up = 0;
  let total = 0;
  for (const t of targets) {
    const pings = t.recentPings || [];
    for (const p of pings) {
      total++;
      if (p.isUp) up++;
    }
  }
  if (total === 0) return { percent: null, up: 0, total: 0 };
  return { percent: Math.round((up / total) * 10000) / 100, up, total };
}
