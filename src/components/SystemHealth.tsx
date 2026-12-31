import React, { useState, useEffect } from 'react';
import { Cpu, Database, Zap, Activity, RefreshCw, Server, CheckCircle2, AlertCircle } from 'lucide-react';

interface SystemHealthData {
  db: { connected: boolean; poolTotal: number; poolIdle: number };
  redis: { connected: boolean; memUsed: string };
  websocket: { clients: number };
  uptime: number;
  memoryMB: number;
  version: string;
  latencyMs: number;
}

export const SystemHealth: React.FC = () => {
  const [health, setHealth] = useState<SystemHealthData | null>(null);
  const [loading, setLoading] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);

  const fetchHealth = async () => {
    setLoading(true);
    try {
      const token = localStorage.getItem('nova_auth_token');
      const res = await fetch('/api/system/health', {
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      });
      const data = await res.json();
      setHealth(data);
    } catch (err) {
      console.error('[SystemHealth] Fetch error:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchHealth();
    let timer: ReturnType<typeof setInterval> | null = null;
    if (autoRefresh) {
      timer = setInterval(fetchHealth, 5000);
    }
    return () => {
      if (timer) clearInterval(timer);
    };
  }, [autoRefresh]);

  const formatUptime = (seconds: number) => {
    const hrs = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = seconds % 60;
    return `${hrs}h ${mins}m ${secs}s`;
  };

  return (
    <div className="animate-fade-in" style={{ display: 'flex', flexDirection: 'column', gap: '24px' }}>
      <div
        className="glass-panel"
        style={{
          padding: '16px 24px',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '12px'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <div style={{ padding: '10px', borderRadius: '8px', backgroundColor: 'var(--bg-panel)', border: '1px solid var(--border-main)' }}>
            <Activity size={18} strokeWidth={1.5} color="var(--text-secondary)" />
          </div>
          <div>
            <h3 style={{ fontSize: '16px', fontWeight: 600, color: 'var(--text-primary)', margin: 0 }}>Infrastructure health</h3>
            <p style={{ fontSize: '13px', color: 'var(--text-muted)', margin: 0 }}>
              Live runtime status for PostgreSQL, Redis, WebSocket push, and the Node.js server.
            </p>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', color: 'var(--text-secondary)', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={e => setAutoRefresh(e.target.checked)}
              style={{ accentColor: 'var(--color-primary)', cursor: 'pointer' }}
            />
            Auto-refresh (5s)
          </label>
          <button
            onClick={fetchHealth}
            disabled={loading}
            className="btn btn-secondary"
            style={{ padding: '8px 14px', fontSize: '12px', gap: '6px' }}
          >
            <RefreshCw size={14} strokeWidth={1.5} className={loading ? 'spin-anim' : ''} />
            Refresh
          </button>
        </div>
      </div>

      <div className="dashboard-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))' }}>
        {/* PostgreSQL Card */}
        <div className="glass-panel" style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Database size={16} strokeWidth={1.5} /> PostgreSQL
            </span>
            {health?.db.connected ? (
              <span className="badge badge-2xx"><CheckCircle2 size={11} strokeWidth={1.5} /> Healthy</span>
            ) : (
              <span className="badge badge-5xx"><AlertCircle size={11} strokeWidth={1.5} /> Offline</span>
            )}
          </div>
          <div style={{ fontSize: '20px', fontWeight: 600, color: 'var(--text-primary)' }}>
            {health?.db.connected ? 'Connected' : 'Disconnected'}
          </div>
          <div className="tabular-nums" style={{ fontSize: '12px', color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
            Pool total: {health?.db.poolTotal ?? 0} · Idle: {health?.db.poolIdle ?? 0}
          </div>
        </div>

        {/* Redis Cache Card */}
        <div className="glass-panel" style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Zap size={16} strokeWidth={1.5} /> Redis cache
            </span>
            {health?.redis.connected ? (
              <span className="badge badge-2xx"><CheckCircle2 size={11} strokeWidth={1.5} /> Active</span>
            ) : (
              <span className="badge badge-4xx"><AlertCircle size={11} strokeWidth={1.5} /> Offline</span>
            )}
          </div>
          <div className="tabular-nums" style={{ fontSize: '20px', fontWeight: 600, color: 'var(--text-primary)' }}>
            {health?.redis.memUsed ?? 'N/A'}
          </div>
          <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
            Memory used (LRU eviction)
          </div>
        </div>

        {/* WebSockets Card */}
        <div className="glass-panel" style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Server size={16} strokeWidth={1.5} /> WebSocket push
            </span>
            <span className="badge badge-2xx"><CheckCircle2 size={11} strokeWidth={1.5} /> Live</span>
          </div>
          <div className="tabular-nums" style={{ fontSize: '20px', fontWeight: 600, color: 'var(--text-primary)' }}>
            {health?.websocket.clients ?? 0} clients
          </div>
          <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
            Authenticated connections
          </div>
        </div>

        {/* Server Memory & Uptime Card */}
        <div className="glass-panel" style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Cpu size={16} strokeWidth={1.5} /> Node process
            </span>
            <span className="badge badge-method">{health?.version ?? '0.1.0'}</span>
          </div>
          <div className="tabular-nums" style={{ fontSize: '20px', fontWeight: 600, color: 'var(--text-primary)' }}>
            {health?.memoryMB ?? 0} MB RSS
          </div>
          <div className="tabular-nums" style={{ fontSize: '12px', color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
            Uptime: {formatUptime(health?.uptime ?? 0)}
          </div>
        </div>
      </div>
    </div>
  );
};
