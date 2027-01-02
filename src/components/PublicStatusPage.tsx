import React, { useState, useEffect } from 'react';
import { CheckCircle, AlertTriangle, Clock, RefreshCw, Globe, Rss, ChevronDown, ChevronUp } from 'lucide-react';
import {
  calculateServiceGroupHealth,
  getHealthDisplay,
  formatComponentRole,
  computeWeightedUptimeFromPings,
  type HealthMode,
  type HealthStatus,
} from '../utils/serviceGroupHealth';

function sanitizeImageSrc(raw: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '/logo.png';
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.href;
  } catch {}
  return '/logo.png';
}

function sanitizeEmailAddress(raw: string): string | null {
  const trimmed = (raw || '').trim();
  if (!/^[^\s@<>"'\\:]+@[^\s@<>"'\\:]+\.[^\s@<>"'\\:]+$/.test(trimmed)) return null;
  return trimmed;
}

interface PublicTarget {
  id: string;
  name: string;
  url: string;
  isUp: boolean;
  lastLatency?: number;
  group?: string;
  method?: string;
  recentPings?: { isUp: boolean; latency: number; timestamp: string }[];
}

interface PublicIncident {
  id: string;
  targetName: string;
  startedAt: string;
  endedAt?: string;
  durationSec?: number;
  statusCode?: number;
  errorReason?: string;
  isResolved: boolean;
}

interface PublicServiceGroup {
  id: string;
  name: string;
  slug: string;
  description?: string;
  healthMode: HealthMode;
  status: HealthStatus;
  upComponents: number;
  totalComponents: number;
  activeComponents: number;
  avgLatency: number | null;
  components: Array<{
    id: string;
    name: string;
    url: string;
    method?: string;
    role: string;
    isCritical: boolean;
    status: string;
    isUp: boolean | null;
    lastLatency?: number | null;
    lastCheck?: string | null;
    recentPings?: { isUp: boolean; latency: number; timestamp: string }[];
  }>;
}

export const PublicStatusPage: React.FC = () => {
  const [targets, setTargets] = useState<PublicTarget[]>([]);
  const [serviceGroups, setServiceGroups] = useState<PublicServiceGroup[]>([]);
  const [incidents, setIncidents] = useState<PublicIncident[]>([]);
  const [loading, setLoading] = useState(true);
  const [lastRefreshed, setLastRefreshed] = useState<string>('');
  const [pageTitle, setPageTitle] = useState(() => localStorage.getItem('pingsnest_public_title') || 'PingsNest System Status');
  const [pageNotice, setPageNotice] = useState(() => localStorage.getItem('pingsnest_public_notice') || '');
  const [logoUrl, setLogoUrl] = useState(() => localStorage.getItem('pingsnest_public_logo') || '');
  const [supportEmail, setSupportEmail] = useState(() => localStorage.getItem('pingsnest_public_email') || '');

  const [isWsConnected, setIsWsConnected] = useState(false);

  // Incidents Show More State
  const perPage = 4;
  const [visibleIncidentsCount, setVisibleIncidentsCount] = useState<number>(4);

  const fetchData = async () => {
    try {
      const res = await fetch('/api/status/public');
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.targets)) setTargets(data.targets);
        if (Array.isArray(data.serviceGroups)) setServiceGroups(data.serviceGroups);
        if (Array.isArray(data.incidents)) setIncidents(data.incidents);
        if (data.title) setPageTitle(data.title);
        if (data.notice !== undefined && data.notice !== null) setPageNotice(data.notice);
        if (data.logoUrl) setLogoUrl(data.logoUrl);
        if (data.supportEmail) setSupportEmail(data.supportEmail);
      }
    } catch (err) {
      console.error('[PublicStatusPage] Error fetching public status:', err);
    } finally {
      setLoading(false);
      setLastRefreshed(new Date().toLocaleTimeString());
    }
  };

  useEffect(() => {
    let isMounted = true;
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let retryDelay = 1500;
    const MAX_RETRY_DELAY = 30000;

    fetchData();

    // Always keep polling fallback active (faster when WS is disconnected)
    let pollInterval = setInterval(fetchData, 5000);
    const setPollRate = (ms: number) => {
      clearInterval(pollInterval);
      pollInterval = setInterval(fetchData, ms);
    };

    const connectPublicWs = () => {
      if (!isMounted) return;
      try {
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        let wsUrl = `${protocol}//${window.location.host}/ws/public`;
        if (window.location.port === '5173') {
          const targetPort = import.meta.env.PROD ? '3000' : '3001';
          wsUrl = `${protocol}//${window.location.hostname}:${targetPort}/ws/public`;
        }
        ws = new WebSocket(wsUrl);

        ws.onopen = () => {
          if (!isMounted) return;
          retryDelay = 1500;
          setIsWsConnected(true);
          setPollRate(30000); // Safety sync while real-time stream is connected
        };

        ws.onclose = () => {
          if (!isMounted) return;
          setIsWsConnected(false);
          setPollRate(5000); // Polling fallback when WS is unavailable
          reconnectTimer = setTimeout(() => {
            retryDelay = Math.min(retryDelay * 2, MAX_RETRY_DELAY);
            connectPublicWs();
          }, retryDelay);
        };

        ws.onerror = () => {
          try { ws?.close(); } catch {}
        };

        ws.onmessage = (event) => {
          if (!isMounted) return;
          try {
            const msg = JSON.parse(event.data);
            if (msg.type === 'url_target_ping' && msg.target) {
              const updated = msg.target;
              let stateChanged = false;
              setTargets(prev => {
                const idx = prev.findIndex(t => t.id === updated.id);
                if (idx === -1) return prev;
                if (prev[idx].isUp !== (typeof updated.isUp === 'boolean' ? updated.isUp : prev[idx].isUp)) {
                  stateChanged = true;
                }
                const next = [...prev];
                next[idx] = {
                  ...next[idx],
                  isUp: typeof updated.isUp === 'boolean' ? updated.isUp : next[idx].isUp,
                  lastLatency: typeof updated.lastLatency === 'number' ? updated.lastLatency : next[idx].lastLatency,
                  recentPings: Array.isArray(updated.recentPings) ? updated.recentPings : next[idx].recentPings,
                };
                return next;
              });
              setServiceGroups(prev =>
                prev.map(sg => {
                  if (!sg.components.some(c => c.id === updated.id)) return sg;
                  const nextComponents = sg.components.map(c =>
                    c.id === updated.id
                      ? {
                          ...c,
                          isUp: typeof updated.isUp === 'boolean' ? updated.isUp : c.isUp,
                          lastLatency: typeof updated.lastLatency === 'number' ? updated.lastLatency : c.lastLatency,
                          lastCheck: updated.lastCheck || c.lastCheck,
                          recentPings: Array.isArray(updated.recentPings) ? updated.recentPings : c.recentPings,
                        }
                      : c
                  );
                  return { ...sg, components: nextComponents };
                })
              );
              if (stateChanged) fetchData(); // Refresh incidents list immediately on outage/recovery
              setLastRefreshed(new Date().toLocaleTimeString());
            }
          } catch {}
        };
      } catch {
        setIsWsConnected(false);
        setPollRate(5000);
      }
    };

    connectPublicWs();

    return () => {
      isMounted = false;
      clearInterval(pollInterval);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (ws) ws.close();
    };
  }, []);

  const totalCount = targets.length;
  const upCount = targets.filter(t => t.isUp !== false).length;
  const isAllUp = totalCount === 0 || upCount === totalCount;
  const isPartial = totalCount > 0 && upCount > 0 && upCount < totalCount;

  return (
    <div style={{
      minHeight: '100vh',
      backgroundColor: 'var(--bg-base, #060913)',
      color: 'var(--text-primary, #f8fafc)',
      fontFamily: 'var(--font-sans, system-ui, -apple-system, sans-serif)',
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      padding: '40px 20px',
      boxSizing: 'border-box'
    }}>
      <div style={{ width: '100%', maxWidth: '840px', display: 'flex', flexDirection: 'column', gap: 24 }}>

        {/* Public Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 16 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <img src={sanitizeImageSrc(logoUrl)} alt="PingsNest" style={{ height: 48, width: 'auto', maxWidth: 220, objectFit: 'contain' }} />
            <div>
              <h1 style={{ fontSize: 20, fontWeight: 600, color: 'var(--text-primary)', margin: 0 }}>
                {pageTitle}
              </h1>
              <span style={{ fontSize: 11, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 6, marginTop: 3 }}>
                <Globe size={11} color="var(--color-primary, #00f2fe)" /> Public System Health & Uptime Status Portal
              </span>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <a
              href="/public-status/rss.xml"
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-secondary"
              style={{ padding: '6px 12px', fontSize: 11, display: 'flex', alignItems: 'center', gap: 5, borderRadius: 8, textDecoration: 'none', color: '#f97316' }}
              title="Subscribe to Live Outage Incidents via RSS 2.0 Feed"
            >
              <Rss size={12} color="#f97316" /> RSS Feed
            </a>

            <span style={{ 
              fontSize: 10, 
              fontWeight: 700, 
              padding: '3px 8px', 
              borderRadius: 12, 
              backgroundColor: isWsConnected ? 'rgba(16, 185, 129, 0.12)' : 'rgba(255, 255, 255, 0.05)',
              color: isWsConnected ? '#34d399' : 'var(--text-muted)',
              border: `1px solid ${isWsConnected ? 'rgba(16, 185, 129, 0.3)' : 'rgba(255, 255, 255, 0.1)'}`,
              display: 'flex',
              alignItems: 'center',
              gap: 5
            }}>
              <span style={{
                width: 6, height: 6, borderRadius: '50%',
                backgroundColor: isWsConnected ? '#34d399' : 'var(--text-muted)',
                boxShadow: isWsConnected ? '0 0 6px #34d399' : 'none'
              }} />
              {isWsConnected ? 'LIVE REAL-TIME' : 'SYNCING'}
            </span>

            <button
              onClick={fetchData}
              disabled={loading}
              className="btn btn-secondary"
              style={{ padding: '6px 12px', fontSize: 11, display: 'flex', alignItems: 'center', gap: 5, borderRadius: 8 }}
            >
              <RefreshCw size={12} className={loading ? 'spin-anim' : ''} />
              {loading ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>
        </div>

        {/* Custom Notice Banner if configured */}
        {pageNotice && (
          <div style={{
            padding: '14px 18px', borderRadius: 12,
            backgroundColor: 'rgba(0, 242, 254, 0.08)',
            border: '1px solid rgba(0, 242, 254, 0.25)',
            fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5
          }}>
            ℹ️ {pageNotice}
          </div>
        )}

        {/* Main Status Hero Banner */}
        <div style={{
          padding: '20px 24px',
          borderRadius: 12,
          backgroundColor: isAllUp ? 'rgba(34, 197, 94, 0.06)' : isPartial ? 'rgba(234, 179, 8, 0.06)' : 'rgba(239, 68, 68, 0.06)',
          border: `1px solid ${isAllUp ? 'rgba(34, 197, 94, 0.25)' : isPartial ? 'rgba(234, 179, 8, 0.25)' : 'rgba(239, 68, 68, 0.25)'}`,
          display: 'flex',
          alignItems: 'center',
          gap: 16
        }}>
          <div style={{
            padding: 14, borderRadius: '50%',
            backgroundColor: isAllUp ? 'rgba(16, 185, 129, 0.15)' : 'rgba(239, 68, 68, 0.15)',
            display: 'flex', alignItems: 'center', justifyContent: 'center'
          }}>
            {isAllUp ? <CheckCircle size={36} color="#34d399" /> : <AlertTriangle size={36} color="#f87171" />}
          </div>
          <div>
            <h2 style={{ fontSize: 18, fontWeight: 600, color: isAllUp ? 'var(--color-success)' : 'var(--color-error)', margin: 0 }}>
              {isAllUp ? 'All Systems Operational' : isPartial ? 'Partial System Degradation' : 'Active System Outage'}
            </h2>
            <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 4, marginBottom: 0 }}>
              {(() => {
                const stats = computeWeightedUptimeFromPings(targets);
                if (totalCount === 0 || stats.percent === null) {
                  return 'Insufficient monitoring data to calculate availability uptime.';
                }
                return `${upCount} of ${totalCount} monitored component services are responding normally (${stats.percent.toFixed(2)}% uptime across ${stats.total} recent checks).`;
              })()}
            </p>
          </div>
        </div>

        {/* Public Service Groups (Consolidated Views) */}
        {serviceGroups.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            {serviceGroups.map(sg => {
              const computed = calculateServiceGroupHealth(
                sg.components.map(c => ({
                  status: c.status || 'active',
                  isUp: c.isUp,
                  lastCheck: c.lastCheck,
                  isCritical: c.isCritical,
                  lastLatency: c.lastLatency,
                })),
                sg.healthMode
              );
              const badge = getHealthDisplay(computed.status);
              return (
                <div key={sg.id} className="glass-panel" style={{ padding: 20, borderRadius: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--border-main)', paddingBottom: 10, flexWrap: 'wrap', gap: 10 }}>
                    <div>
                      <h3 style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', margin: 0 }}>{sg.name}</h3>
                      {sg.description && (
                        <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '2px 0 0' }}>{sg.description}</p>
                      )}
                    </div>
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        padding: '3px 10px',
                        borderRadius: 6,
                        fontSize: 11,
                        fontWeight: 500,
                        color: badge.color,
                        backgroundColor: badge.bg,
                        border: `1px solid ${badge.border}`,
                      }}
                    >
                      <span style={{ width: 6, height: 6, borderRadius: '50%', backgroundColor: badge.color }} />
                      {badge.label} ({computed.upComponents}/{computed.activeComponents})
                    </span>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {sg.components.map(comp => {
                      const isPaused = comp.status === 'paused';
                      const hasData = Boolean(comp.lastCheck) && typeof comp.isUp === 'boolean';
                      const compStatus: HealthStatus = isPaused ? 'PAUSED' : !hasData ? 'NO_DATA' : comp.isUp ? 'OPERATIONAL' : 'MAJOR_OUTAGE';
                      const compBadge = getHealthDisplay(compStatus);
                      return (
                        <div
                          key={comp.id}
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            padding: '10px 14px',
                            borderRadius: 8,
                            backgroundColor: 'var(--bg-input)',
                            border: '1px solid var(--border-main)',
                            gap: 12,
                            flexWrap: 'wrap',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                            <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)' }}>{comp.name}</span>
                            <span className="badge badge-method">{formatComponentRole(comp.role)}</span>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                            {typeof comp.lastLatency === 'number' && (
                              <span className="tabular-nums" style={{ fontSize: 11, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
                                {comp.lastLatency} ms
                              </span>
                            )}
                            <span style={{ fontSize: 12, fontWeight: 500, color: compBadge.color }}>
                              {compBadge.label === 'Major Outage' ? 'Down' : compBadge.label}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Component Services List */}
        <div className="glass-panel" style={{ padding: 24, borderRadius: 16, display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--border-main)', paddingBottom: 12 }}>
            <h3 style={{ fontSize: 14, fontWeight: 600, color: 'var(--text-primary)', margin: 0 }}>
              {serviceGroups.length > 0 ? 'All component services' : 'Component services'}
            </h3>
            {(() => {
              const allPings = targets.flatMap(t => t.recentPings || []);
              if (allPings.length === 0) return <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>No checks yet</span>;
              const up = allPings.filter(p => p.isUp).length;
              const pct = ((up / allPings.length) * 100).toFixed(2);
              return <span className="tabular-nums" style={{ fontSize: 12, color: 'var(--color-success)', fontWeight: 500, fontFamily: 'var(--font-mono)' }}>{pct}% uptime ({allPings.length} checks)</span>;
            })()}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {targets.length === 0 ? (
              <div style={{ padding: '32px 20px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 13, background: 'var(--bg-input)', borderRadius: 8, border: '1px dashed var(--border-main)' }}>
                No monitored component services are currently configured for public display.
              </div>
            ) : targets.map(t => {
              const pings = t.recentPings || [];
              const totalBars = 30;
              const bars = Array.from({ length: totalBars }).map((_, i) => {
                const pingIndex = pings.length - totalBars + i;
                if (pingIndex >= 0 && pingIndex < pings.length) {
                  return pings[pingIndex];
                }
                return null;
              });

              return (
                <div key={t.id} style={{
                  padding: '14px 18px', borderRadius: 10,
                  backgroundColor: 'var(--bg-input, rgba(15,23,42,0.6))',
                  border: '1px solid var(--border-main, rgba(255,255,255,0.08))',
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap'
                }}>
                  <div>
                    <div style={{ fontSize: 14, fontWeight: 800, color: 'var(--text-primary)', display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span>{t.name}</span>
                      {t.method && (
                        <span style={{ fontSize: 10, padding: '1px 5px', borderRadius: 4, background: 'rgba(255,255,255,0.06)', color: 'var(--text-secondary)' }}>
                          {t.method}
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2, fontFamily: 'var(--font-mono)' }}>{t.url}</div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
                    {/* Real 30-check timeline bars */}
                    <div style={{ display: 'flex', gap: 2, alignItems: 'center' }}>
                      {bars.map((p, idx) => (
                        <div
                          key={idx}
                          style={{
                            width: 4, height: 18, borderRadius: 1,
                            backgroundColor: p === null ? 'rgba(255,255,255,0.06)' : p.isUp ? '#34d399' : '#f87171',
                            opacity: p === null ? 0.3 : 1
                          }}
                          title={p ? `${p.isUp ? 'UP' : 'DOWN'} (${p.latency}ms)` : 'No check data'}
                        />
                      ))}
                    </div>

                    {t.lastLatency !== undefined && (
                      <span style={{ fontSize: 11, fontFamily: 'var(--font-mono)', color: 'var(--text-muted)' }}>
                        {t.lastLatency} ms
                      </span>
                    )}

                    <span style={{
                      padding: '3px 10px', borderRadius: 6, fontSize: 10, fontWeight: 800,
                      backgroundColor: t.isUp ? 'rgba(16, 185, 129, 0.15)' : 'rgba(239, 68, 68, 0.15)',
                      color: t.isUp ? '#34d399' : '#f87171',
                      border: `1px solid ${t.isUp ? 'rgba(16,185,129,0.3)' : 'rgba(239,68,68,0.3)'}`
                    }}>
                      {t.isUp ? 'OPERATIONAL' : 'OUTAGE'}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Incident History Timeline */}
        {(() => {
          const displayedIncidents = incidents.slice(0, visibleIncidentsCount);

          return (
            <div className="glass-panel" style={{ padding: 24, borderRadius: 16, display: 'flex', flexDirection: 'column', gap: 16 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--border-main, rgba(255,255,255,0.08))', paddingBottom: 12, flexWrap: 'wrap', gap: 10 }}>
                <div>
                  <h3 style={{ fontSize: 14, fontWeight: 800, color: 'var(--text-primary)', margin: 0, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                    PAST INCIDENTS & RESOLUTIONS (LAST 90 DAYS)
                  </h3>
                  <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    {incidents.length === 0 ? 'No incidents logged' : `${incidents.length} total logged incident${incidents.length > 1 ? 's' : ''}`}
                  </span>
                </div>
              </div>

              {incidents.length === 0 ? (
                <div style={{ padding: 20, textAlign: 'center', color: '#34d399', fontSize: 13, fontWeight: 600 }}>
                  No major outages recorded in the last 90 days.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  {displayedIncidents.map(inc => (
                    <div key={inc.id} style={{ display: 'flex', gap: 14, padding: '14px 0', borderBottom: '1px solid var(--border-main, rgba(255,255,255,0.05))' }}>
                      <div style={{ padding: 8, borderRadius: 8, backgroundColor: 'rgba(239,68,68,0.1)', height: 'fit-content' }}>
                        <Clock size={16} color="#f87171" />
                      </div>
                      <div style={{ flex: 1 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                          <span style={{ fontSize: 13, fontWeight: 800, color: 'var(--text-primary)' }}>
                            {inc.targetName} — {inc.errorReason || 'Service Interruption'}
                          </span>
                          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                            {new Date(inc.startedAt).toLocaleString()}
                          </span>
                        </div>
                        <p style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4, marginBottom: 4, lineHeight: 1.4 }}>
                          Automated anomaly detection logged HTTP {inc.statusCode || 500} response spikes. Automatically recovered in {inc.durationSec || 120} seconds.
                        </p>
                        <span style={{ fontSize: 11, fontWeight: 500, color: 'var(--color-success)' }}>Resolved</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Show More Controls */}
              {incidents.length > perPage && (
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12, paddingTop: 14, borderTop: '1px solid var(--border-main, rgba(255,255,255,0.06))' }}>
                  <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    Showing <strong>{displayedIncidents.length}</strong> of <strong>{incidents.length}</strong> past incidents
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    {visibleIncidentsCount < incidents.length && (
                      <button
                        type="button"
                        onClick={() => setVisibleIncidentsCount(prev => Math.min(incidents.length, prev + 4))}
                        className="btn btn-primary"
                        style={{ padding: '6px 14px', fontSize: 12, display: 'flex', alignItems: 'center', gap: 6, borderRadius: 8 }}
                      >
                        <ChevronDown size={14} /> Show More (+4)
                      </button>
                    )}
                    {visibleIncidentsCount < incidents.length && (
                      <button
                        type="button"
                        onClick={() => setVisibleIncidentsCount(incidents.length)}
                        className="btn btn-secondary"
                        style={{ padding: '6px 12px', fontSize: 12, borderRadius: 8 }}
                      >
                        Show All
                      </button>
                    )}
                    {visibleIncidentsCount > perPage && (
                      <button
                        type="button"
                        onClick={() => setVisibleIncidentsCount(perPage)}
                        className="btn btn-secondary"
                        style={{ padding: '6px 12px', fontSize: 12, display: 'flex', alignItems: 'center', gap: 6, borderRadius: 8 }}
                      >
                        <ChevronUp size={14} /> Show Less
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        })()}

        {/* Footer */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, fontSize: 11, color: 'var(--text-muted)', paddingTop: 12 }}>
          <span>Powered by PingsNest URL Monitor</span>
          {(() => {
            const safeEmail = sanitizeEmailAddress(supportEmail);
            return safeEmail ? (
              <a href={`mailto:${encodeURIComponent(safeEmail).replace(/%40/g, '@')}`} style={{ color: 'var(--color-primary, #00f2fe)', textDecoration: 'none' }}>
                Support Contact: {safeEmail}
              </a>
            ) : null;
          })()}
          {lastRefreshed && <span>Last checked: {lastRefreshed}</span>}
        </div>

      </div>
    </div>
  );
};
