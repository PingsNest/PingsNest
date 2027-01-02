import React, { useState, useEffect, useCallback } from 'react';
import {
  Bell,
  Mail,
  Palette,
  Users,
  Server,
  Save,
  RefreshCw,
  CheckCircle2,
  AlertCircle,
  Send,
  Target,
} from 'lucide-react';
import { UserManagement } from './UserManagement';
import { SystemHealth } from './SystemHealth';
import { SlaSettings } from './SlaSettings';

interface SettingsProps {
  initialSubTab?: 'themes' | 'users' | 'alerts' | 'system' | 'sla';
  userRole?: string;
}

interface DispatchRow {
  id: string;
  module: string;
  severity: string;
  destination: string;
  title: string;
  message: string;
  status: string;
  httpStatus?: number | null;
  dispatchedAt: string;
}

const THEMES = [
  { id: 'cyberpunk', name: 'Graphite Dark', desc: 'Neutral matte graphite', bg: '#111214', panel: '#181a1f', accent: '#38bdf8' },
  { id: 'light', name: 'Nordic Light', desc: 'Clean daylight workspace', bg: '#f4f5f7', panel: '#ffffff', accent: '#2563eb' },
  { id: 'tokyo-night', name: 'Tokyo Night', desc: 'Cool muted indigo slate', bg: '#161822', panel: '#1d202d', accent: '#7aa2f7' },
  { id: 'sapphire', name: 'Midnight Sapphire', desc: 'Deep slate blue', bg: '#0f141f', panel: '#161d2c', accent: '#60a5fa' },
  { id: 'emerald', name: 'Emerald Slate', desc: 'Subdued dark green tint', bg: '#0e1412', panel: '#141d1a', accent: '#22c55e' },
  { id: 'amber', name: 'Amber Slate', desc: 'Warm dark graphite', bg: '#15120f', panel: '#1d1915', accent: '#f59e0b' },
  { id: 'dracula', name: 'Dracula Slate', desc: 'Muted violet dark', bg: '#13111c', panel: '#1b1826', accent: '#a78bfa' },
  { id: 'synthwave', name: 'Synthwave Rose', desc: 'Muted rose dark', bg: '#161117', panel: '#1e1720', accent: '#fb7185' },
  { id: 'solarized', name: 'Solarized Dark', desc: 'Classic teal slate', bg: '#072026', panel: '#0c2b33', accent: '#2aa198' },
  { id: 'monokai', name: 'Monokai Graphite', desc: 'Warm olive charcoal', bg: '#1a1b18', panel: '#22231f', accent: '#e6db74' },
];

export const Settings: React.FC<SettingsProps> = ({ initialSubTab = 'themes', userRole }) => {
  const [currentSubTab, setCurrentSubTab] = useState<'themes' | 'users' | 'alerts' | 'system' | 'sla'>(initialSubTab);
  const [alertTab, setAlertTab] = useState<'channels' | 'history'>('channels');
  const [currentTheme, setCurrentTheme] = useState<string>(() => localStorage.getItem('nova_app_theme') || 'cyberpunk');

  // SMTP State
  const [smtpEnabled, setSmtpEnabled] = useState(false);
  const [smtpHost, setSmtpHost] = useState('');
  const [smtpPort, setSmtpPort] = useState(587);
  const [smtpSecurity, setSmtpSecurity] = useState<'none' | 'tls' | 'ssl'>('tls');
  const [smtpUser, setSmtpUser] = useState('');
  const [smtpPass, setSmtpPass] = useState('');
  const [smtpHasPass, setSmtpHasPass] = useState(false);
  const [smtpFrom, setSmtpFrom] = useState('');
  const [smtpRecipients, setSmtpRecipients] = useState('');
  const [smtpSaving, setSmtpSaving] = useState(false);
  const [smtpTesting, setSmtpTesting] = useState(false);
  const [smtpMsg, setSmtpMsg] = useState<{ text: string; ok: boolean } | null>(null);

  // Webhooks State (Slack, Microsoft Teams, PagerDuty, Custom)
  const [slackUrl, setSlackUrl] = useState('');
  const [teamsUrl, setTeamsUrl] = useState('');
  const [pagerdutyUrl, setPagerdutyUrl] = useState('');
  const [customUrl, setCustomUrl] = useState('');
  const [whSaving, setWhSaving] = useState(false);
  const [whTesting, setWhTesting] = useState<string | null>(null);
  const [whMsg, setWhMsg] = useState<{ text: string; ok: boolean } | null>(null);

  // Dispatch History State
  const [history, setHistory] = useState<DispatchRow[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  const authFetch: typeof fetch = useCallback((input, init = {}) => {
    const token = localStorage.getItem('nova_auth_token');
    const headers = new Headers(init.headers || {});
    if (token && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${token}`);
    }
    return fetch(input, { ...init, headers });
  }, []);

  useEffect(() => {
    if (initialSubTab) setCurrentSubTab(initialSubTab);
  }, [initialSubTab]);

  const fetchDispatchHistory = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const res = await authFetch('/api/alerts/dispatch-history?limit=100');
      if (res.ok) {
        const data = await res.json();
        setHistory(Array.isArray(data.history) ? data.history : []);
      }
    } catch {} finally {
      setHistoryLoading(false);
    }
  }, [authFetch]);

  useEffect(() => {
    if (currentSubTab !== 'alerts') return;
    authFetch('/api/smtp/config')
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        if (!data) return;
        setSmtpEnabled(!!data.isEnabled);
        setSmtpHost(data.host || '');
        setSmtpPort(Number(data.port) || 587);
        setSmtpSecurity(data.security || 'tls');
        setSmtpUser(data.username || '');
        setSmtpPass(data.password || '');
        setSmtpHasPass(!!data.hasPassword);
        setSmtpFrom(data.fromEmail || '');
        setSmtpRecipients(data.recipientEmails || '');
      })
      .catch(() => {});

    authFetch('/api/webhooks/config')
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        if (!data) return;
        setSlackUrl(data.slackUrl || '');
        setTeamsUrl(data.teamsUrl || '');
        setPagerdutyUrl(data.pagerdutyUrl || '');
        setCustomUrl(data.customUrl || '');
      })
      .catch(() => {});

    fetchDispatchHistory();
  }, [currentSubTab, authFetch, fetchDispatchHistory]);

  const handleSelectTheme = (themeId: string) => {
    setCurrentTheme(themeId);
    document.documentElement.setAttribute('data-theme', themeId);
    localStorage.setItem('nova_app_theme', themeId);
  };

  const handleSaveSMTP = async (e: React.FormEvent) => {
    e.preventDefault();
    setSmtpSaving(true);
    setSmtpMsg(null);
    try {
      const res = await authFetch('/api/smtp/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          isEnabled: smtpEnabled,
          host: smtpHost.trim(),
          port: smtpPort,
          security: smtpSecurity,
          username: smtpUser.trim(),
          password: smtpPass,
          fromEmail: smtpFrom.trim(),
          recipientEmails: smtpRecipients.trim(),
        }),
      });
      const data = await res.json();
      if (res.ok) {
        setSmtpMsg({ text: 'SMTP configuration saved', ok: true });
        if (smtpPass.trim()) setSmtpHasPass(true);
      } else {
        setSmtpMsg({ text: data.error || 'Failed to save SMTP configuration', ok: false });
      }
    } catch (err: any) {
      setSmtpMsg({ text: err.message || 'Network error saving SMTP configuration', ok: false });
    } finally {
      setSmtpSaving(false);
    }
  };

  const handleTestSMTP = async () => {
    if (!smtpHost.trim() || !smtpFrom.trim() || !smtpRecipients.trim()) {
      setSmtpMsg({ text: 'Enter SMTP host, sender, and recipient email first', ok: false });
      return;
    }
    setSmtpTesting(true);
    setSmtpMsg(null);
    try {
      const res = await authFetch('/api/smtp/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          isEnabled: true,
          host: smtpHost.trim(),
          port: smtpPort,
          security: smtpSecurity,
          username: smtpUser.trim(),
          password: smtpPass,
          fromEmail: smtpFrom.trim(),
          recipientEmails: smtpRecipients.trim(),
        }),
      });
      const data = await res.json();
      setSmtpMsg({
        text: res.ok ? 'Test email sent' : data.error || 'Failed to send test email',
        ok: res.ok,
      });
      fetchDispatchHistory();
    } catch (err: any) {
      setSmtpMsg({ text: err.message || 'Network error sending test email', ok: false });
    } finally {
      setSmtpTesting(false);
    }
  };

  const handleSaveWebhooks = async (e: React.FormEvent) => {
    e.preventDefault();
    setWhSaving(true);
    setWhMsg(null);
    try {
      const res = await authFetch('/api/webhooks/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slackUrl: slackUrl.trim(),
          teamsUrl: teamsUrl.trim(),
          pagerdutyUrl: pagerdutyUrl.trim(),
          customUrl: customUrl.trim(),
        }),
      });
      const data = await res.json();
      setWhMsg({
        text: res.ok ? 'Webhook channels saved' : data.error || 'Failed to save webhook channels',
        ok: res.ok,
      });
    } catch (err: any) {
      setWhMsg({ text: err.message || 'Network error saving webhook channels', ok: false });
    } finally {
      setWhSaving(false);
    }
  };

  const handleTestWebhook = async (type: 'slack' | 'teams' | 'pagerduty' | 'custom', url: string) => {
    if (!url.trim()) {
      setWhMsg({ text: `Enter a ${type} URL before testing`, ok: false });
      return;
    }
    setWhTesting(type);
    setWhMsg(null);
    try {
      const res = await authFetch('/api/webhooks/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, url: url.trim() }),
      });
      const data = await res.json();
      setWhMsg({
        text: res.ok ? `${type} webhook verified` : data.error || `Failed to test ${type} webhook`,
        ok: res.ok,
      });
      fetchDispatchHistory();
    } catch (err: any) {
      setWhMsg({ text: err.message || 'Network error testing webhook', ok: false });
    } finally {
      setWhTesting(null);
    }
  };

  const activeWebhookCount = [slackUrl, teamsUrl, pagerdutyUrl, customUrl].filter(u => u.trim()).length;

  const navItems: Array<{ id: 'alerts' | 'sla' | 'themes' | 'users' | 'system'; label: string; icon: React.ComponentType<any> }> = [
    { id: 'alerts', label: 'Alert channels', icon: Bell },
    { id: 'sla', label: 'SLA & SLI', icon: Target },
    { id: 'themes', label: 'Themes', icon: Palette },
    { id: 'users', label: 'Users and roles', icon: Users },
    { id: 'system', label: 'System health', icon: Server },
  ];

  const webhookRows: Array<{
    type: 'slack' | 'teams' | 'pagerduty' | 'custom';
    label: string;
    placeholder: string;
    value: string;
    onChange: (v: string) => void;
    helper: string;
  }> = [
    {
      type: 'slack',
      label: 'Slack webhook URL',
      placeholder: 'https://hooks.slack.com/services/...',
      value: slackUrl,
      onChange: setSlackUrl,
      helper: 'Posts outage and recovery attachments to a Slack channel.',
    },
    {
      type: 'teams',
      label: 'Microsoft Teams webhook URL',
      placeholder: 'https://prod-xx.logic.azure.com/workflows/...',
      value: teamsUrl,
      onChange: setTeamsUrl,
      helper: 'Sends Adaptive Card v1.4 payloads to a Teams workflow webhook.',
    },
    {
      type: 'pagerduty',
      label: 'PagerDuty Events v2 routing key',
      placeholder: '32-character integration routing key',
      value: pagerdutyUrl,
      onChange: setPagerdutyUrl,
      helper: 'Triggers on outage and resolves on recovery using Events API v2.',
    },
    {
      type: 'custom',
      label: 'Custom HTTP webhook URL',
      placeholder: 'https://example.com/webhooks/pingsnest',
      value: customUrl,
      onChange: setCustomUrl,
      helper: 'Receives JSON payloads on outage and recovery events.',
    },
  ];

  return (
    <div className="animate-fade-in" style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      {/* Top Sub-Navigation */}
      <div
        style={{
          display: 'flex',
          gap: '4px',
          padding: '4px',
          borderRadius: '10px',
          backgroundColor: 'var(--bg-card)',
          border: '1px solid var(--border-main)',
          width: 'fit-content',
          flexWrap: 'wrap',
        }}
      >
        {navItems.map(item => {
          const Icon = item.icon;
          const active = currentSubTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setCurrentSubTab(item.id)}
              style={{
                padding: '8px 14px',
                borderRadius: '8px',
                border: active ? '1px solid var(--border-main)' : '1px solid transparent',
                backgroundColor: active ? 'var(--bg-panel)' : 'transparent',
                color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                fontWeight: 500,
                fontSize: '13px',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '8px',
                transition: 'background-color 0.15s ease, color 0.15s ease',
              }}
            >
              <Icon size={15} strokeWidth={1.5} />
              {item.label}
            </button>
          );
        })}
      </div>

      {/* System Health */}
      {currentSubTab === 'system' && <SystemHealth />}

      {/* SLA & SLI Policies and Budgets */}
      {currentSubTab === 'sla' && <SlaSettings userRole={userRole} />}

      {/* User Management */}
      {currentSubTab === 'users' && <UserManagement userRole={userRole} />}

      {/* Visual Themes */}
      {currentSubTab === 'themes' && (
        <div className="glass-panel" style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '20px' }}>
          <div style={{ borderBottom: '1px solid var(--border-main)', paddingBottom: '12px' }}>
            <h3 style={{ fontSize: '16px', fontWeight: 600, color: 'var(--text-primary)', margin: 0 }}>Appearance</h3>
            <p style={{ fontSize: '13px', color: 'var(--text-muted)', margin: '4px 0 0' }}>
              Select a workspace theme. Saved locally in your browser.
            </p>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: '12px' }}>
            {THEMES.map(theme => {
              const selected = currentTheme === theme.id;
              return (
                <button
                  key={theme.id}
                  type="button"
                  onClick={() => handleSelectTheme(theme.id)}
                  style={{
                    padding: '16px',
                    borderRadius: '10px',
                    backgroundColor: 'var(--bg-input)',
                    border: selected ? '1px solid var(--color-primary)' : '1px solid var(--border-main)',
                    textAlign: 'left',
                    cursor: 'pointer',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '12px',
                    transition: 'border-color 0.15s ease',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%' }}>
                    <div style={{ display: 'flex', gap: '6px' }}>
                      <span style={{ width: '16px', height: '16px', borderRadius: '4px', backgroundColor: theme.bg, border: '1px solid var(--border-main)' }} />
                      <span style={{ width: '16px', height: '16px', borderRadius: '4px', backgroundColor: theme.panel, border: '1px solid var(--border-main)' }} />
                      <span style={{ width: '16px', height: '16px', borderRadius: '4px', backgroundColor: theme.accent }} />
                    </div>
                    {selected && <span style={{ fontSize: '11px', color: 'var(--color-primary)', fontWeight: 500 }}>Active</span>}
                  </div>
                  <div>
                    <div style={{ fontSize: '13px', fontWeight: 500, color: 'var(--text-primary)' }}>{theme.name}</div>
                    <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '2px' }}>{theme.desc}</div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Alert Channels & Dispatch History */}
      {currentSubTab === 'alerts' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          {/* Header summary */}
          <div
            className="glass-panel"
            style={{
              padding: '20px 24px',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '16px',
            }}
          >
            <div>
              <h3 style={{ fontSize: '16px', fontWeight: 600, color: 'var(--text-primary)', margin: 0 }}>
                Notification channels
              </h3>
              <p style={{ fontSize: '13px', color: 'var(--text-muted)', margin: '4px 0 0' }}>
                All URL outage and recovery alerts route through these channels.
              </p>
            </div>
            <div style={{ display: 'flex', gap: '16px', fontSize: '12px', color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }} className="tabular-nums">
              <span>SMTP: <strong style={{ color: smtpEnabled ? 'var(--color-success)' : 'var(--text-secondary)', fontWeight: 500 }}>{smtpEnabled ? 'On' : 'Off'}</strong></span>
              <span>Webhooks: <strong style={{ color: 'var(--text-primary)', fontWeight: 500 }}>{activeWebhookCount}/4</strong></span>
            </div>
          </div>

          {/* Sub-tabs: Channels / Dispatch History */}
          <div style={{ display: 'flex', gap: '8px', borderBottom: '1px solid var(--border-main)', paddingBottom: '8px' }}>
            {([
              { id: 'channels', label: 'Channels' },
              { id: 'history', label: `Dispatch history (${history.length})` },
            ] as const).map(tab => {
              const active = alertTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => {
                    setAlertTab(tab.id);
                    if (tab.id === 'history') fetchDispatchHistory();
                  }}
                  style={{
                    padding: '6px 12px',
                    borderRadius: '6px',
                    border: 'none',
                    backgroundColor: active ? 'var(--bg-panel)' : 'transparent',
                    color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                    fontSize: '13px',
                    fontWeight: 500,
                    cursor: 'pointer',
                  }}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          {alertTab === 'channels' && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: '20px', alignItems: 'start' }}>
              {/* SMTP Email Card */}
              <div className="glass-panel" style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '20px' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid var(--border-main)', paddingBottom: '12px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <Mail size={16} strokeWidth={1.5} color="var(--text-secondary)" />
                    <div>
                      <h4 style={{ fontSize: '14px', fontWeight: 600, color: 'var(--text-primary)', margin: 0 }}>SMTP email</h4>
                      <p style={{ fontSize: '12px', color: 'var(--text-muted)', margin: '2px 0 0' }}>
                        Works with AWS SES SMTP, Gmail, Office365, SendGrid, and Resend
                      </p>
                    </div>
                  </div>
                  <span className={smtpEnabled ? 'badge badge-2xx' : 'badge badge-method'}>
                    {smtpEnabled ? 'Active' : 'Disabled'}
                  </span>
                </div>

                <form onSubmit={handleSaveSMTP} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                  <label
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '10px 12px',
                      borderRadius: '8px',
                      backgroundColor: 'var(--bg-input)',
                      border: '1px solid var(--border-main)',
                      cursor: 'pointer',
                    }}
                  >
                    <span style={{ fontSize: '13px', fontWeight: 500, color: 'var(--text-primary)' }}>Enable email alerts</span>
                    <input
                      type="checkbox"
                      checked={smtpEnabled}
                      onChange={e => setSmtpEnabled(e.target.checked)}
                      style={{ width: '16px', height: '16px', accentColor: 'var(--color-primary)' }}
                    />
                  </label>

                  <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 1fr', gap: '12px' }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)' }}>Host</label>
                      <input
                        type="text"
                        required={smtpEnabled}
                        className="input-field"
                        placeholder="email-smtp.us-east-1.amazonaws.com"
                        value={smtpHost}
                        onChange={e => setSmtpHost(e.target.value)}
                      />
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)' }}>Port</label>
                      <input
                        type="number"
                        required={smtpEnabled}
                        className="input-field tabular-nums"
                        value={smtpPort}
                        onChange={e => setSmtpPort(Number(e.target.value) || 587)}
                      />
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)' }}>Security</label>
                      <select
                        className="input-field"
                        value={smtpSecurity}
                        onChange={e => setSmtpSecurity(e.target.value as 'none' | 'tls' | 'ssl')}
                      >
                        <option value="tls">STARTTLS</option>
                        <option value="ssl">SSL/TLS</option>
                        <option value="none">None</option>
                      </select>
                    </div>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)' }}>Username</label>
                      <input
                        type="text"
                        className="input-field"
                        placeholder="SMTP username"
                        value={smtpUser}
                        onChange={e => setSmtpUser(e.target.value)}
                      />
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)' }}>
                        Password{smtpHasPass ? ' (saved)' : ''}
                      </label>
                      <input
                        type="password"
                        className="input-field"
                        placeholder={smtpHasPass ? 'Leave unchanged to keep saved password' : 'SMTP password'}
                        value={smtpPass}
                        onChange={e => setSmtpPass(e.target.value)}
                      />
                    </div>
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)' }}>From address</label>
                    <input
                      type="email"
                      required={smtpEnabled}
                      className="input-field"
                      placeholder="alerts@example.com"
                      value={smtpFrom}
                      onChange={e => setSmtpFrom(e.target.value)}
                    />
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)' }}>Recipients</label>
                    <input
                      type="text"
                      required={smtpEnabled}
                      className="input-field"
                      placeholder="oncall@example.com, ops@example.com"
                      value={smtpRecipients}
                      onChange={e => setSmtpRecipients(e.target.value)}
                    />
                  </div>

                  {smtpMsg && (
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        padding: '10px 12px',
                        borderRadius: '8px',
                        fontSize: '12px',
                        backgroundColor: smtpMsg.ok ? 'rgba(34, 197, 94, 0.08)' : 'rgba(239, 68, 68, 0.08)',
                        color: smtpMsg.ok ? 'var(--color-success)' : 'var(--color-error)',
                        border: `1px solid ${smtpMsg.ok ? 'rgba(34, 197, 94, 0.25)' : 'rgba(239, 68, 68, 0.25)'}`,
                      }}
                    >
                      {smtpMsg.ok ? <CheckCircle2 size={14} strokeWidth={1.5} /> : <AlertCircle size={14} strokeWidth={1.5} />}
                      {smtpMsg.text}
                    </div>
                  )}

                  <div style={{ display: 'flex', gap: '8px', paddingTop: '4px' }}>
                    <button type="submit" disabled={smtpSaving} className="btn btn-primary" style={{ flex: 1 }}>
                      {smtpSaving ? <RefreshCw size={14} strokeWidth={1.5} className="spin-anim" /> : <Save size={14} strokeWidth={1.5} />}
                      {smtpSaving ? 'Saving' : 'Save SMTP'}
                    </button>
                    <button type="button" onClick={handleTestSMTP} disabled={smtpTesting} className="btn btn-secondary">
                      {smtpTesting ? <RefreshCw size={14} strokeWidth={1.5} className="spin-anim" /> : <Send size={14} strokeWidth={1.5} />}
                      Send test
                    </button>
                  </div>
                </form>
              </div>

              {/* Webhooks & On-Call Card */}
              <div className="glass-panel" style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '20px' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid var(--border-main)', paddingBottom: '12px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <Bell size={16} strokeWidth={1.5} color="var(--text-secondary)" />
                    <div>
                      <h4 style={{ fontSize: '14px', fontWeight: 600, color: 'var(--text-primary)', margin: 0 }}>Webhooks and on-call</h4>
                      <p style={{ fontSize: '12px', color: 'var(--text-muted)', margin: '2px 0 0' }}>
                        Slack, Microsoft Teams, PagerDuty, and custom HTTP endpoints
                      </p>
                    </div>
                  </div>
                  <span className="badge badge-method tabular-nums">{activeWebhookCount} active</span>
                </div>

                <form onSubmit={handleSaveWebhooks} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                  {webhookRows.map(row => (
                    <div key={row.type} style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                        <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)' }}>{row.label}</label>
                        <button
                          type="button"
                          onClick={() => handleTestWebhook(row.type, row.value)}
                          disabled={whTesting === row.type || !row.value.trim()}
                          className="btn btn-secondary"
                          style={{ padding: '4px 10px', fontSize: '12px' }}
                        >
                          {whTesting === row.type ? 'Testing' : 'Test'}
                        </button>
                      </div>
                      <input
                        type="text"
                        className="input-field"
                        placeholder={row.placeholder}
                        value={row.value}
                        onChange={e => row.onChange(e.target.value)}
                        style={{ fontFamily: 'var(--font-mono)', fontSize: '12px' }}
                      />
                      <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{row.helper}</span>
                    </div>
                  ))}

                  {whMsg && (
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        padding: '10px 12px',
                        borderRadius: '8px',
                        fontSize: '12px',
                        backgroundColor: whMsg.ok ? 'rgba(34, 197, 94, 0.08)' : 'rgba(239, 68, 68, 0.08)',
                        color: whMsg.ok ? 'var(--color-success)' : 'var(--color-error)',
                        border: `1px solid ${whMsg.ok ? 'rgba(34, 197, 94, 0.25)' : 'rgba(239, 68, 68, 0.25)'}`,
                      }}
                    >
                      {whMsg.ok ? <CheckCircle2 size={14} strokeWidth={1.5} /> : <AlertCircle size={14} strokeWidth={1.5} />}
                      {whMsg.text}
                    </div>
                  )}

                  <button type="submit" disabled={whSaving} className="btn btn-primary" style={{ marginTop: '4px' }}>
                    {whSaving ? <RefreshCw size={14} strokeWidth={1.5} className="spin-anim" /> : <Save size={14} strokeWidth={1.5} />}
                    {whSaving ? 'Saving' : 'Save webhooks'}
                  </button>
                </form>
              </div>
            </div>
          )}

          {alertTab === 'history' && (
            <div className="glass-panel" style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <h4 style={{ fontSize: '14px', fontWeight: 600, color: 'var(--text-primary)', margin: 0 }}>Recent alert deliveries</h4>
                <button type="button" onClick={fetchDispatchHistory} disabled={historyLoading} className="btn btn-secondary" style={{ padding: '6px 12px', fontSize: '12px' }}>
                  <RefreshCw size={13} strokeWidth={1.5} className={historyLoading ? 'spin-anim' : ''} />
                  Refresh
                </button>
              </div>

              {history.length === 0 ? (
                <div style={{ padding: '32px', textAlign: 'center', fontSize: '13px', color: 'var(--text-muted)', backgroundColor: 'var(--bg-input)', borderRadius: '8px', border: '1px dashed var(--border-main)' }}>
                  No alert dispatches recorded yet.
                </div>
              ) : (
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px', textAlign: 'left' }}>
                    <thead>
                      <tr style={{ borderBottom: '1px solid var(--border-main)', color: 'var(--text-muted)' }}>
                        <th style={{ padding: '8px 12px', fontWeight: 500 }}>Time</th>
                        <th style={{ padding: '8px 12px', fontWeight: 500 }}>Source</th>
                        <th style={{ padding: '8px 12px', fontWeight: 500 }}>Destination</th>
                        <th style={{ padding: '8px 12px', fontWeight: 500 }}>Message</th>
                        <th style={{ padding: '8px 12px', fontWeight: 500 }}>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {history.map(row => {
                        const ok = row.status === 'DELIVERED';
                        return (
                          <tr key={row.id} style={{ borderBottom: '1px solid var(--border-main)' }}>
                            <td className="tabular-nums" style={{ padding: '10px 12px', color: 'var(--text-muted)', fontFamily: 'var(--font-mono)', whiteSpace: 'nowrap' }}>
                              {new Date(row.dispatchedAt).toLocaleString()}
                            </td>
                            <td style={{ padding: '10px 12px', color: 'var(--text-primary)' }}>{row.module}</td>
                            <td style={{ padding: '10px 12px', color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)', maxWidth: '240px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {row.destination}
                            </td>
                            <td style={{ padding: '10px 12px', color: 'var(--text-secondary)', maxWidth: '340px' }}>
                              <div>{row.title}</div>
                              {!ok && row.message && (
                                <div style={{ fontSize: '11px', color: 'var(--color-error)', marginTop: '2px', wordBreak: 'break-word' }}>
                                  {row.httpStatus && !row.message.startsWith('HTTP ') ? `HTTP ${row.httpStatus}: ` : ''}{row.message}
                                </div>
                              )}
                            </td>
                            <td style={{ padding: '10px 12px' }}>
                              <span className={ok ? 'badge badge-2xx' : 'badge badge-5xx'}>
                                {ok ? 'Delivered' : 'Failed'}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
