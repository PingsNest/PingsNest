import React, { useState, useEffect, useCallback } from 'react';
import {
  Target,
  Save,
  RefreshCw,
  Calendar,
  CheckCircle2,
  AlertCircle,
  Lock,
} from 'lucide-react';
import { useMonitor } from '../context/MonitorContext';
import { formatDuration } from '../utils/serviceGroupHealth';

interface ErrorBudget {
  windowSec: number;
  targetPercent: number;
  allowedDownSec: number;
  consumedDownSec: number;
  remainingBudgetSec: number;
  remainingBudgetPercent: number;
  consumedBudgetPercent: number;
  status: 'HEALTHY' | 'AT_RISK' | 'EXHAUSTED';
}

interface SlaBucketRow {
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

interface SlaReport {
  scope: 'global' | 'service_group' | 'target';
  scopeId: string | null;
  scopeName: string;
  settings: { slaTarget: number; sliTarget: number; scanStartDate: string | null };
  customRange: {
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
  };
  monthly: SlaBucketRow[];
  quarterly: SlaBucketRow[];
  halfYear: SlaBucketRow[];
  yearly: SlaBucketRow[];
}

interface SlaSettingsProps {
  userRole?: string;
}

const SLA_PRESETS = [99, 99.5, 99.9, 99.95, 99.99];
const SLI_PRESETS = [99.5, 99.9, 99.95, 99.99];

type PeriodTab = 'monthly' | 'quarterly' | 'halfYear' | 'yearly';

function budgetColor(status: ErrorBudget['status']): string {
  if (status === 'EXHAUSTED') return 'var(--color-error)';
  if (status === 'AT_RISK') return 'var(--color-warning)';
  return 'var(--color-success)';
}

function budgetLabel(status: ErrorBudget['status']): string {
  if (status === 'EXHAUSTED') return 'Exhausted';
  if (status === 'AT_RISK') return 'At risk';
  return 'Healthy';
}

function previewAllowance(days: number, pct: number): string {
  if (!Number.isFinite(pct) || pct <= 0 || pct > 100) return '—';
  const sec = Math.round(days * 86400 * ((100 - pct) / 100));
  return formatDuration(sec);
}

export const SlaSettings: React.FC<SlaSettingsProps> = ({ userRole }) => {
  const { urlTargets } = useMonitor();
  const isAdmin = userRole === 'admin';

  // Form settings state
  const [slaTarget, setSlaTarget] = useState('99.9');
  const [sliTarget, setSliTarget] = useState('99.9');
  const [scanStartDate, setScanStartDate] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<{ text: string; ok: boolean } | null>(null);

  // Report scope state
  const [scope, setScope] = useState<'global' | 'service_group' | 'target'>('global');
  const [scopeId, setScopeId] = useState('');
  const [serviceGroups, setServiceGroups] = useState<Array<{ id: string; name: string }>>([]);
  const [periodTab, setPeriodTab] = useState<PeriodTab>('monthly');
  const [report, setReport] = useState<SlaReport | null>(null);
  const [loadingReport, setLoadingReport] = useState(false);
  const [reportError, setReportError] = useState<string | null>(null);

  const authFetch = useCallback((input: string, init: RequestInit = {}) => {
    const token = localStorage.getItem('nova_auth_token');
    const headers = new Headers(init.headers || {});
    if (token && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${token}`);
    }
    return fetch(input, { ...init, headers });
  }, []);

  const fetchSettings = useCallback(async () => {
    try {
      const res = await authFetch('/api/sla/settings');
      if (res.ok) {
        const data = await res.json();
        if (data.settings) {
          setSlaTarget(String(data.settings.slaTarget ?? 99.9));
          setSliTarget(String(data.settings.sliTarget ?? 99.9));
          setScanStartDate(data.settings.scanStartDate || '');
        }
      }
    } catch {}
  }, [authFetch]);

  const fetchServiceGroups = useCallback(async () => {
    try {
      const res = await authFetch('/api/service-groups');
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.serviceGroups)) {
          setServiceGroups(data.serviceGroups.map((g: any) => ({ id: g.id, name: g.name })));
        }
      }
    } catch {}
  }, [authFetch]);

  const fetchReport = useCallback(async () => {
    if ((scope === 'service_group' || scope === 'target') && !scopeId) {
      setReport(null);
      return;
    }
    setLoadingReport(true);
    setReportError(null);
    try {
      const params = new URLSearchParams({ scope });
      if (scope !== 'global' && scopeId) params.set('id', scopeId);
      const res = await authFetch(`/api/sla/report?${params.toString()}`);
      const data = await res.json();
      if (!res.ok) {
        setReportError(data.error || 'Failed to load SLA/SLI report.');
      } else {
        setReport(data.report || null);
      }
    } catch (err: any) {
      setReportError(err?.message || 'Network error loading SLA/SLI report.');
    } finally {
      setLoadingReport(false);
    }
  }, [authFetch, scope, scopeId]);

  useEffect(() => {
    fetchSettings();
    fetchServiceGroups();
  }, [fetchSettings, fetchServiceGroups]);

  useEffect(() => {
    fetchReport();
  }, [fetchReport]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdmin) return;
    const slaNum = Number(slaTarget);
    const sliNum = Number(sliTarget);
    if (!Number.isFinite(slaNum) || slaNum <= 0 || slaNum > 100) {
      setSaveMsg({ text: 'SLA target must be greater than 0 and at most 100.', ok: false });
      return;
    }
    if (!Number.isFinite(sliNum) || sliNum <= 0 || sliNum > 100) {
      setSaveMsg({ text: 'SLI target must be greater than 0 and at most 100.', ok: false });
      return;
    }

    setSaving(true);
    setSaveMsg(null);
    try {
      const res = await authFetch('/api/sla/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slaTarget: slaNum,
          sliTarget: sliNum,
          scanStartDate: scanStartDate.trim() || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setSaveMsg({ text: data.error || 'Failed to save SLA/SLI settings.', ok: false });
        return;
      }
      setSaveMsg({ text: 'SLA/SLI policy saved and budgets recalculated.', ok: true });
      await fetchReport();
    } catch (err: any) {
      setSaveMsg({ text: err?.message || 'Network error saving SLA/SLI settings.', ok: false });
    } finally {
      setSaving(false);
    }
  };

  const parsedSla = Number(slaTarget);
  const activeRows: SlaBucketRow[] = report ? report[periodTab] : [];

  const summaryCards: Array<{ title: string; row: SlaBucketRow | null }> = report
    ? [
        { title: 'Current Month', row: report.monthly[0] || null },
        { title: 'Current Quarter', row: report.quarterly[0] || null },
        { title: '6-Month Window', row: report.halfYear[0] || null },
        { title: 'Current Year', row: report.yearly[0] || null },
      ]
    : [];

  return (
    <div className="animate-fade-in" style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      {/* Policy Configuration Card */}
      <div className="glass-panel" style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '20px' }}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '12px',
            borderBottom: '1px solid var(--border-main)',
            paddingBottom: '12px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <Target size={16} strokeWidth={1.5} color="var(--text-secondary)" />
            <div>
              <h3 style={{ fontSize: '16px', fontWeight: 600, margin: 0 }}>SLA &amp; SLI Policy</h3>
              <p style={{ fontSize: '12px', color: 'var(--text-muted)', margin: '2px 0 0' }}>
                Define custom availability targets, scan start date, and view monthly, quarterly, 6-month, and yearly error budgets.
              </p>
            </div>
          </div>
          {!isAdmin && (
            <span className="badge badge-method">
              <Lock size={11} strokeWidth={1.5} /> Read-only (Admin to edit)
            </span>
          )}
        </div>

        <form onSubmit={handleSave} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '16px' }}>
            {/* SLA Target */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)' }}>
                Custom SLA target (%)
              </label>
              <input
                type="number"
                step="0.001"
                min="0.001"
                max="100"
                disabled={!isAdmin}
                className="input-field tabular-nums"
                value={slaTarget}
                onChange={e => setSlaTarget(e.target.value)}
              />
              <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                {SLA_PRESETS.map(p => (
                  <button
                    key={p}
                    type="button"
                    disabled={!isAdmin}
                    onClick={() => setSlaTarget(String(p))}
                    className="badge"
                    style={{
                      cursor: isAdmin ? 'pointer' : 'default',
                      backgroundColor: Number(slaTarget) === p ? 'var(--bg-panel)' : 'transparent',
                      color: Number(slaTarget) === p ? 'var(--text-primary)' : 'var(--text-muted)',
                      border: `1px solid ${Number(slaTarget) === p ? 'var(--color-primary)' : 'var(--border-main)'}`,
                    }}
                  >
                    {p}%
                  </button>
                ))}
              </div>
            </div>

            {/* SLI Target */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)' }}>
                Custom SLI target (%)
              </label>
              <input
                type="number"
                step="0.001"
                min="0.001"
                max="100"
                disabled={!isAdmin}
                className="input-field tabular-nums"
                value={sliTarget}
                onChange={e => setSliTarget(e.target.value)}
              />
              <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                {SLI_PRESETS.map(p => (
                  <button
                    key={p}
                    type="button"
                    disabled={!isAdmin}
                    onClick={() => setSliTarget(String(p))}
                    className="badge"
                    style={{
                      cursor: isAdmin ? 'pointer' : 'default',
                      backgroundColor: Number(sliTarget) === p ? 'var(--bg-panel)' : 'transparent',
                      color: Number(sliTarget) === p ? 'var(--text-primary)' : 'var(--text-muted)',
                      border: `1px solid ${Number(sliTarget) === p ? 'var(--color-primary)' : 'var(--border-main)'}`,
                    }}
                  >
                    {p}%
                  </button>
                ))}
              </div>
            </div>

            {/* Scan Start Date */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '6px' }}>
                <Calendar size={12} strokeWidth={1.5} /> Scan start date (optional)
              </label>
              <div style={{ display: 'flex', gap: '6px' }}>
                <input
                  type="date"
                  disabled={!isAdmin}
                  className="input-field tabular-nums"
                  value={scanStartDate}
                  onChange={e => setScanStartDate(e.target.value)}
                />
                {isAdmin && scanStartDate && (
                  <button
                    type="button"
                    onClick={() => setScanStartDate('')}
                    className="btn btn-secondary"
                    style={{ padding: '0 10px', fontSize: '12px' }}
                  >
                    Clear
                  </button>
                )}
              </div>
              <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                {scanStartDate
                  ? `Only checks and incidents from ${scanStartDate} onward are included.`
                  : 'Leave empty to scan all available monitoring history.'}
              </span>
            </div>
          </div>

          {/* Live Downtime Allowance Preview */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
              gap: '10px',
              padding: '12px',
              borderRadius: '8px',
              backgroundColor: 'var(--bg-input)',
              border: '1px solid var(--border-main)',
            }}
          >
            {[
              { label: 'Allowed / Month (30d)', value: previewAllowance(30, parsedSla) },
              { label: 'Allowed / Quarter (90d)', value: previewAllowance(90, parsedSla) },
              { label: 'Allowed / 6 Months (180d)', value: previewAllowance(180, parsedSla) },
              { label: 'Allowed / Year (365d)', value: previewAllowance(365, parsedSla) },
            ].map(item => (
              <div key={item.label}>
                <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{item.label}</div>
                <div className="tabular-nums" style={{ fontSize: '14px', fontWeight: 600, fontFamily: 'var(--font-mono)', marginTop: '2px' }}>
                  {item.value}
                </div>
              </div>
            ))}
          </div>

          {saveMsg && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                padding: '10px 12px',
                borderRadius: '8px',
                fontSize: '12px',
                backgroundColor: saveMsg.ok ? 'rgba(34, 197, 94, 0.08)' : 'rgba(239, 68, 68, 0.08)',
                color: saveMsg.ok ? 'var(--color-success)' : 'var(--color-error)',
                border: `1px solid ${saveMsg.ok ? 'rgba(34, 197, 94, 0.25)' : 'rgba(239, 68, 68, 0.25)'}`,
              }}
            >
              {saveMsg.ok ? <CheckCircle2 size={14} strokeWidth={1.5} /> : <AlertCircle size={14} strokeWidth={1.5} />}
              {saveMsg.text}
            </div>
          )}

          {isAdmin && (
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button type="submit" disabled={saving} className="btn btn-primary">
                {saving ? <RefreshCw size={14} strokeWidth={1.5} className="spin-anim" /> : <Save size={14} strokeWidth={1.5} />}
                {saving ? 'Saving…' : 'Save SLA & SLI policy'}
              </button>
            </div>
          )}
        </form>
      </div>

      {/* Scope Filter Bar */}
      <div className="glass-panel" style={{ padding: '16px 20px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '12px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)' }}>Scope</span>
          <select
            className="input-field"
            value={scope}
            onChange={e => {
              const next = e.target.value as 'global' | 'service_group' | 'target';
              setScope(next);
              if (next === 'service_group') setScopeId(serviceGroups[0]?.id || '');
              else if (next === 'target') setScopeId(urlTargets[0]?.id || '');
              else setScopeId('');
            }}
            style={{ width: 'auto', minWidth: '170px' }}
          >
            <option value="global">All monitored endpoints</option>
            <option value="service_group">Service group</option>
            <option value="target">Single URL monitor</option>
          </select>

          {scope === 'service_group' && (
            <select
              className="input-field"
              value={scopeId}
              onChange={e => setScopeId(e.target.value)}
              style={{ width: 'auto', minWidth: '200px' }}
            >
              {serviceGroups.length === 0 && <option value="">No service groups</option>}
              {serviceGroups.map(g => (
                <option key={g.id} value={g.id}>{g.name}</option>
              ))}
            </select>
          )}

          {scope === 'target' && (
            <select
              className="input-field"
              value={scopeId}
              onChange={e => setScopeId(e.target.value)}
              style={{ width: 'auto', minWidth: '220px' }}
            >
              {urlTargets.length === 0 && <option value="">No monitors</option>}
              {urlTargets.map(t => (
                <option key={t.id} value={t.id}>{t.name}</option>
              ))}
            </select>
          )}
        </div>

        <button type="button" onClick={fetchReport} disabled={loadingReport} className="btn btn-secondary" style={{ fontSize: '12px', padding: '6px 12px' }}>
          <RefreshCw size={13} strokeWidth={1.5} className={loadingReport ? 'spin-anim' : ''} /> Refresh report
        </button>
      </div>

      {reportError && (
        <div className="glass-panel" style={{ padding: '14px 18px', fontSize: '13px', color: 'var(--color-error)', display: 'flex', alignItems: 'center', gap: '8px' }}>
          <AlertCircle size={15} strokeWidth={1.5} /> {reportError}
        </div>
      )}

      {/* Custom Range Overview */}
      {report && (
        <div className="glass-panel" style={{ padding: '20px 24px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
            <div>
              <h4 style={{ fontSize: '14px', fontWeight: 600, margin: 0 }}>
                Overall since {report.customRange.startDate} — {report.scopeName}
              </h4>
              <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                {report.customRange.upChecks}/{report.customRange.totalChecks} checks passed · SLA {report.settings.slaTarget}% · SLI {report.settings.sliTarget}%
              </span>
            </div>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
              <span className={report.customRange.slaMet === null ? 'badge badge-method' : report.customRange.slaMet ? 'badge badge-2xx' : 'badge badge-5xx'}>
                SLA: {report.customRange.availabilityPercent !== null ? `${report.customRange.availabilityPercent.toFixed(2)}%` : 'No data'}
              </span>
              <span className={report.customRange.sliMet === null ? 'badge badge-method' : report.customRange.sliMet ? 'badge badge-2xx' : 'badge badge-5xx'}>
                SLI: {report.customRange.sliMet === null ? 'No data' : report.customRange.sliMet ? 'Met' : 'Breached'}
              </span>
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px' }}>
            {[
              { label: 'SLA Error Budget', b: report.customRange.slaBudget },
              { label: 'SLI Error Budget', b: report.customRange.sliBudget },
            ].map(({ label, b }) => (
              <div key={label} style={{ padding: '12px', borderRadius: '8px', backgroundColor: 'var(--bg-input)', border: '1px solid var(--border-main)', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px' }}>
                  <span style={{ color: 'var(--text-secondary)', fontWeight: 500 }}>{label}</span>
                  <span className="tabular-nums" style={{ color: budgetColor(b.status), fontWeight: 500 }}>
                    {b.remainingBudgetPercent.toFixed(1)}% left · {budgetLabel(b.status)}
                  </span>
                </div>
                <div style={{ height: '6px', borderRadius: '3px', backgroundColor: 'rgba(148,163,184,0.18)', overflow: 'hidden' }}>
                  <div style={{ height: '100%', width: `${Math.min(100, b.remainingBudgetPercent)}%`, backgroundColor: budgetColor(b.status), transition: 'width 0.2s ease' }} />
                </div>
                <div className="tabular-nums" style={{ fontSize: '11px', color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
                  {formatDuration(b.consumedDownSec)} used / {formatDuration(b.allowedDownSec)} allowed
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Current Period Budget Cards (Month / Quarter / 6-Month / Year) */}
      {summaryCards.length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '12px' }}>
          {summaryCards.map(({ title, row }) => (
            <div key={title} className="glass-panel" style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{title}</span>
                {row && <span style={{ fontSize: '11px', color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>{row.label}</span>}
              </div>
              <div className="tabular-nums" style={{ fontSize: '22px', fontWeight: 600, fontFamily: 'var(--font-mono)' }}>
                {row && row.availabilityPercent !== null ? `${row.availabilityPercent.toFixed(2)}%` : '—'}
              </div>
              {row ? (
                <>
                  <div style={{ height: '5px', borderRadius: '3px', backgroundColor: 'rgba(148,163,184,0.18)', overflow: 'hidden' }}>
                    <div style={{ height: '100%', width: `${Math.min(100, row.slaBudget.remainingBudgetPercent)}%`, backgroundColor: budgetColor(row.slaBudget.status) }} />
                  </div>
                  <div className="tabular-nums" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                    Budget: {formatDuration(row.slaBudget.remainingBudgetSec)} left ({row.slaBudget.remainingBudgetPercent.toFixed(1)}%)
                  </div>
                </>
              ) : (
                <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>No checks in window</div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Breakdown Table */}
      <div className="glass-panel" style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px', borderBottom: '1px solid var(--border-main)', paddingBottom: '10px' }}>
          <h4 style={{ fontSize: '14px', fontWeight: 600, margin: 0 }}>Period breakdown &amp; budgets</h4>
          <div style={{ display: 'flex', gap: '4px' }}>
            {([
              { id: 'monthly', label: 'Monthly' },
              { id: 'quarterly', label: 'Quarterly' },
              { id: 'halfYear', label: '6-Month' },
              { id: 'yearly', label: 'Yearly' },
            ] as const).map(tab => {
              const active = periodTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setPeriodTab(tab.id)}
                  style={{
                    padding: '5px 12px',
                    borderRadius: '6px',
                    border: active ? '1px solid var(--border-main)' : '1px solid transparent',
                    backgroundColor: active ? 'var(--bg-panel)' : 'transparent',
                    color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                    fontSize: '12px',
                    fontWeight: 500,
                    cursor: 'pointer',
                  }}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        </div>

        {loadingReport ? (
          <div style={{ padding: '32px', textAlign: 'center', fontSize: '13px', color: 'var(--text-muted)' }}>
            Calculating weighted SLA/SLI metrics…
          </div>
        ) : activeRows.length === 0 ? (
          <div style={{ padding: '32px', textAlign: 'center', fontSize: '13px', color: 'var(--text-muted)', backgroundColor: 'var(--bg-input)', borderRadius: '8px', border: '1px dashed var(--border-main)' }}>
            No monitoring data found for this scope and start date.
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px', textAlign: 'left' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid var(--border-main)', color: 'var(--text-muted)' }}>
                  <th style={{ padding: '8px 10px', fontWeight: 500 }}>Period</th>
                  <th style={{ padding: '8px 10px', fontWeight: 500 }}>Range</th>
                  <th style={{ padding: '8px 10px', fontWeight: 500 }}>Checks</th>
                  <th style={{ padding: '8px 10px', fontWeight: 500 }}>Availability</th>
                  <th style={{ padding: '8px 10px', fontWeight: 500 }}>SLA</th>
                  <th style={{ padding: '8px 10px', fontWeight: 500 }}>SLI</th>
                  <th style={{ padding: '8px 10px', fontWeight: 500 }}>Downtime</th>
                  <th style={{ padding: '8px 10px', fontWeight: 500 }}>SLA budget left</th>
                </tr>
              </thead>
              <tbody>
                {activeRows.map(row => (
                  <tr key={row.key} style={{ borderBottom: '1px solid var(--border-main)' }}>
                    <td style={{ padding: '10px', fontWeight: 500, color: 'var(--text-primary)' }}>{row.label}</td>
                    <td className="tabular-nums" style={{ padding: '10px', color: 'var(--text-muted)', fontFamily: 'var(--font-mono)', whiteSpace: 'nowrap' }}>
                      {row.startDate} → {row.endDate}
                    </td>
                    <td className="tabular-nums" style={{ padding: '10px', color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)' }}>
                      {row.upChecks}/{row.totalChecks}
                    </td>
                    <td className="tabular-nums" style={{ padding: '10px', fontFamily: 'var(--font-mono)', fontWeight: 500 }}>
                      {row.availabilityPercent !== null ? `${row.availabilityPercent.toFixed(2)}%` : '—'}
                    </td>
                    <td style={{ padding: '10px' }}>
                      {row.slaMet === null ? (
                        <span className="badge badge-method">—</span>
                      ) : row.slaMet ? (
                        <span className="badge badge-2xx">Met</span>
                      ) : (
                        <span className="badge badge-5xx">Breached</span>
                      )}
                    </td>
                    <td style={{ padding: '10px' }}>
                      {row.sliMet === null ? (
                        <span className="badge badge-method">—</span>
                      ) : row.sliMet ? (
                        <span className="badge badge-2xx">Met</span>
                      ) : (
                        <span className="badge badge-5xx">Breached</span>
                      )}
                    </td>
                    <td className="tabular-nums" style={{ padding: '10px', fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)' }}>
                      {formatDuration(row.downtimeSec)}
                    </td>
                    <td className="tabular-nums" style={{ padding: '10px', fontFamily: 'var(--font-mono)' }}>
                      <span style={{ color: budgetColor(row.slaBudget.status), fontWeight: 500 }}>
                        {row.slaBudget.remainingBudgetPercent.toFixed(1)}%
                      </span>
                      <span style={{ color: 'var(--text-muted)', marginLeft: '6px' }}>
                        ({formatDuration(row.slaBudget.remainingBudgetSec)} / {formatDuration(row.slaBudget.allowedDownSec)})
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
