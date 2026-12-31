import { useEffect, useState } from 'react';
import { Globe, ShieldCheck, Bell, FileText, ArrowRight, Activity, Clock, Lock } from 'lucide-react';

interface WelcomePageProps {
  onEnter: (tab?: string) => void;
}

const FEATURES = [
  {
    icon: Globe,
    title: 'HTTP/HTTPS uptime monitoring',
    desc: 'Scheduled probes with custom methods, headers, request bodies, retries, and response assertions.',
    tab: 'url-monitor',
  },
  {
    icon: Lock,
    title: 'SSL certificate tracking',
    desc: 'Monitor TLS expiration dates and issuers with early warning alerts before certificates lapse.',
    tab: 'url-monitor',
  },
  {
    icon: ShieldCheck,
    title: 'Public status portal',
    desc: 'Publish a branded status page, RSS incident feed, and dynamic SVG uptime badges for selected endpoints.',
    tab: 'status_portal',
  },
  {
    icon: Bell,
    title: 'Multi-channel alerting',
    desc: 'Route outage and recovery alerts to SMTP, Slack, Microsoft Teams, PagerDuty, or custom webhooks.',
    tab: 'alerts',
  },
  {
    icon: FileText,
    title: 'Incidents and SLA reports',
    desc: 'Track outage timelines, recurring maintenance windows, root-cause summaries, and PDF SLA exports.',
    tab: 'url-monitor',
  },
  {
    icon: Activity,
    title: 'System health diagnostics',
    desc: 'Inspect live PostgreSQL, Redis, WebSocket, memory, and uptime telemetry from the control plane.',
    tab: 'system',
  },
];

const SAMPLE_MONITORS = [
  { name: 'Production API', url: 'https://api.example.com/health', status: 'Operational', latency: '42 ms', ok: true, bars: [1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1] },
  { name: 'Customer Checkout', url: 'https://checkout.example.com/status', status: 'Operational', latency: '118 ms', ok: true, bars: [1,1,1,1,1,1,1,1,1,1,1,1,0,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1] },
  { name: 'Webhook Ingest', url: 'https://hooks.example.com/ping', status: 'Degraded', latency: '842 ms', ok: false, bars: [1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,0,0,1,1] },
];

export function WelcomePage({ onEnter }: WelcomePageProps) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const id = requestAnimationFrame(() => setVisible(true));
    return () => cancelAnimationFrame(id);
  }, []);

  return (
    <div
      style={{
        width: '100%',
        maxWidth: '1120px',
        margin: '0 auto',
        padding: '32px 16px 64px',
        opacity: visible ? 1 : 0,
        transform: visible ? 'translateY(0)' : 'translateY(8px)',
        transition: 'opacity 0.25s cubic-bezier(0.2, 0, 0, 1), transform 0.25s cubic-bezier(0.2, 0, 0, 1)',
        display: 'flex',
        flexDirection: 'column',
        gap: '48px',
      }}
    >
      {/* Hero */}
      <section
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
          gap: '32px',
          alignItems: 'center',
          paddingTop: '16px',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          <h1
            style={{
              fontSize: 'clamp(28px, 4vw, 40px)',
              fontWeight: 600,
              lineHeight: 1.15,
              letterSpacing: '-0.02em',
              color: 'var(--text-primary)',
              margin: 0,
            }}
          >
            Self-hosted URL uptime monitoring and status pages
          </h1>
          <p style={{ fontSize: '15px', lineHeight: 1.6, color: 'var(--text-muted)', maxWidth: '46ch', margin: 0 }}>
            Monitor HTTP endpoints, SSL certificates, synthetic assertions, and outage incidents in one dashboard. Alert your team over SMTP, Slack, Microsoft Teams, PagerDuty, or custom webhooks.
          </p>
          <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', paddingTop: '4px' }}>
            <button
              type="button"
              onClick={() => onEnter('url-monitor')}
              className="btn btn-primary"
              style={{ padding: '10px 20px', fontSize: '14px' }}
            >
              Open URL monitor
              <ArrowRight size={16} strokeWidth={1.5} />
            </button>
            <button
              type="button"
              onClick={() => onEnter('status_portal')}
              className="btn btn-secondary"
              style={{ padding: '10px 20px', fontSize: '14px' }}
            >
              Configure status portal
            </button>
          </div>
        </div>

        {/* Product preview — single calm surface with heartbeat moments */}
        <div
          className="glass-panel"
          style={{
            padding: '20px',
            display: 'flex',
            flexDirection: 'column',
            gap: '16px',
            background: 'var(--bg-card)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--border-main)', paddingBottom: '12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span style={{ width: '8px', height: '8px', borderRadius: '50%', background: 'var(--color-success)' }} />
              <span style={{ fontSize: '13px', fontWeight: 500, color: 'var(--text-primary)' }}>Endpoint overview</span>
            </div>
            <span className="tabular-nums" style={{ fontSize: '12px', fontFamily: 'var(--font-mono)', color: 'var(--text-muted)', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
              <Clock size={12} strokeWidth={1.5} />
              Preview data
            </span>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {SAMPLE_MONITORS.map((m) => (
              <div
                key={m.name}
                style={{
                  padding: '12px',
                  borderRadius: '8px',
                  background: 'var(--bg-input)',
                  border: '1px solid var(--border-main)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '8px',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                    <span
                      style={{
                        width: '8px',
                        height: '8px',
                        borderRadius: '50%',
                        flexShrink: 0,
                        background: m.ok ? 'var(--color-success)' : 'var(--color-warning)',
                      }}
                    />
                    <span style={{ fontSize: '13px', fontWeight: 500, color: 'var(--text-primary)' }}>{m.name}</span>
                  </div>
                  <span className="tabular-nums" style={{ fontSize: '12px', fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)' }}>
                    {m.latency}
                  </span>
                </div>
                <div style={{ display: 'flex', gap: '2px', alignItems: 'center' }}>
                  {m.bars.map((up, idx) => (
                    <span
                      key={idx}
                      style={{
                        flex: 1,
                        height: '16px',
                        borderRadius: '2px',
                        background: up ? 'var(--color-success)' : 'var(--color-error)',
                        opacity: up ? 0.85 : 0.9,
                      }}
                    />
                  ))}
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11px', color: 'var(--text-muted)' }}>
                  <span style={{ fontFamily: 'var(--font-mono)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.url}</span>
                  <span>{m.status}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Feature Grid */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
        <div style={{ borderBottom: '1px solid var(--border-main)', paddingBottom: '12px' }}>
          <h2 style={{ fontSize: '18px', fontWeight: 600, color: 'var(--text-primary)', margin: 0 }}>
            Included capabilities
          </h2>
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
            gap: '16px',
          }}
        >
          {FEATURES.map((f) => {
            const Icon = f.icon;
            return (
              <button
                key={f.title}
                type="button"
                onClick={() => onEnter(f.tab)}
                className="glass-panel"
                style={{
                  padding: '20px',
                  textAlign: 'left',
                  cursor: 'pointer',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '8px',
                }}
              >
                <Icon size={18} strokeWidth={1.5} color="var(--text-secondary)" />
                <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--text-primary)' }}>{f.title}</span>
                <span style={{ fontSize: '13px', lineHeight: 1.5, color: 'var(--text-muted)' }}>{f.desc}</span>
              </button>
            );
          })}
        </div>
      </section>
    </div>
  );
}
