import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Layers,
  Plus,
  RefreshCw,
  Search,
  ArrowLeft,
  ArrowUp,
  ArrowDown,
  Trash2,
  Edit,
  ExternalLink,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Activity,
  Shield,
  X,
} from 'lucide-react';
import { useMonitor } from '../context/MonitorContext';
import {
  calculateServiceGroupHealth,
  getHealthDisplay,
  formatComponentRole,
  formatDuration,
  type ComponentRole,
  type HealthMode,
  type ServiceGroupHealthSummary,
} from '../utils/serviceGroupHealth';

interface ServiceGroupComponent {
  id: string;
  serviceGroupId: string;
  targetId: string;
  role: ComponentRole;
  isCritical: boolean;
  displayOrder: number;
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
  uptime24h?: number | null;
}

interface ServiceGroupItem {
  id: string;
  name: string;
  slug: string;
  description: string;
  healthMode: HealthMode;
  sloTarget: number;
  showOnPublicStatus: boolean;
  createdAt: string;
  updatedAt: string;
  health: ServiceGroupHealthSummary;
  uptime24h: number | null;
  totalChecks24h?: number;
  activeIncidents: number;
  components: ServiceGroupComponent[];
}

interface GroupIncident {
  id: string;
  targetId: string;
  targetName: string;
  targetUrl: string;
  componentRole: ComponentRole;
  isCritical: boolean;
  startedAt: string;
  endedAt?: string;
  durationSec?: number;
  statusCode?: number;
  errorReason?: string;
  isResolved: boolean;
}

interface SlaPeriod {
  ratio: number;
  total: number;
  up: number;
  avgLatency: number;
  downtimeSec: number;
  source: string;
}

interface GroupSlo {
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

interface ServiceGroupsProps {
  token: string | null;
  userRole: string;
  onOpenMonitor: (targetId: string) => void;
}

const ROLE_OPTIONS: { value: ComponentRole; label: string }[] = [
  { value: 'frontend', label: 'Frontend' },
  { value: 'backend', label: 'Backend' },
  { value: 'api_gateway', label: 'API Gateway' },
  { value: 'database', label: 'Database' },
  { value: 'custom', label: 'Custom' },
];

const HEALTH_MODE_OPTIONS: { value: HealthMode; label: string; desc: string }[] = [
  { value: 'STRICT', label: 'Strict', desc: 'Every active component must be UP for Operational status.' },
  { value: 'CRITICAL_ONLY', label: 'Critical only', desc: 'Only components marked critical determine group health.' },
  { value: 'DEGRADED_OK', label: 'Degraded tolerated', desc: 'Critical failures cause Major Outage; non-critical cause Degraded.' },
];

const SLA_PERIOD_LABELS: Array<{ key: string; label: string }> = [
  { key: '24h', label: '24h' },
  { key: '7d', label: '7d' },
  { key: '1m', label: '30d' },
  { key: '3m', label: '90d' },
  { key: '6m', label: '6m' },
  { key: '1y', label: '1y' },
  { key: '2y', label: '2y' },
];

function StatusBadge({ status }: { status: ServiceGroupHealthSummary['status'] }) {
  const d = getHealthDisplay(status);
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        padding: '3px 9px',
        borderRadius: '6px',
        fontSize: '11px',
        fontWeight: 500,
        color: d.color,
        backgroundColor: d.bg,
        border: `1px solid ${d.border}`,
        whiteSpace: 'nowrap',
      }}
    >
      <span style={{ width: '6px', height: '6px', borderRadius: '50%', backgroundColor: d.color }} />
      {d.label}
    </span>
  );
}

function ComponentStatusPill({ comp }: { comp: ServiceGroupComponent }) {
  if (comp.status === 'paused') {
    return <span className="badge badge-method">Paused</span>;
  }
  const hasResult = Boolean(comp.lastCheck) && typeof comp.isUp === 'boolean';
  if (!hasResult) {
    return <span className="badge badge-method">No data</span>;
  }
  return comp.isUp ? (
    <span className="badge badge-2xx">UP</span>
  ) : (
    <span className="badge badge-5xx">DOWN</span>
  );
}

function LatencyTrendChart({ components }: { components: ServiceGroupComponent[] }) {
  // Build real aggregated latency trend from the latest ping points across active components
  const points = useMemo(() => {
    const allPings = components
      .filter(c => c.status !== 'paused')
      .flatMap(c => (c.recentPings || []).map(p => ({ ts: new Date(p.timestamp).getTime(), latency: p.latency, isUp: p.isUp })))
      .filter(p => Number.isFinite(p.ts) && Number.isFinite(p.latency))
      .sort((a, b) => a.ts - b.ts);

    if (allPings.length < 2) return [];

    // Group into up to 24 time buckets so simultaneous component pings aggregate cleanly
    const minTs = allPings[0].ts;
    const maxTs = allPings[allPings.length - 1].ts;
    const bucketCount = Math.min(24, Math.max(2, allPings.length));
    const span = Math.max(1, maxTs - minTs);
    const buckets: Array<{ sumLat: number; count: number; up: number; ts: number }> = Array.from(
      { length: bucketCount },
      () => ({ sumLat: 0, count: 0, up: 0, ts: 0 })
    );

    for (const p of allPings) {
      const idx = Math.min(bucketCount - 1, Math.floor(((p.ts - minTs) / span) * bucketCount));
      buckets[idx].sumLat += p.latency;
      buckets[idx].count += 1;
      if (p.isUp) buckets[idx].up += 1;
      buckets[idx].ts = p.ts;
    }

    return buckets
      .filter(b => b.count > 0)
      .map(b => ({
        ts: b.ts,
        avgLatency: Math.round(b.sumLat / b.count),
        availability: Math.round((b.up / b.count) * 1000) / 10,
      }));
  }, [components]);

  if (points.length < 2) {
    return (
      <div
        style={{
          padding: '28px',
          textAlign: 'center',
          fontSize: '12px',
          color: 'var(--text-muted)',
          backgroundColor: 'var(--bg-input)',
          borderRadius: '8px',
          border: '1px dashed var(--border-main)',
        }}
      >
        Waiting for sufficient ping history across components to plot latency trends.
      </div>
    );
  }

  const width = 640;
  const height = 160;
  const padX = 36;
  const padY = 18;
  const maxLat = Math.max(50, ...points.map(p => p.avgLatency));
  const chartW = width - padX * 2;
  const chartH = height - padY * 2;

  const coords = points.map((p, i) => {
    const x = padX + (i / Math.max(1, points.length - 1)) * chartW;
    const y = padY + chartH - (p.avgLatency / maxLat) * chartH;
    return { x, y, ...p };
  });

  const linePath = coords.map((c, i) => `${i === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(' ');
  const areaPath = `${linePath} L ${coords[coords.length - 1].x.toFixed(1)} ${(padY + chartH).toFixed(1)} L ${coords[0].x.toFixed(1)} ${(padY + chartH).toFixed(1)} Z`;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
      <svg viewBox={`0 0 ${width} ${height}`} style={{ width: '100%', height: '160px', display: 'block' }}>
        <line x1={padX} y1={padY} x2={width - padX} y2={padY} stroke="var(--border-main)" strokeDasharray="3 3" />
        <line x1={padX} y1={padY + chartH / 2} x2={width - padX} y2={padY + chartH / 2} stroke="var(--border-main)" strokeDasharray="3 3" />
        <line x1={padX} y1={padY + chartH} x2={width - padX} y2={padY + chartH} stroke="var(--border-main)" />
        <text x={padX - 6} y={padY + 4} textAnchor="end" fontSize="10" fill="var(--text-muted)">{maxLat}ms</text>
        <text x={padX - 6} y={padY + chartH / 2 + 4} textAnchor="end" fontSize="10" fill="var(--text-muted)">{Math.round(maxLat / 2)}ms</text>
        <text x={padX - 6} y={padY + chartH + 4} textAnchor="end" fontSize="10" fill="var(--text-muted)">0</text>
        <path d={areaPath} fill="var(--color-primary)" opacity="0.1" />
        <path d={linePath} fill="none" stroke="var(--color-primary)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        {coords.map((c, idx) => (
          <circle key={idx} cx={c.x} cy={c.y} r="3" fill={c.availability < 100 ? 'var(--color-warning)' : 'var(--color-primary)'}>
            <title>{`${new Date(c.ts).toLocaleTimeString()} · Avg ${c.avgLatency}ms · ${c.availability}% up`}</title>
          </circle>
        ))}
      </svg>
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11px', color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
        <span>{new Date(points[0].ts).toLocaleTimeString()}</span>
        <span>Bucketed component response latency ({points.length} samples)</span>
        <span>{new Date(points[points.length - 1].ts).toLocaleTimeString()}</span>
      </div>
    </div>
  );
}

export const ServiceGroups: React.FC<ServiceGroupsProps> = ({ token, userRole, onOpenMonitor }) => {
  const { urlTargets: contextTargets, lastWsMessage, fetchUrlTargets } = useMonitor();
  const canEdit = userRole === 'admin' || userRole === 'operator';

  const [groups, setGroups] = useState<ServiceGroupItem[]>([]);
  const [localTargets, setLocalTargets] = useState<typeof contextTargets>([]);
  const [loadingTargets, setLoadingTargets] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);

  // Detail view data
  const [slaData, setSlaData] = useState<Record<string, SlaPeriod> | null>(null);
  const [percentiles, setPercentiles] = useState<{ p50: number | null; p95: number | null; p99: number | null; sampleCount: number } | null>(null);
  const [componentUptime, setComponentUptime] = useState<Record<string, SlaPeriod>>({});
  const [sloData, setSloData] = useState<GroupSlo | null>(null);
  const [incidents, setIncidents] = useState<GroupIncident[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);

  // Create / Edit modal state
  const [modalOpen, setModalOpen] = useState(false);
  const [editingGroup, setEditingGroup] = useState<ServiceGroupItem | null>(null);
  const [formName, setFormName] = useState('');
  const [formDesc, setFormDesc] = useState('');
  const [formMode, setFormMode] = useState<HealthMode>('STRICT');
  const [formSlo, setFormSlo] = useState('99.9');
  const [formPublic, setFormPublic] = useState(true);
  const [formSelectedGroup, setFormSelectedGroup] = useState('');
  const [formSelectedTargetIds, setFormSelectedTargetIds] = useState<string[]>([]);
  const [formSaving, setFormSaving] = useState(false);
  const [formError, setFormError] = useState('');

  // Delete confirmation modal
  const [deletingGroup, setDeletingGroup] = useState<ServiceGroupItem | null>(null);

  // Component management state
  const [addGroupFilter, setAddGroupFilter] = useState('');
  const [addTargetId, setAddTargetId] = useState('');
  const [addRole, setAddRole] = useState<ComponentRole>('custom');
  const [addCritical, setAddCritical] = useState(false);
  const [addHint, setAddHint] = useState<string | null>(null);
  const [memberSaving, setMemberSaving] = useState(false);
  const [actionMsg, setActionMsg] = useState<{ text: string; ok: boolean } | null>(null);

  const urlTargets = localTargets.length > 0 ? localTargets : contextTargets;

  const flash = useCallback((text: string, ok: boolean) => {
    setActionMsg({ text, ok });
    setTimeout(() => setActionMsg(null), 3500);
  }, []);

  const authFetch = useCallback(
    (input: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers || {});
      if (token) headers.set('Authorization', `Bearer ${token}`);
      return fetch(input, { ...init, headers });
    },
    [token]
  );

  const fetchGroups = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      setError(null);
      try {
        const res = await authFetch('/api/service-groups');
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        const data = await res.json();
        setGroups(Array.isArray(data.serviceGroups) ? data.serviceGroups : []);
      } catch (err: any) {
        setError(err?.message || 'Failed to load service groups');
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [authFetch]
  );

  const fetchGroupDetails = useCallback(
    async (groupId: string) => {
      setDetailLoading(true);
      try {
        const [slaRes, sloRes, incRes] = await Promise.all([
          authFetch(`/api/service-groups/${encodeURIComponent(groupId)}/sla`),
          authFetch(`/api/service-groups/${encodeURIComponent(groupId)}/slo`),
          authFetch(`/api/service-groups/${encodeURIComponent(groupId)}/incidents?limit=50`),
        ]);
        if (slaRes.ok) {
          const d = await slaRes.json();
          setSlaData(d.sla || null);
          setPercentiles(d.percentiles || null);
          setComponentUptime(d.componentUptime || {});
        }
        if (sloRes.ok) {
          const d = await sloRes.json();
          setSloData(d.slo || null);
        }
        if (incRes.ok) {
          const d = await incRes.json();
          setIncidents(Array.isArray(d.incidents) ? d.incidents : []);
        }
      } catch {} finally {
        setDetailLoading(false);
      }
    },
    [authFetch]
  );

  const fetchMonitorsDirect = useCallback(async () => {
    setLoadingTargets(true);
    try {
      const res = await authFetch('/api/url-monitor/targets');
      if (res.ok) {
        const data = await res.json();
        const list = (data.targets || []).map((t: any) => ({
          id: t.id,
          name: t.name,
          url: t.url,
          method: t.method || 'GET',
          status: t.status === 'paused' ? 'paused' as const : 'active' as const,
          group: t.group || '',
          isUp: typeof t.isUp === 'boolean' ? t.isUp : null,
          lastStatusCode: typeof t.lastStatusCode === 'number' ? t.lastStatusCode : null,
          lastLatency: typeof t.lastLatency === 'number' ? t.lastLatency : null,
          lastCheck: t.lastCheck || null,
          certExpDays: t.certExpDays,
          recentPings: Array.isArray(t.recentPings) ? t.recentPings : [],
          showOnPublicStatus: t.showOnPublicStatus !== false,
        }));
        setLocalTargets(list);
      }
    } catch {} finally {
      setLoadingTargets(false);
    }
  }, [authFetch]);

  useEffect(() => {
    fetchGroups();
    fetchMonitorsDirect();
    fetchUrlTargets();
  }, [fetchGroups, fetchMonitorsDirect, fetchUrlTargets]);

  useEffect(() => {
    if (selectedGroupId) {
      fetchGroupDetails(selectedGroupId);
    } else {
      setSlaData(null);
      setPercentiles(null);
      setComponentUptime({});
      setSloData(null);
      setIncidents([]);
    }
  }, [selectedGroupId, fetchGroupDetails]);

  // Real-time WebSocket updates: update component status & recalculate group health instantly
  useEffect(() => {
    if (!lastWsMessage || lastWsMessage.type !== 'url_target_ping' || !lastWsMessage.target) return;
    const updated = lastWsMessage.target;
    let shouldRefreshDetailsForSelected = false;

    setGroups(prev =>
      prev.map(group => {
        const hasMember = group.components.some(c => c.targetId === updated.id);
        if (!hasMember) return group;

        const nextComponents = group.components.map(c => {
          if (c.targetId !== updated.id) return c;
          const prevUp = c.isUp;
          const nextUp = typeof updated.isUp === 'boolean' ? updated.isUp : c.isUp;
          if (group.id === selectedGroupId && prevUp !== nextUp) {
            shouldRefreshDetailsForSelected = true;
          }
          return {
            ...c,
            status: updated.status === 'paused' ? 'paused' as const : c.status,
            isUp: nextUp,
            lastStatusCode: typeof updated.lastStatusCode === 'number' ? updated.lastStatusCode : c.lastStatusCode,
            lastStatusText: updated.lastStatusText ?? c.lastStatusText,
            lastLatency: typeof updated.lastLatency === 'number' ? updated.lastLatency : c.lastLatency,
            lastCheck: updated.lastCheck || c.lastCheck,
            certExpDays: typeof updated.certExpDays === 'number' ? updated.certExpDays : c.certExpDays,
            recentPings: Array.isArray(updated.recentPings) ? updated.recentPings : c.recentPings,
          };
        });

        const nextHealth = calculateServiceGroupHealth(nextComponents, group.healthMode);
        return { ...group, components: nextComponents, health: nextHealth };
      })
    );

    if (shouldRefreshDetailsForSelected && selectedGroupId) {
      fetchGroupDetails(selectedGroupId);
      fetchGroups(true);
    }
  }, [lastWsMessage, selectedGroupId, fetchGroupDetails, fetchGroups]);

  const selectedGroup = useMemo(
    () => groups.find(g => g.id === selectedGroupId) || null,
    [groups, selectedGroupId]
  );

  const filteredGroups = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return groups;
    return groups.filter(
      g =>
        g.name.toLowerCase().includes(q) ||
        g.description.toLowerCase().includes(q) ||
        g.components.some(c => c.name.toLowerCase().includes(q) || c.url.toLowerCase().includes(q))
    );
  }, [groups, searchQuery]);

  const overviewStats = useMemo(() => {
    const total = groups.length;
    let operational = 0;
    let degraded = 0;
    let outage = 0;
    const uniqueTargets = new Set<string>();
    for (const g of groups) {
      if (g.health.status === 'OPERATIONAL') operational++;
      else if (g.health.status === 'DEGRADED') degraded++;
      else if (g.health.status === 'MAJOR_OUTAGE') outage++;
      for (const c of g.components) uniqueTargets.add(c.targetId);
    }
    return { total, operational, degraded, outage, totalComponents: uniqueTargets.size };
  }, [groups]);

  const availableMonitorGroups = useMemo(() => {
    const names = new Set<string>();
    for (const t of urlTargets) {
      const g = (t.group || '').trim();
      if (g) names.add(g);
    }
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [urlTargets]);

  const openCreateModal = () => {
    fetchMonitorsDirect();
    setEditingGroup(null);
    setFormName('');
    setFormDesc('');
    setFormMode('STRICT');
    setFormSlo('99.9');
    setFormPublic(true);
    setFormSelectedGroup('');
    setFormSelectedTargetIds([]);
    setFormError('');
    setModalOpen(true);
  };

  const openEditModal = (group: ServiceGroupItem) => {
    fetchMonitorsDirect();
    setEditingGroup(group);
    setFormName(group.name);
    setFormDesc(group.description);
    setFormMode(group.healthMode);
    setFormSlo(String(group.sloTarget));
    setFormPublic(group.showOnPublicStatus);
    setFormSelectedGroup('');
    setFormSelectedTargetIds(group.components.map(c => c.targetId));
    setFormError('');
    setModalOpen(true);
  };

  const handleSelectFormGroup = (grpName: string) => {
    setFormSelectedGroup(grpName);
    if (!grpName) return;
    const matches = urlTargets
      .filter(t => (t.group || '').trim().toLowerCase() === grpName.toLowerCase())
      .map(t => t.id);
    setFormSelectedTargetIds(prev => Array.from(new Set([...prev, ...matches])));
    if (!editingGroup && !formName.trim()) {
      setFormName(grpName);
    }
  };

  const handleToggleFormTarget = (targetId: string) => {
    setFormSelectedTargetIds(prev =>
      prev.includes(targetId) ? prev.filter(id => id !== targetId) : [...prev, targetId]
    );
  };

  const handleSaveGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formName.trim()) {
      setFormError('Service group name is required.');
      return;
    }
    const sloNum = Number(formSlo);
    if (!Number.isFinite(sloNum) || sloNum < 0 || sloNum > 100) {
      setFormError('SLO target must be between 0 and 100.');
      return;
    }

    setFormSaving(true);
    setFormError('');
    try {
      const endpoint = editingGroup
        ? `/api/service-groups/${encodeURIComponent(editingGroup.id)}`
        : '/api/service-groups';
      const method = editingGroup ? 'PUT' : 'POST';
      const initialTargets = formSelectedTargetIds.map((targetId, idx) => ({
        targetId,
        role: 'custom' as ComponentRole,
        isCritical: false,
        displayOrder: idx,
      }));
      const res = await authFetch(endpoint, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: formName.trim(),
          description: formDesc.trim(),
          healthMode: formMode,
          sloTarget: sloNum,
          showOnPublicStatus: formPublic,
          ...(editingGroup ? {} : { targets: initialTargets }),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setFormError(data.error || 'Failed to save service group.');
        return;
      }

      // If editing and new targets were imported from a group, attach them without removing existing roles
      if (editingGroup && formSelectedTargetIds.length > 0) {
        const existingSet = new Set(editingGroup.components.map(c => c.targetId));
        const toAdd = formSelectedTargetIds.filter(id => !existingSet.has(id));
        if (toAdd.length > 0) {
          await authFetch(`/api/service-groups/${encodeURIComponent(editingGroup.id)}/targets`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              targets: toAdd.map(targetId => ({ targetId, role: 'custom', isCritical: false })),
            }),
          });
        }
      }

      setModalOpen(false);
      await fetchGroups(true);
      if (!editingGroup && data.serviceGroup?.id) {
        setSelectedGroupId(data.serviceGroup.id);
      } else if (editingGroup) {
        fetchGroupDetails(editingGroup.id);
      }
      flash(
        editingGroup
          ? 'Service group updated.'
          : formSelectedTargetIds.length > 0
          ? `Service group created with ${formSelectedTargetIds.length} component(s).`
          : 'Service group created.',
        true
      );
    } catch (err: any) {
      setFormError(err?.message || 'Network error.');
    } finally {
      setFormSaving(false);
    }
  };

  const confirmDeleteGroup = async () => {
    if (!deletingGroup) return;
    const target = deletingGroup;
    setDeletingGroup(null);
    try {
      const res = await authFetch(`/api/service-groups/${encodeURIComponent(target.id)}`, { method: 'DELETE' });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        flash(d.error || 'Failed to delete service group.', false);
        return;
      }
      if (selectedGroupId === target.id) setSelectedGroupId(null);
      await fetchGroups(true);
      flash(`Deleted "${target.name}".`, true);
    } catch {
      flash('Network error deleting service group.', false);
    }
  };

  const handleAddMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedGroup) return;
    setAddHint(null);

    if (!addTargetId && !addGroupFilter) {
      setAddHint(
        urlTargets.length === 0
          ? 'No URL monitors exist yet. Create monitors in URL Monitor first.'
          : availableMonitorsToAdd.length === 0
          ? 'All existing URL monitors are already added to this service group.'
          : 'Select a monitor or an existing group first, then click Add component.'
      );
      return;
    }

    setMemberSaving(true);
    try {
      let targetsPayload: Array<{ targetId: string; role: ComponentRole; isCritical: boolean }> = [];
      if (addTargetId) {
        targetsPayload = [{ targetId: addTargetId, role: addRole, isCritical: addCritical }];
      } else if (addGroupFilter) {
        const existingIds = new Set(selectedGroup.components.map(c => c.targetId));
        targetsPayload = urlTargets
          .filter(t => (t.group || '').trim().toLowerCase() === addGroupFilter.toLowerCase() && !existingIds.has(t.id))
          .map(t => ({ targetId: t.id, role: addRole, isCritical: addCritical }));
        if (targetsPayload.length === 0) {
          setAddHint(`All monitors from group "${addGroupFilter}" are already in this service group.`);
          setMemberSaving(false);
          return;
        }
      }

      const res = await authFetch(`/api/service-groups/${encodeURIComponent(selectedGroup.id)}/targets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targets: targetsPayload }),
      });
      const data = await res.json();
      if (!res.ok) {
        flash(data.error || 'Failed to add monitor.', false);
        return;
      }
      setAddTargetId('');
      setAddGroupFilter('');
      setAddRole('custom');
      setAddCritical(false);
      setAddHint(null);
      await fetchGroups(true);
      await fetchGroupDetails(selectedGroup.id);
      flash(
        targetsPayload.length === 1
          ? 'Monitor added to service group.'
          : `Added ${targetsPayload.length} monitors to service group.`,
        true
      );
    } catch {
      flash('Network error adding monitor.', false);
    } finally {
      setMemberSaving(false);
    }
  };

  const handleRemoveMember = async (targetId: string) => {
    if (!selectedGroup) return;
    setMemberSaving(true);
    try {
      const res = await authFetch(
        `/api/service-groups/${encodeURIComponent(selectedGroup.id)}/targets/${encodeURIComponent(targetId)}`,
        { method: 'DELETE' }
      );
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        flash(d.error || 'Failed to remove monitor.', false);
        return;
      }
      await fetchGroups(true);
      await fetchGroupDetails(selectedGroup.id);
      flash('Monitor removed from group (endpoint remains active).', true);
    } catch {
      flash('Network error removing monitor.', false);
    } finally {
      setMemberSaving(false);
    }
  };

  const persistMembersUpdate = async (nextList: ServiceGroupComponent[]) => {
    if (!selectedGroup) return;
    setMemberSaving(true);
    try {
      const payload = nextList.map((m, idx) => ({
        targetId: m.targetId,
        role: m.role,
        isCritical: m.isCritical,
        displayOrder: idx,
      }));
      const res = await authFetch(`/api/service-groups/${encodeURIComponent(selectedGroup.id)}/targets`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targets: payload }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        flash(d.error || 'Failed to update components.', false);
        return;
      }
      await fetchGroups(true);
      await fetchGroupDetails(selectedGroup.id);
      flash('Component settings updated.', true);
    } catch {
      flash('Network error updating components.', false);
    } finally {
      setMemberSaving(false);
    }
  };

  const handleMoveMember = (idx: number, delta: -1 | 1) => {
    if (!selectedGroup) return;
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= selectedGroup.components.length) return;
    const copy = [...selectedGroup.components];
    const [moved] = copy.splice(idx, 1);
    copy.splice(nextIdx, 0, moved);
    persistMembersUpdate(copy);
  };

  const handleMemberRoleChange = (targetId: string, role: ComponentRole) => {
    if (!selectedGroup) return;
    const copy = selectedGroup.components.map(m => (m.targetId === targetId ? { ...m, role } : m));
    persistMembersUpdate(copy);
  };

  const handleMemberCriticalToggle = (targetId: string) => {
    if (!selectedGroup) return;
    const copy = selectedGroup.components.map(m =>
      m.targetId === targetId ? { ...m, isCritical: !m.isCritical } : m
    );
    persistMembersUpdate(copy);
  };

  const availableMonitorsToAdd = useMemo(() => {
    if (!selectedGroup) return [];
    const existing = new Set(selectedGroup.components.map(c => c.targetId));
    return urlTargets.filter(t => {
      if (existing.has(t.id)) return false;
      if (addGroupFilter) {
        return (t.group || '').trim().toLowerCase() === addGroupFilter.toLowerCase();
      }
      return true;
    });
  }, [selectedGroup, urlTargets, addGroupFilter]);

  const activeIncidentsList = useMemo(() => incidents.filter(i => !i.isResolved), [incidents]);
  const resolvedIncidentsList = useMemo(() => incidents.filter(i => i.isResolved), [incidents]);

  // ── Detail View ────────────────────────────────────────────────────────────
  if (selectedGroup) {
    const sla24h = slaData?.['24h'];
    const sla30d = slaData?.['1m'];
    return (
      <div className="animate-fade-in" style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
        {/* Action bar */}
        <div
          className="glass-panel"
          style={{
            padding: '20px 24px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            flexWrap: 'wrap',
            gap: '16px',
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <button
              type="button"
              onClick={() => setSelectedGroupId(null)}
              style={{
                background: 'none',
                border: 'none',
                color: 'var(--text-muted)',
                fontSize: '12px',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                padding: 0,
                width: 'fit-content',
              }}
            >
              <ArrowLeft size={14} strokeWidth={1.5} /> Back to service groups
            </button>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
              <h3 style={{ fontSize: '20px', fontWeight: 600, margin: 0 }}>{selectedGroup.name}</h3>
              <StatusBadge status={selectedGroup.health.status} />
              <span className="badge badge-method">{selectedGroup.healthMode.replace('_', ' ')}</span>
              {selectedGroup.showOnPublicStatus && (
                <span className="badge badge-method">Public</span>
              )}
            </div>
            {selectedGroup.description && (
              <p style={{ fontSize: '13px', color: 'var(--text-muted)', margin: 0 }}>{selectedGroup.description}</p>
            )}
          </div>

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={() => {
                fetchGroups(true);
                fetchGroupDetails(selectedGroup.id);
              }}
              className="btn btn-secondary"
              style={{ padding: '7px 12px', fontSize: '12px' }}
            >
              <RefreshCw size={13} strokeWidth={1.5} className={detailLoading ? 'spin-anim' : ''} /> Refresh
            </button>
            {canEdit && (
              <>
                <button
                  type="button"
                  onClick={() => openEditModal(selectedGroup)}
                  className="btn btn-secondary"
                  style={{ padding: '7px 12px', fontSize: '12px' }}
                >
                  <Edit size={13} strokeWidth={1.5} /> Edit
                </button>
                <button
                  type="button"
                  onClick={() => setDeletingGroup(selectedGroup)}
                  className="btn btn-secondary"
                  style={{ padding: '7px 12px', fontSize: '12px', color: 'var(--color-error)' }}
                >
                  <Trash2 size={13} strokeWidth={1.5} /> Delete
                </button>
              </>
            )}
          </div>
        </div>

        {actionMsg && (
          <div
            style={{
              padding: '10px 14px',
              borderRadius: '8px',
              fontSize: '12px',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              backgroundColor: actionMsg.ok ? 'rgba(34, 197, 94, 0.08)' : 'rgba(239, 68, 68, 0.08)',
              border: `1px solid ${actionMsg.ok ? 'rgba(34, 197, 94, 0.25)' : 'rgba(239, 68, 68, 0.25)'}`,
              color: actionMsg.ok ? 'var(--color-success)' : 'var(--color-error)',
            }}
          >
            {actionMsg.ok ? <CheckCircle2 size={14} strokeWidth={1.5} /> : <AlertTriangle size={14} strokeWidth={1.5} />}
            {actionMsg.text}
          </div>
        )}

        {/* A. Overall Health KPIs */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '12px' }}>
          <div className="glass-panel" style={{ padding: '16px' }}>
            <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>Healthy components</div>
            <div className="tabular-nums" style={{ fontSize: '22px', fontWeight: 600, marginTop: '6px', fontFamily: 'var(--font-mono)' }}>
              {selectedGroup.health.upComponents}/{selectedGroup.health.activeComponents}
            </div>
            <div style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '2px' }}>
              {selectedGroup.health.pausedComponents > 0 ? `${selectedGroup.health.pausedComponents} paused` : `${selectedGroup.health.totalComponents} total`}
            </div>
          </div>

          <div className="glass-panel" style={{ padding: '16px' }}>
            <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>Group uptime (24h)</div>
            <div className="tabular-nums" style={{ fontSize: '22px', fontWeight: 600, marginTop: '6px', fontFamily: 'var(--font-mono)', color: 'var(--text-primary)' }}>
              {sla24h && sla24h.total > 0
                ? `${sla24h.ratio.toFixed(2)}%`
                : selectedGroup.uptime24h !== null
                ? `${selectedGroup.uptime24h.toFixed(2)}%`
                : 'No data'}
            </div>
            <div style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '2px' }}>
              {sla24h ? `${sla24h.up}/${sla24h.total} checks (weighted)` : 'Weighted by check count'}
            </div>
          </div>

          <div className="glass-panel" style={{ padding: '16px' }}>
            <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>SLA (30d)</div>
            <div className="tabular-nums" style={{ fontSize: '22px', fontWeight: 600, marginTop: '6px', fontFamily: 'var(--font-mono)' }}>
              {sla30d && sla30d.total > 0 ? `${sla30d.ratio.toFixed(2)}%` : 'No data'}
            </div>
            <div style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '2px' }}>
              Target: {selectedGroup.sloTarget}%
            </div>
          </div>

          <div className="glass-panel" style={{ padding: '16px' }}>
            <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>SLO budget (30d)</div>
            <div
              className="tabular-nums"
              style={{
                fontSize: '22px',
                fontWeight: 600,
                marginTop: '6px',
                fontFamily: 'var(--font-mono)',
                color:
                  sloData?.burnRateStatus === 'CRITICAL_BURN'
                    ? 'var(--color-error)'
                    : sloData?.burnRateStatus === 'MODERATE_BURN'
                    ? 'var(--color-warning)'
                    : 'var(--color-success)',
              }}
            >
              {sloData ? `${sloData.remainingBudgetPercent}%` : '—'}
            </div>
            <div style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '2px' }}>
              {sloData ? `${formatDuration(sloData.consumedDownSec)} / ${formatDuration(sloData.allowedDownSec)} used` : 'Unique downtime'}
            </div>
          </div>

          <div className="glass-panel" style={{ padding: '16px' }}>
            <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>Active incidents</div>
            <div
              className="tabular-nums"
              style={{
                fontSize: '22px',
                fontWeight: 600,
                marginTop: '6px',
                fontFamily: 'var(--font-mono)',
                color: activeIncidentsList.length > 0 ? 'var(--color-error)' : 'var(--text-primary)',
              }}
            >
              {activeIncidentsList.length}
            </div>
            <div style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '2px' }}>
              Avg latency: {selectedGroup.health.avgLatency !== null ? `${selectedGroup.health.avgLatency} ms` : '—'}
            </div>
          </div>
        </div>

        {/* B. Component Monitoring Table */}
        <div className="glass-panel" style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--border-main)', paddingBottom: '12px', flexWrap: 'wrap', gap: '8px' }}>
            <div>
              <h4 style={{ fontSize: '15px', fontWeight: 600, margin: 0 }}>Component monitoring</h4>
              <p style={{ fontSize: '12px', color: 'var(--text-muted)', margin: '2px 0 0' }}>
                Each endpoint is checked independently by the synthetic monitoring engine.
              </p>
            </div>
            <span className="badge badge-method tabular-nums">{selectedGroup.components.length} components</span>
          </div>

          {selectedGroup.components.length === 0 ? (
            <div style={{ padding: '28px', textAlign: 'center', fontSize: '13px', color: 'var(--text-muted)', backgroundColor: 'var(--bg-input)', borderRadius: '8px', border: '1px dashed var(--border-main)' }}>
              No monitors assigned to this service group yet. Add existing monitors below.
            </div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px', textAlign: 'left' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid var(--border-main)', color: 'var(--text-muted)', fontSize: '12px' }}>
                    <th style={{ padding: '8px 12px', fontWeight: 500 }}>Component</th>
                    <th style={{ padding: '8px 12px', fontWeight: 500 }}>Role</th>
                    <th style={{ padding: '8px 12px', fontWeight: 500 }}>Status</th>
                    <th style={{ padding: '8px 12px', fontWeight: 500 }}>Response time</th>
                    <th style={{ padding: '8px 12px', fontWeight: 500 }}>Uptime (24h)</th>
                    <th style={{ padding: '8px 12px', fontWeight: 500 }}>Critical</th>
                    <th style={{ padding: '8px 12px', fontWeight: 500, textAlign: 'right' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {selectedGroup.components.map((comp, idx) => {
                    const compSla = componentUptime[comp.targetId];
                    const uptimeVal =
                      compSla && compSla.total > 0
                        ? `${compSla.ratio.toFixed(2)}%`
                        : typeof comp.uptime24h === 'number'
                        ? `${comp.uptime24h.toFixed(2)}%`
                        : '—';

                    return (
                      <tr key={comp.targetId} style={{ borderBottom: '1px solid var(--border-main)' }}>
                        <td style={{ padding: '12px' }}>
                          <div style={{ fontWeight: 500, color: 'var(--text-primary)' }}>{comp.name}</div>
                          <div style={{ fontSize: '11px', color: 'var(--text-muted)', fontFamily: 'var(--font-mono)', wordBreak: 'break-all' }}>
                            {comp.url}
                          </div>
                        </td>
                        <td style={{ padding: '12px' }}>
                          {canEdit ? (
                            <select
                              className="input-field"
                              value={comp.role}
                              disabled={memberSaving}
                              onChange={e => handleMemberRoleChange(comp.targetId, e.target.value as ComponentRole)}
                              style={{ fontSize: '12px', padding: '4px 8px', width: 'auto', minWidth: '115px' }}
                            >
                              {ROLE_OPTIONS.map(o => (
                                <option key={o.value} value={o.value}>{o.label}</option>
                              ))}
                            </select>
                          ) : (
                            <span className="badge badge-method">{formatComponentRole(comp.role)}</span>
                          )}
                        </td>
                        <td style={{ padding: '12px' }}>
                          <ComponentStatusPill comp={comp} />
                        </td>
                        <td className="tabular-nums" style={{ padding: '12px', fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)' }}>
                          {typeof comp.lastLatency === 'number' ? `${comp.lastLatency} ms` : '—'}
                        </td>
                        <td className="tabular-nums" style={{ padding: '12px', fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)' }}>
                          {uptimeVal}
                        </td>
                        <td style={{ padding: '12px' }}>
                          {canEdit ? (
                            <button
                              type="button"
                              onClick={() => handleMemberCriticalToggle(comp.targetId)}
                              disabled={memberSaving}
                              className="badge"
                              style={{
                                cursor: 'pointer',
                                backgroundColor: comp.isCritical ? 'rgba(239, 68, 68, 0.12)' : 'var(--bg-hover)',
                                color: comp.isCritical ? 'var(--color-error)' : 'var(--text-muted)',
                                border: `1px solid ${comp.isCritical ? 'rgba(239, 68, 68, 0.3)' : 'var(--border-main)'}`,
                              }}
                            >
                              <Shield size={11} strokeWidth={1.5} />
                              {comp.isCritical ? 'Critical' : 'Standard'}
                            </button>
                          ) : (
                            <span className="badge badge-method">{comp.isCritical ? 'Critical' : 'Standard'}</span>
                          )}
                        </td>
                        <td style={{ padding: '12px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                          <div style={{ display: 'inline-flex', gap: '4px', alignItems: 'center' }}>
                            <button
                              type="button"
                              onClick={() => onOpenMonitor(comp.targetId)}
                              className="btn btn-secondary"
                              style={{ padding: '4px 8px', fontSize: '11px' }}
                              title="Open individual monitor details"
                            >
                              <ExternalLink size={12} strokeWidth={1.5} /> Monitor
                            </button>
                            {canEdit && (
                              <>
                                <button
                                  type="button"
                                  disabled={idx === 0 || memberSaving}
                                  onClick={() => handleMoveMember(idx, -1)}
                                  className="btn btn-secondary"
                                  style={{ padding: '4px 6px' }}
                                  title="Move up"
                                >
                                  <ArrowUp size={12} strokeWidth={1.5} />
                                </button>
                                <button
                                  type="button"
                                  disabled={idx === selectedGroup.components.length - 1 || memberSaving}
                                  onClick={() => handleMoveMember(idx, 1)}
                                  className="btn btn-secondary"
                                  style={{ padding: '4px 6px' }}
                                  title="Move down"
                                >
                                  <ArrowDown size={12} strokeWidth={1.5} />
                                </button>
                                <button
                                  type="button"
                                  disabled={memberSaving}
                                  onClick={() => handleRemoveMember(comp.targetId)}
                                  className="btn btn-secondary"
                                  style={{ padding: '4px 6px', color: 'var(--color-error)' }}
                                  title="Remove from group"
                                >
                                  <Trash2 size={12} strokeWidth={1.5} />
                                </button>
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* E. Add Existing Monitor / Import by Group */}
          {canEdit && (
            <form
              onSubmit={handleAddMember}
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
                paddingTop: '14px',
                borderTop: '1px solid var(--border-main)',
              }}
            >
              <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'flex-end' }}>
                {availableMonitorGroups.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', width: '180px' }}>
                    <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)' }}>
                      Group filter
                    </label>
                    <select
                      className="input-field"
                      value={addGroupFilter}
                      onChange={e => {
                        setAddGroupFilter(e.target.value);
                        setAddTargetId('');
                        setAddHint(null);
                      }}
                    >
                      <option value="">All groups</option>
                      {availableMonitorGroups.map(g => (
                        <option key={g} value={g}>{g}</option>
                      ))}
                    </select>
                  </div>
                )}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', flex: '1 1 240px' }}>
                  <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)' }}>
                    Add existing monitor
                  </label>
                  <select
                    className="input-field"
                    value={addTargetId}
                    onChange={e => {
                      setAddTargetId(e.target.value);
                      setAddHint(null);
                    }}
                  >
                    <option value="">
                      {loadingTargets
                        ? 'Loading monitors…'
                        : addGroupFilter
                        ? `Add all remaining from "${addGroupFilter}" (${availableMonitorsToAdd.length})`
                        : urlTargets.length === 0
                        ? 'No URL monitors created yet'
                        : availableMonitorsToAdd.length === 0
                        ? 'All monitors already added'
                        : 'Select a monitor…'}
                    </option>
                    {availableMonitorsToAdd.map(t => (
                      <option key={t.id} value={t.id}>
                        {t.name}{t.group ? ` [${t.group}]` : ''} — {t.url}
                      </option>
                    ))}
                  </select>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', width: '140px' }}>
                  <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)' }}>Role</label>
                  <select
                    className="input-field"
                    value={addRole}
                    onChange={e => setAddRole(e.target.value as ComponentRole)}
                  >
                    {ROLE_OPTIONS.map(o => (
                      <option key={o.value} value={o.value}>{o.label}</option>
                    ))}
                  </select>
                </div>
                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    fontSize: '12px',
                    color: 'var(--text-secondary)',
                    height: '36px',
                    padding: '0 10px',
                    borderRadius: '8px',
                    backgroundColor: 'var(--bg-input)',
                    border: '1px solid var(--border-main)',
                    cursor: 'pointer',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={addCritical}
                    onChange={e => setAddCritical(e.target.checked)}
                    style={{ accentColor: 'var(--color-primary)' }}
                  />
                  Critical
                </label>
                <button
                  type="submit"
                  disabled={memberSaving}
                  className="btn btn-primary"
                  style={{ height: '36px' }}
                >
                  <Plus size={14} strokeWidth={1.5} />
                  {memberSaving
                    ? 'Adding…'
                    : !addTargetId && addGroupFilter
                    ? `Add group (${availableMonitorsToAdd.length})`
                    : 'Add component'}
                </button>
              </div>
              {addHint && (
                <div style={{ fontSize: '12px', color: 'var(--color-warning)' }}>{addHint}</div>
              )}
            </form>
          )}
        </div>

        {/* C. Performance (SLA & Latency Trend) */}
        <div className="glass-panel" style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div style={{ borderBottom: '1px solid var(--border-main)', paddingBottom: '12px', display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Activity size={16} strokeWidth={1.5} color="var(--text-secondary)" />
            <h4 style={{ fontSize: '15px', fontWeight: 600, margin: 0 }}>Performance &amp; weighted SLA</h4>
          </div>

          <LatencyTrendChart components={selectedGroup.components} />

          {/* SQL Latency Percentiles (24h) */}
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '10px', padding: '10px 12px', borderRadius: '8px', backgroundColor: 'var(--bg-input)', border: '1px solid var(--border-main)' }}>
            <span style={{ fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary)', marginRight: 'auto' }}>
              Latency percentiles (24h)
            </span>
            {percentiles && percentiles.sampleCount > 0 ? (
              <>
                {([
                  ['p50', percentiles.p50],
                  ['p95', percentiles.p95],
                  ['p99', percentiles.p99],
                ] as Array<[string, number | null]>).map(([label, val]) => (
                  <div key={label} style={{ display: 'flex', alignItems: 'baseline', gap: '6px', padding: '2px 8px', borderRadius: '6px', border: '1px solid var(--border-main)', backgroundColor: 'var(--bg-panel)' }}>
                    <span style={{ fontSize: '10px', color: 'var(--text-muted)', textTransform: 'uppercase' }}>{label}</span>
                    <span className="tabular-nums" style={{ fontSize: '13px', fontWeight: 600, fontFamily: 'var(--font-mono)' }}>
                      {val !== null && val !== undefined ? `${val} ms` : '—'}
                    </span>
                  </div>
                ))}
                <span style={{ fontSize: '10px', color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
                  n={percentiles.sampleCount}
                </span>
              </>
            ) : (
              <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>Insufficient monitoring data</span>
            )}
          </div>

          {slaData && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '10px', paddingTop: '8px' }}>
              {SLA_PERIOD_LABELS.map(({ key, label }) => {
                const p = slaData[key];
                if (!p) return null;
                return (
                  <div
                    key={key}
                    style={{
                      padding: '12px',
                      borderRadius: '8px',
                      backgroundColor: 'var(--bg-input)',
                      border: '1px solid var(--border-main)',
                    }}
                  >
                    <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{label}</div>
                    <div className="tabular-nums" style={{ fontSize: '16px', fontWeight: 600, fontFamily: 'var(--font-mono)', marginTop: '2px' }}>
                      {p.total > 0 ? `${p.ratio.toFixed(2)}%` : '—'}
                    </div>
                    <div className="tabular-nums" style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '2px' }}>
                      {p.total > 0 ? `${p.avgLatency}ms · ${formatDuration(p.downtimeSec)} down` : 'No checks'}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* D. Incidents */}
        <div className="glass-panel" style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div style={{ borderBottom: '1px solid var(--border-main)', paddingBottom: '12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Clock size={16} strokeWidth={1.5} color="var(--text-secondary)" />
              <h4 style={{ fontSize: '15px', fontWeight: 600, margin: 0 }}>Incidents</h4>
            </div>
            <span className="badge badge-method tabular-nums">
              {activeIncidentsList.length} active · {resolvedIncidentsList.length} resolved
            </span>
          </div>

          {incidents.length === 0 ? (
            <div style={{ padding: '24px', textAlign: 'center', fontSize: '13px', color: 'var(--text-muted)', backgroundColor: 'var(--bg-input)', borderRadius: '8px', border: '1px dashed var(--border-main)' }}>
              No incidents recorded for components in this service group.
            </div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px', textAlign: 'left' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid var(--border-main)', color: 'var(--text-muted)' }}>
                    <th style={{ padding: '8px 10px', fontWeight: 500 }}>Component</th>
                    <th style={{ padding: '8px 10px', fontWeight: 500 }}>Role</th>
                    <th style={{ padding: '8px 10px', fontWeight: 500 }}>Reason</th>
                    <th style={{ padding: '8px 10px', fontWeight: 500 }}>Started</th>
                    <th style={{ padding: '8px 10px', fontWeight: 500 }}>Resolved</th>
                    <th style={{ padding: '8px 10px', fontWeight: 500 }}>Duration</th>
                    <th style={{ padding: '8px 10px', fontWeight: 500 }}>State</th>
                  </tr>
                </thead>
                <tbody>
                  {incidents.map(inc => (
                    <tr key={inc.id} style={{ borderBottom: '1px solid var(--border-main)' }}>
                      <td style={{ padding: '10px', fontWeight: 500, color: 'var(--text-primary)' }}>{inc.targetName}</td>
                      <td style={{ padding: '10px' }}><span className="badge badge-method">{formatComponentRole(inc.componentRole)}</span></td>
                      <td style={{ padding: '10px', color: 'var(--text-secondary)' }}>
                        {inc.statusCode ? `HTTP ${inc.statusCode}` : ''}{inc.errorReason ? ` ${inc.errorReason}` : ''}
                      </td>
                      <td className="tabular-nums" style={{ padding: '10px', color: 'var(--text-muted)', fontFamily: 'var(--font-mono)', whiteSpace: 'nowrap' }}>
                        {new Date(inc.startedAt).toLocaleString()}
                      </td>
                      <td className="tabular-nums" style={{ padding: '10px', color: 'var(--text-muted)', fontFamily: 'var(--font-mono)', whiteSpace: 'nowrap' }}>
                        {inc.endedAt ? new Date(inc.endedAt).toLocaleString() : 'Ongoing'}
                      </td>
                      <td className="tabular-nums" style={{ padding: '10px', fontFamily: 'var(--font-mono)' }}>
                        {inc.durationSec ? formatDuration(inc.durationSec) : '—'}
                      </td>
                      <td style={{ padding: '10px' }}>
                        {inc.isResolved ? (
                          <span className="badge badge-2xx">Resolved</span>
                        ) : (
                          <span className="badge badge-5xx">Active</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Modals */}
        {modalOpen && renderFormModal()}
        {deletingGroup && renderDeleteModal()}
      </div>
    );
  }

  function renderFormModal() {
    return (
      <div style={{ position: 'fixed', inset: 0, backgroundColor: 'rgba(0,0,0,0.6)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: '16px' }}>
        <form onSubmit={handleSaveGroup} className="glass-panel animate-slide-up" style={{ width: '100%', maxWidth: '520px', maxHeight: '90vh', overflowY: 'auto', padding: '24px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--border-main)', paddingBottom: '12px' }}>
            <h3 style={{ fontSize: '16px', fontWeight: 600, margin: 0 }}>
              {editingGroup ? 'Edit service group' : 'Create service group'}
            </h3>
            <button type="button" onClick={() => setModalOpen(false)} style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', display: 'flex' }}>
              <X size={16} strokeWidth={1.5} />
            </button>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)' }}>Name</label>
            <input
              type="text"
              required
              maxLength={100}
              className="input-field"
              placeholder="e.g. Product XYZ"
              value={formName}
              onChange={e => setFormName(e.target.value)}
            />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)' }}>Description</label>
            <input
              type="text"
              className="input-field"
              placeholder="Optional summary of this service"
              value={formDesc}
              onChange={e => setFormDesc(e.target.value)}
            />
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 120px', gap: '12px' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)' }}>Health policy</label>
              <select className="input-field" value={formMode} onChange={e => setFormMode(e.target.value as HealthMode)}>
                {HEALTH_MODE_OPTIONS.map(o => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)' }}>SLO target (%)</label>
              <input
                type="number"
                step="0.01"
                min="0"
                max="100"
                className="input-field tabular-nums"
                value={formSlo}
                onChange={e => setFormSlo(e.target.value)}
              />
            </div>
          </div>

          <p style={{ fontSize: '11px', color: 'var(--text-muted)', margin: 0 }}>
            {HEALTH_MODE_OPTIONS.find(o => o.value === formMode)?.desc}
          </p>

          {/* Optional: Import from existing monitor group & pick monitors */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', padding: '12px', borderRadius: '8px', backgroundColor: 'var(--bg-input)', border: '1px solid var(--border-main)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
              <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)' }}>
                Monitor group (optional)
              </label>
              <span className="tabular-nums" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                {formSelectedTargetIds.length} selected
              </span>
            </div>

            {availableMonitorGroups.length > 0 && (
              <select
                className="input-field"
                value={formSelectedGroup}
                onChange={e => handleSelectFormGroup(e.target.value)}
              >
                <option value="">Select an existing group to include its monitors…</option>
                {availableMonitorGroups.map(g => {
                  const count = urlTargets.filter(t => (t.group || '').trim().toLowerCase() === g.toLowerCase()).length;
                  return (
                    <option key={g} value={g}>
                      {g} ({count} monitor{count === 1 ? '' : 's'})
                    </option>
                  );
                })}
              </select>
            )}

            {loadingTargets ? (
              <div style={{ fontSize: '12px', color: 'var(--text-muted)', padding: '6px 0' }}>Loading monitors…</div>
            ) : urlTargets.length === 0 ? (
              <div style={{ fontSize: '12px', color: 'var(--text-muted)', padding: '6px 0' }}>
                No URL monitors available yet. You can create the group now and add monitors later.
              </div>
            ) : (
              <div style={{ maxHeight: '150px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                {urlTargets.map(t => {
                  const checked = formSelectedTargetIds.includes(t.id);
                  return (
                    <label
                      key={t.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '8px',
                        padding: '6px 8px',
                        borderRadius: '6px',
                        fontSize: '12px',
                        cursor: 'pointer',
                        backgroundColor: checked ? 'var(--bg-panel)' : 'transparent',
                        border: `1px solid ${checked ? 'var(--border-active)' : 'transparent'}`,
                      }}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => handleToggleFormTarget(t.id)}
                          style={{ accentColor: 'var(--color-primary)' }}
                        />
                        <span style={{ color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {t.name}
                        </span>
                      </span>
                      {t.group && (
                        <span className="badge badge-method" style={{ flexShrink: 0 }}>{t.group}</span>
                      )}
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 12px', borderRadius: '8px', backgroundColor: 'var(--bg-input)', border: '1px solid var(--border-main)', cursor: 'pointer' }}>
            <span style={{ fontSize: '13px', color: 'var(--text-primary)' }}>Show on public status portal</span>
            <input type="checkbox" checked={formPublic} onChange={e => setFormPublic(e.target.checked)} style={{ accentColor: 'var(--color-primary)' }} />
          </label>

          {formError && (
            <div style={{ fontSize: '12px', color: 'var(--color-error)' }}>{formError}</div>
          )}

          <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', paddingTop: '4px' }}>
            <button type="button" onClick={() => setModalOpen(false)} className="btn btn-secondary">Cancel</button>
            <button type="submit" disabled={formSaving} className="btn btn-primary">
              {formSaving ? 'Saving…' : editingGroup ? 'Save changes' : 'Create group'}
            </button>
          </div>
        </form>
      </div>
    );
  }

  function renderDeleteModal() {
    if (!deletingGroup) return null;
    return (
      <div style={{ position: 'fixed', inset: 0, backgroundColor: 'rgba(0,0,0,0.6)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: '16px' }}>
        <div className="glass-panel animate-slide-up" style={{ width: '100%', maxWidth: '420px', padding: '24px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <h3 style={{ fontSize: '16px', fontWeight: 600, margin: 0 }}>Delete service group</h3>
          <p style={{ fontSize: '13px', color: 'var(--text-muted)', margin: 0 }}>
            Delete <strong style={{ color: 'var(--text-primary)' }}>{deletingGroup.name}</strong>? Underlying URL monitors and their history will remain intact.
          </p>
          <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
            <button type="button" onClick={() => setDeletingGroup(null)} className="btn btn-secondary">Cancel</button>
            <button
              type="button"
              onClick={confirmDeleteGroup}
              className="btn"
              style={{ backgroundColor: 'var(--color-error)', color: '#fff', border: 'none' }}
            >
              Delete
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ── Overview View ──────────────────────────────────────────────────────────
  return (
    <div className="animate-fade-in" style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      {/* KPI Summary Strip */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '12px' }}>
        {[
          { label: 'Service groups', value: overviewStats.total, color: 'var(--text-primary)' },
          { label: 'Operational', value: overviewStats.operational, color: 'var(--color-success)' },
          { label: 'Degraded', value: overviewStats.degraded, color: 'var(--color-warning)' },
          { label: 'Major outage', value: overviewStats.outage, color: 'var(--color-error)' },
          { label: 'Monitored components', value: overviewStats.totalComponents, color: 'var(--text-primary)' },
        ].map(kpi => (
          <div key={kpi.label} className="glass-panel" style={{ padding: '16px 20px' }}>
            <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{kpi.label}</div>
            <div className="tabular-nums" style={{ fontSize: '24px', fontWeight: 600, fontFamily: 'var(--font-mono)', marginTop: '4px', color: kpi.color }}>
              {kpi.value}
            </div>
          </div>
        ))}
      </div>

      {/* Controls Bar */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
        <div style={{ position: 'relative', flex: '1 1 260px', maxWidth: '380px' }}>
          <Search size={14} strokeWidth={1.5} color="var(--text-muted)" style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)' }} />
          <input
            type="text"
            className="input-field"
            placeholder="Search service groups or endpoints…"
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
            style={{ paddingLeft: '34px' }}
          />
        </div>
        <div style={{ display: 'flex', gap: '8px' }}>
          <button type="button" onClick={() => fetchGroups()} className="btn btn-secondary">
            <RefreshCw size={14} strokeWidth={1.5} className={loading ? 'spin-anim' : ''} /> Refresh
          </button>
          {canEdit && (
            <button type="button" onClick={openCreateModal} className="btn btn-primary">
              <Plus size={14} strokeWidth={1.5} /> New service group
            </button>
          )}
        </div>
      </div>

      {actionMsg && (
        <div
          style={{
            padding: '10px 14px',
            borderRadius: '8px',
            fontSize: '12px',
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            backgroundColor: actionMsg.ok ? 'rgba(34, 197, 94, 0.08)' : 'rgba(239, 68, 68, 0.08)',
            border: `1px solid ${actionMsg.ok ? 'rgba(34, 197, 94, 0.25)' : 'rgba(239, 68, 68, 0.25)'}`,
            color: actionMsg.ok ? 'var(--color-success)' : 'var(--color-error)',
          }}
        >
          {actionMsg.ok ? <CheckCircle2 size={14} strokeWidth={1.5} /> : <AlertTriangle size={14} strokeWidth={1.5} />}
          {actionMsg.text}
        </div>
      )}

      {error && (
        <div className="glass-panel" style={{ padding: '16px 20px', color: 'var(--color-error)', fontSize: '13px', display: 'flex', alignItems: 'center', gap: '8px' }}>
          <AlertTriangle size={16} strokeWidth={1.5} /> {error}
        </div>
      )}

      {/* Cards Grid */}
      {loading ? (
        <div className="glass-panel" style={{ padding: '48px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '13px' }}>
          Loading service groups…
        </div>
      ) : filteredGroups.length === 0 ? (
        <div className="glass-panel" style={{ padding: '48px 24px', textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '12px' }}>
          <Layers size={28} strokeWidth={1.5} color="var(--text-muted)" />
          <div>
            <div style={{ fontSize: '15px', fontWeight: 600, color: 'var(--text-primary)' }}>
              {groups.length === 0 ? 'No service groups yet' : 'No matching service groups'}
            </div>
            <p style={{ fontSize: '13px', color: 'var(--text-muted)', marginTop: '4px' }}>
              {groups.length === 0
                ? 'Group frontend, backend, and API gateway endpoints under one logical product.'
                : 'Try adjusting your search query.'}
            </p>
          </div>
          {canEdit && groups.length === 0 && (
            <button type="button" onClick={openCreateModal} className="btn btn-primary">
              <Plus size={14} strokeWidth={1.5} /> Create first service group
            </button>
          )}
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', gap: '16px' }}>
          {filteredGroups.map(group => (
            <button
              key={group.id}
              type="button"
              onClick={() => setSelectedGroupId(group.id)}
              className="glass-panel"
              style={{
                padding: '20px',
                textAlign: 'left',
                cursor: 'pointer',
                display: 'flex',
                flexDirection: 'column',
                gap: '16px',
                width: '100%',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px', width: '100%' }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: '16px', fontWeight: 600, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {group.name}
                  </div>
                  {group.description && (
                    <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '2px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {group.description}
                    </div>
                  )}
                </div>
                <StatusBadge status={group.health.status} />
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '10px', width: '100%' }}>
                <div>
                  <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>Healthy</div>
                  <div className="tabular-nums" style={{ fontSize: '14px', fontWeight: 600, fontFamily: 'var(--font-mono)', marginTop: '2px', color: 'var(--text-primary)' }}>
                    {group.health.upComponents}/{group.health.activeComponents}
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>Uptime (24h)</div>
                  <div className="tabular-nums" style={{ fontSize: '14px', fontWeight: 600, fontFamily: 'var(--font-mono)', marginTop: '2px', color: 'var(--text-primary)' }}>
                    {group.uptime24h !== null ? `${group.uptime24h.toFixed(2)}%` : '—'}
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>Avg latency</div>
                  <div className="tabular-nums" style={{ fontSize: '14px', fontWeight: 600, fontFamily: 'var(--font-mono)', marginTop: '2px', color: 'var(--text-primary)' }}>
                    {group.health.avgLatency !== null ? `${group.health.avgLatency} ms` : '—'}
                  </div>
                </div>
              </div>

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: '1px solid var(--border-main)', paddingTop: '12px', width: '100%', fontSize: '12px', color: 'var(--text-muted)' }}>
                <span className="tabular-nums">{group.health.totalComponents} component{group.health.totalComponents === 1 ? '' : 's'} · {group.healthMode.replace('_', ' ')}</span>
                <span
                  className="tabular-nums"
                  style={{
                    color: group.activeIncidents > 0 ? 'var(--color-error)' : 'var(--text-muted)',
                    fontWeight: group.activeIncidents > 0 ? 500 : 400,
                  }}
                >
                  {group.activeIncidents} active incident{group.activeIncidents === 1 ? '' : 's'}
                </span>
              </div>
            </button>
          ))}
        </div>
      )}

      {modalOpen && renderFormModal()}
      {deletingGroup && renderDeleteModal()}
    </div>
  );
};
