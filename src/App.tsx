import { useState, useEffect } from 'react';
import { MonitorProvider, useMonitor } from './context/MonitorContext';
import { Settings } from './components/Settings';
import { UrlMonitor } from './components/UrlMonitor';
import { ServiceGroups } from './components/ServiceGroups';
import { StatusPortal } from './components/StatusPortal';
import { PublicStatusPage } from './components/PublicStatusPage';
import { WelcomePage } from './components/WelcomePage';

import {
  Settings as SettingsIcon,
  Key,
  Globe,
  Activity,
  Bell,
  Server,
  Palette,
  ShieldCheck,
  Menu,
  X,
  ChevronDown,
  ChevronRight,
  ChevronLeft,
  Users,
  GitFork,
  Eye,
  EyeOff,
  Layers,
  Target
} from 'lucide-react';

import './App.css';

type TabType = 'alerts' | 'sla' | 'system' | 'url-monitor' | 'service-groups' | 'settings' | 'users' | 'status_portal';

function MainAppShell() {
  const [currentTheme, setCurrentTheme] = useState<string>(() => localStorage.getItem('nova_app_theme') || 'cyberpunk');
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState<boolean>(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => localStorage.getItem('nova_sidebar_collapsed') === 'true');

  const toggleSidebar = () => setSidebarCollapsed(prev => {
    const next = !prev;
    localStorage.setItem('nova_sidebar_collapsed', String(next));
    return next;
  });

  // Collapsible sidebar accordion sections state
  const [openSections, setOpenSections] = useState<Record<string, boolean>>({
    'url': true,
    'settings': true,
  });

  const toggleSection = (sectionKey: string) => {
    setOpenSections(prev => ({
      ...prev,
      [sectionKey]: !prev[sectionKey]
    }));
  };

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', currentTheme);
    localStorage.setItem('nova_app_theme', currentTheme);
  }, [currentTheme]);

  const { wsConnected, urlTargets } = useMonitor();

  // Authentication State
  const [token, setToken] = useState<string | null>(localStorage.getItem('nova_auth_token'));
  const [authUsername, setAuthUsername] = useState<string | null>(localStorage.getItem('nova_auth_user'));
  const [userRole, setUserRole] = useState<string>(localStorage.getItem('nova_auth_role') || 'admin');
  const [mustChangePassword, setMustChangePassword] = useState<boolean>(localStorage.getItem('nova_auth_must_change') === 'true');

  const [loginUser, setLoginUser] = useState('');
  const [loginPass, setLoginPass] = useState('');
  const [showLoginPass, setShowLoginPass] = useState(false);
  const [loginError, setLoginError] = useState('');
  const [isLoggingIn, setIsLoggingIn] = useState(false);

  // Change Password State (First-Login)
  const [newUsernameInput, setNewUsernameInput] = useState<string>(authUsername || '');
  const [newPass, setNewPass] = useState('');
  const [showNewPass, setShowNewPass] = useState(false);
  const [confirmPass, setConfirmPass] = useState('');
  const [showConfirmPass, setShowConfirmPass] = useState(false);
  const [changePassError, setChangePassError] = useState('');
  const [isChangingPass, setIsChangingPass] = useState(false);

  const [activeTab, setActiveTabRaw] = useState<TabType>(() => {
    const saved = localStorage.getItem('nova_active_tab') as TabType | null;
    const validTabs: TabType[] = ['alerts', 'sla', 'system', 'url-monitor', 'service-groups', 'settings', 'users', 'status_portal'];
    return saved && validTabs.includes(saved) ? saved : 'url-monitor';
  });
  const [focusedTargetId, setFocusedTargetId] = useState<string | null>(null);

  // First-time welcome page — shown once per browser session after first login
  const [showWelcome, setShowWelcome] = useState<boolean>(() => !localStorage.getItem('nova_visited'));

  const setActiveTab = (tab: TabType) => {
    setActiveTabRaw(tab);
    localStorage.setItem('nova_active_tab', tab);
  };

  // Auto-expand parent section if activeTab changes
  useEffect(() => {
    if (['url-monitor', 'service-groups', 'status_portal'].includes(activeTab)) {
      setOpenSections(prev => prev['url'] ? prev : { ...prev, 'url': true });
    } else if (['settings', 'users', 'alerts', 'sla', 'system'].includes(activeTab)) {
      setOpenSections(prev => prev['settings'] ? prev : { ...prev, 'settings': true });
    }
  }, [activeTab]);

  const clearAuthState = () => {
    localStorage.removeItem('nova_auth_token');
    localStorage.removeItem('nova_auth_user');
    localStorage.removeItem('nova_auth_role');
    localStorage.removeItem('nova_auth_must_change');
    setToken(null);
    setAuthUsername(null);
    setUserRole('admin');
    setMustChangePassword(false);
  };

  useEffect(() => {
    if (token) {
      fetch('/api/auth/me', {
        headers: { Authorization: `Bearer ${token}` }
      })
        .then(r => r.json())
        .then(data => {
          if (data.user) {
            if (data.user.username) {
              setAuthUsername(data.user.username);
              setNewUsernameInput(data.user.username);
            }
            const r = data.user.role || (data.user.username === 'admin' ? 'admin' : 'viewer');
            setUserRole(r);
            setMustChangePassword(!!data.user.mustChangePassword);
            localStorage.setItem('nova_auth_role', r);
            localStorage.setItem('nova_auth_must_change', data.user.mustChangePassword ? 'true' : 'false');
          } else if (data.error) {
            clearAuthState();
          }
        })
        .catch(() => {});
    }
  }, [token]);

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError('');
    setIsLoggingIn(true);

    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: loginUser, password: loginPass })
      });
      const data = await res.json();
      if (data.success && data.token) {
        localStorage.setItem('nova_auth_token', data.token);
        localStorage.setItem('nova_auth_user', data.username);
        localStorage.setItem('nova_auth_role', data.role || 'viewer');
        localStorage.setItem('nova_auth_must_change', data.mustChangePassword ? 'true' : 'false');
        setToken(data.token);
        setAuthUsername(data.username);
        setNewUsernameInput(data.username);
        setUserRole(data.role || 'viewer');
        setMustChangePassword(!!data.mustChangePassword);
      } else {
        setLoginError(data.error || 'Invalid username or password.');
      }
    } catch {
      setLoginError('Failed to connect to authentication server.');
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleChangePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setChangePassError('');
    const targetUsername = newUsernameInput.trim() || authUsername || '';
    if (!targetUsername) {
      setChangePassError('Please enter a valid username.');
      return;
    }
    if (newPass !== confirmPass) {
      setChangePassError('Passwords do not match.');
      return;
    }
    if (newPass.length < 8 || newPass.length > 16) {
      setChangePassError('Password must be between 8 and 16 characters long.');
      return;
    }
    if (!/[a-z]/.test(newPass)) {
      setChangePassError('Password must contain at least one lowercase letter (a-z).');
      return;
    }
    if (!/[A-Z]/.test(newPass)) {
      setChangePassError('Password must contain at least one uppercase letter (A-Z).');
      return;
    }
    if (!/[0-9]/.test(newPass)) {
      setChangePassError('Password must contain at least one number (0-9).');
      return;
    }
    if (!/[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]/.test(newPass)) {
      setChangePassError('Password must contain at least one special character (!@#$%^&* etc.).');
      return;
    }
    if (newPass.toLowerCase() === targetUsername.toLowerCase()) {
      setChangePassError('Password cannot be identical to your username.');
      return;
    }
    if (newPass.toLowerCase() === 'admin' || newPass.toLowerCase() === 'password') {
      setChangePassError('Password cannot be a default term ("admin", "password").');
      return;
    }

    setIsChangingPass(true);
    try {
      const res = await fetch('/api/auth/change-password', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ newUsername: targetUsername, newPassword: newPass })
      });
      const data = await res.json();
      if (data.success) {
        const finalUser = data.username || targetUsername;
        setAuthUsername(finalUser);
        localStorage.setItem('nova_auth_user', finalUser);
        setMustChangePassword(false);
        localStorage.setItem('nova_auth_must_change', 'false');
      } else {
        setChangePassError(data.error || 'Failed to update credentials.');
      }
    } catch {
      setChangePassError('Network error updating credentials.');
    } finally {
      setIsChangingPass(false);
    }
  };

  const handleLogout = async () => {
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}` }
      });
    } catch {}
    clearAuthState();
  };

  // Check if unauthenticated public status page URL is accessed
  const currentPath = window.location.pathname.toLowerCase();
  const currentSearch = window.location.search.toLowerCase();
  const isPublicPage = currentPath === '/public-status' || currentPath === '/status' || currentPath === '/public' || currentSearch.includes('public=true');

  if (isPublicPage) {
    return <PublicStatusPage />;
  }

  // If not logged in, show Login Screen first
  if (!token) {
    return (
      <div style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: '100vh',
        width: '100%',
        backgroundColor: 'var(--bg-base)',
        color: 'var(--text-primary)',
        fontFamily: 'var(--font-sans)',
        position: 'relative',
        overflow: 'hidden'
      }}>
        <form
          onSubmit={handleLoginSubmit}
          className="glass-panel animate-slide-up"
          style={{
            width: '100%',
            maxWidth: '400px',
            padding: '32px',
            display: 'flex',
            flexDirection: 'column',
            gap: '24px',
            borderRadius: '16px',
            border: '1px solid var(--border-main)',
            position: 'relative',
            zIndex: 1
          }}
        >
          <div style={{ textAlign: 'center', display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <div style={{
              display: 'inline-flex',
              alignSelf: 'center',
              padding: '12px',
              borderRadius: '12px',
              background: 'var(--bg-panel)',
              border: '1px solid var(--border-main)',
              marginBottom: '4px'
            }}>
              <Activity size={24} strokeWidth={1.5} color="var(--text-primary)" />
            </div>
            <h2 style={{
              fontSize: '20px',
              fontWeight: 600,
              color: 'var(--text-primary)',
              letterSpacing: '-0.01em'
            }}>
              PingsNest
            </h2>
            <p style={{ fontSize: '13px', color: 'var(--text-muted)' }}>
              Sign in to manage URL uptime monitors and status pages
            </p>
          </div>

          {loginError && (
            <div style={{
              padding: '12px 16px',
              borderRadius: '8px',
              backgroundColor: 'rgba(239, 68, 68, 0.08)',
              border: '1px solid rgba(239, 68, 68, 0.2)',
              color: 'var(--color-error)',
              fontSize: '13px',
              textAlign: 'center',
              fontWeight: 600
            }}>
              {loginError}
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)' }}>
                Username
              </label>
              <input
                type="text"
                className="input-field"
                placeholder="Enter username (admin)"
                required
                value={loginUser}
                onChange={e => setLoginUser(e.target.value)}
                style={{ padding: '12px 14px', borderRadius: '8px' }}
              />
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)' }}>
                Password
              </label>
              <div style={{ position: 'relative' }}>
                <input
                  type={showLoginPass ? 'text' : 'password'}
                  className="input-field"
                  placeholder="Enter password"
                  required
                  value={loginPass}
                  onChange={e => setLoginPass(e.target.value)}
                  style={{ padding: '12px 38px 12px 14px', borderRadius: '8px', width: '100%' }}
                />
                <button
                  type="button"
                  onClick={() => setShowLoginPass(v => !v)}
                  style={{ position: 'absolute', right: '10px', top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', display: 'flex', alignItems: 'center' }}
                  tabIndex={-1}
                  aria-label="Toggle password visibility"
                >
                  {showLoginPass ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </div>
          </div>

          <button
            type="submit"
            disabled={isLoggingIn}
            className="btn btn-primary"
            style={{
              padding: '12px',
              borderRadius: '8px',
              fontSize: '14px',
              fontWeight: 500,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center'
            }}
          >
            {isLoggingIn ? 'Verifying...' : 'Sign In'}
          </button>
        </form>
      </div>
    );
  }

  // Intercept if logged in BUT must update default/temporary password on first login
  if (token && mustChangePassword) {
    return (
      <div style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: '100vh',
        width: '100%',
        backgroundColor: 'var(--bg-base)',
        color: 'var(--text-primary)',
        fontFamily: 'var(--font-sans)'
      }}>
        <form
          onSubmit={handleChangePasswordSubmit}
          className="glass-panel animate-slide-up"
          style={{
            width: '100%',
            maxWidth: '420px',
            padding: '40px 30px',
            display: 'flex',
            flexDirection: 'column',
            gap: '20px',
            borderRadius: '16px',
            border: '1px solid var(--border-main)'
          }}
        >
          <div style={{ textAlign: 'center', display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <div style={{
              display: 'inline-flex',
              alignSelf: 'center',
              padding: '12px',
              borderRadius: '12px',
              background: 'rgba(245, 158, 11, 0.1)',
              border: '1px solid rgba(245, 158, 11, 0.25)',
              marginBottom: '4px'
            }}>
              <Key size={32} color="#F59E0B" />
            </div>
            <h2 style={{ fontSize: '20px', fontWeight: 600, color: 'var(--text-primary)' }}>
              Update account credentials
            </h2>
            <p style={{ fontSize: '13px', color: 'var(--text-muted)', lineHeight: '1.5' }}>
              Default credentials detected. Set a new username and password before accessing PingsNest.
            </p>
          </div>

          {changePassError && (
            <div style={{
              padding: '10px 14px',
              borderRadius: '8px',
              backgroundColor: 'rgba(239, 68, 68, 0.1)',
              border: '1px solid rgba(239, 68, 68, 0.25)',
              color: 'var(--color-error)',
              fontSize: '12px',
              textAlign: 'center',
              fontWeight: 600
            }}>
              {changePassError}
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label style={{ fontSize: '11px', fontWeight: 700, color: 'var(--text-secondary)' }}>
                NEW USERNAME / SYSTEM HANDLE
              </label>
              <input
                type="text"
                className="input-field"
                placeholder="Choose custom username (e.g. devops_john)"
                value={newUsernameInput}
                onChange={e => setNewUsernameInput(e.target.value)}
                required
                style={{ padding: '12px 14px', borderRadius: '8px' }}
              />
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label style={{ fontSize: '11px', fontWeight: 700, color: 'var(--text-secondary)' }}>
                NEW SECURE PASSWORD
              </label>
              <div style={{ position: 'relative' }}>
                <input
                  type={showNewPass ? 'text' : 'password'}
                  className="input-field"
                  placeholder="Enter new password (8-16 chars)"
                  value={newPass}
                  onChange={e => setNewPass(e.target.value)}
                  required
                  style={{ padding: '12px 38px 12px 14px', borderRadius: '8px', width: '100%' }}
                />
                <button
                  type="button"
                  onClick={() => setShowNewPass(v => !v)}
                  style={{ position: 'absolute', right: '10px', top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', display: 'flex', alignItems: 'center' }}
                  tabIndex={-1}
                >
                  {showNewPass ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
              <div style={{ fontSize: '11px', color: 'var(--text-muted)', lineHeight: '1.4', marginTop: '4px' }}>
                8–16 characters, 1 uppercase, 1 lowercase, 1 digit, 1 symbol.
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label style={{ fontSize: '11px', fontWeight: 700, color: 'var(--text-secondary)' }}>
                CONFIRM NEW PASSWORD
              </label>
              <div style={{ position: 'relative' }}>
                <input
                  type={showConfirmPass ? 'text' : 'password'}
                  className="input-field"
                  placeholder="Confirm new password"
                  value={confirmPass}
                  onChange={e => setConfirmPass(e.target.value)}
                  required
                  style={{ padding: '12px 38px 12px 14px', borderRadius: '8px', width: '100%' }}
                />
                <button
                  type="button"
                  onClick={() => setShowConfirmPass(v => !v)}
                  style={{ position: 'absolute', right: '10px', top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', display: 'flex', alignItems: 'center' }}
                  tabIndex={-1}
                >
                  {showConfirmPass ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </div>
          </div>

          <button
            type="submit"
            disabled={isChangingPass}
            className="btn btn-primary"
            style={{
              width: '100%',
              padding: '12px',
              fontSize: '13px',
              fontWeight: 700,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '8px'
            }}
          >
            {isChangingPass ? 'Updating Credentials...' : 'Update Credentials & Access Platform'}
          </button>
        </form>
      </div>
    );
  }

  const upTargetsCount = urlTargets.filter(t => t.isUp !== false).length;

  // Connected Dashboard workspace
  return (
    <div className="app-wrapper">
      {/* ─── Mobile Top Nav Bar (hidden on desktop) ──────────────────────────── */}
      <div className="mobile-nav-bar">
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <img src="/logo.png" alt="PingsNest" style={{ height: '36px', width: 'auto', maxWidth: '160px', objectFit: 'contain' }} />
          <span style={{ fontSize: '11px', fontWeight: 500, padding: '2px 8px', borderRadius: '6px', background: 'var(--bg-panel)', color: 'var(--text-secondary)', border: '1px solid var(--border-main)' }}>Live</span>
        </div>
        <button
          onClick={() => setMobileSidebarOpen(o => !o)}
          style={{ background: 'none', border: 'none', color: 'var(--text-primary)', cursor: 'pointer', padding: '4px', borderRadius: '6px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
          aria-label="Toggle navigation"
        >
          {mobileSidebarOpen ? <X size={22} /> : <Menu size={22} />}
        </button>
      </div>

      {/* ─── Backdrop Overlay for Mobile Sidebar ─────────────────────────────── */}
      <div
        className={`sidebar-backdrop ${mobileSidebarOpen ? 'active' : ''}`}
        onClick={() => setMobileSidebarOpen(false)}
      />

      {/* 1. Sidebar Navigation */}
      <aside className={`sidebar-container ${mobileSidebarOpen ? 'mobile-open' : ''} ${sidebarCollapsed ? 'collapsed' : ''}`}>

        {/* Collapse toggle button */}
        <button
          className={`sidebar-collapse-btn ${sidebarCollapsed ? 'collapsed' : ''}`}
          onClick={toggleSidebar}
          title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        >
          <ChevronLeft size={13} />
        </button>

        {/* Brand Logo */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '32px', paddingLeft: '4px', minWidth: 0 }}>
          <img src="/logo.png" alt="PingsNest" style={{ height: '40px', width: 'auto', maxWidth: '196px', objectFit: 'contain' }} />
          <span
            className="sidebar-brand-badge"
            style={{
              fontSize: '11px',
              fontWeight: 500,
              padding: '2px 8px',
              borderRadius: '6px',
              backgroundColor: 'var(--bg-panel)',
              color: 'var(--text-secondary)',
              border: '1px solid var(--border-main)'
            }}
          >
            Live
          </span>
        </div>

        {/* Tab Selection Navigation */}
        <nav style={{ display: 'flex', flexDirection: 'column', gap: '6px', flex: 1, overflowY: 'auto', paddingRight: '2px' }}>

          {/* Section 1: URL & Endpoint Monitoring */}
          <div className="nav-section-group">
            <button
              type="button"
              className="nav-section-header"
              onClick={() => toggleSection('url')}
              aria-expanded={openSections['url']}
            >
              <div className="nav-section-title-wrap">
                <span>Monitoring</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <span className="nav-section-badge">3</span>
                {openSections['url'] ? (
                  <ChevronDown size={14} className="nav-section-chevron" />
                ) : (
                  <ChevronRight size={14} className="nav-section-chevron" />
                )}
              </div>
            </button>

            {openSections['url'] && (
              <div className="nav-section-body animate-fade-in">
                <button
                  onClick={() => { setActiveTab('service-groups'); setMobileSidebarOpen(false); }}
                  className={`tab-link ${activeTab === 'service-groups' ? 'active' : ''}`}
                  style={{ background: 'transparent', border: 'none', textAlign: 'left', width: '100%' }}
                >
                  <Layers size={18} strokeWidth={1.5} />
                  <span className="sidebar-text">Service Groups</span>
                </button>

                <button
                  onClick={() => { setActiveTab('url-monitor'); setMobileSidebarOpen(false); }}
                  className={`tab-link ${activeTab === 'url-monitor' ? 'active' : ''}`}
                  style={{ background: 'transparent', border: 'none', textAlign: 'left', width: '100%' }}
                >
                  <Globe size={18} />
                  <span className="sidebar-text">URL Monitor</span>
                </button>

                <button
                  onClick={() => { setActiveTab('status_portal'); setMobileSidebarOpen(false); }}
                  className={`tab-link ${activeTab === 'status_portal' ? 'active' : ''}`}
                  style={{ background: 'transparent', border: 'none', textAlign: 'left', width: '100%' }}
                >
                  <ShieldCheck size={18} />
                  <span className="sidebar-text">Status Portal</span>
                </button>
              </div>
            )}
          </div>

          {/* Section 2: Settings & Administration */}
          <div className="nav-section-group">
            <button
              type="button"
              className="nav-section-header"
              onClick={() => toggleSection('settings')}
              aria-expanded={openSections['settings']}
            >
              <div className="nav-section-title-wrap">
                <span>Administration</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <span className="nav-section-badge">5</span>
                {openSections['settings'] ? (
                  <ChevronDown size={14} className="nav-section-chevron" />
                ) : (
                  <ChevronRight size={14} className="nav-section-chevron" />
                )}
              </div>
            </button>

            {openSections['settings'] && (
              <div className="nav-section-body animate-fade-in">
                <button
                  onClick={() => { setActiveTab('settings'); setMobileSidebarOpen(false); }}
                  className={`tab-link ${activeTab === 'settings' ? 'active' : ''}`}
                  style={{ background: 'transparent', border: 'none', textAlign: 'left', width: '100%' }}
                >
                  <SettingsIcon size={18} />
                  <span className="sidebar-text">Application Settings</span>
                </button>
                <button
                  onClick={() => { setActiveTab('sla'); setMobileSidebarOpen(false); }}
                  className={`tab-link ${activeTab === 'sla' ? 'active' : ''}`}
                  style={{ background: 'transparent', border: 'none', textAlign: 'left', width: '100%' }}
                >
                  <Target size={16} strokeWidth={1.5} />
                  <span className="sidebar-text">SLA &amp; SLI</span>
                </button>
                <button
                  onClick={() => { setActiveTab('users'); setMobileSidebarOpen(false); }}
                  className={`tab-link ${activeTab === 'users' ? 'active' : ''}`}
                  style={{ background: 'transparent', border: 'none', textAlign: 'left', width: '100%' }}
                >
                  <Users size={16} strokeWidth={1.5} />
                  <span className="sidebar-text">User management</span>
                </button>
                <button
                  onClick={() => { setActiveTab('alerts'); setMobileSidebarOpen(false); }}
                  className={`tab-link ${activeTab === 'alerts' ? 'active' : ''}`}
                  style={{ background: 'transparent', border: 'none', textAlign: 'left', width: '100%' }}
                >
                  <Bell size={16} strokeWidth={1.5} />
                  <span className="sidebar-text">Alert management</span>
                </button>
                <button
                  onClick={() => { setActiveTab('system'); setMobileSidebarOpen(false); }}
                  className={`tab-link ${activeTab === 'system' ? 'active' : ''}`}
                  style={{ background: 'transparent', border: 'none', textAlign: 'left', width: '100%' }}
                >
                  <Server size={16} strokeWidth={1.5} />
                  <span className="sidebar-text">System health</span>
                </button>
              </div>
            )}
          </div>

        </nav>

        {/* Live URL Monitor Status Footer Card */}
        <div
          style={{
            marginTop: 'auto',
            padding: '14px',
            borderRadius: '10px',
            backgroundColor: 'rgba(255, 255, 255, 0.02)',
            border: '1px solid var(--border-main)',
            display: 'flex',
            flexDirection: 'column',
            gap: '8px'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span
              style={{
                width: '8px',
                height: '8px',
                borderRadius: '50%',
                backgroundColor: wsConnected ? 'var(--color-success)' : 'var(--color-warning)',
                flexShrink: 0
              }}
            />
            <span className="sidebar-footer-text" style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
              {wsConnected ? 'Live stream connected' : 'Polling fallback active'}
            </span>
          </div>
          <div className="sidebar-gateway-meta" style={{ display: 'flex', flexDirection: 'column', gap: '2px', borderTop: '1px solid var(--border-main)', paddingTop: '8px' }}>
            <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>Monitored targets</span>
            <span className="tabular-nums" style={{ fontSize: '12px', fontFamily: 'var(--font-mono)', color: 'var(--text-primary)' }}>
              {upTargetsCount}/{urlTargets.length} operational
            </span>
          </div>
        </div>

        {/* User profile footer */}
        <div style={{
          marginTop: '12px',
          paddingTop: '12px',
          borderTop: '1px solid var(--border-main)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          fontSize: '11px',
          color: 'var(--text-secondary)'
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <div style={{
              width: '24px',
              height: '24px',
              borderRadius: '50%',
              background: 'var(--bg-panel)',
              border: '1px solid var(--border-main)',
              color: 'var(--text-primary)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontWeight: 500,
              fontSize: '11px',
              flexShrink: 0
            }}>
              {(authUsername || 'A').charAt(0).toUpperCase()}
            </div>
            <span className="sidebar-footer-text sidebar-text" style={{ fontWeight: 500, whiteSpace: 'nowrap' }}>{authUsername || 'Admin'}</span>
          </div>
          <button
            onClick={handleLogout}
            style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', fontWeight: 500, fontSize: '12px', padding: '4px 8px', borderRadius: '6px', transition: 'color 0.15s ease, background-color 0.15s ease', flexShrink: 0 }}
            onMouseEnter={(e) => { e.currentTarget.style.color = 'var(--color-error)'; e.currentTarget.style.backgroundColor = 'var(--bg-hover)'; }}
            onMouseLeave={(e) => { e.currentTarget.style.color = 'var(--text-muted)'; e.currentTarget.style.backgroundColor = 'transparent'; }}
          >
            <span className="sidebar-footer-text" style={{ whiteSpace: 'nowrap' }}>Sign out</span>
          </button>
        </div>
      </aside>

      {/* 2. Main Dashboard Content Frame */}
      <main className={`main-content-frame${sidebarCollapsed ? ' sidebar-collapsed' : ''}`}>
        {/* Main Header */}
        <header
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: '16px',
            borderBottom: '1px solid var(--border-main)',
            paddingBottom: '16px'
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div>
              <h2 style={{ fontSize: '22px', fontWeight: 700, textTransform: 'capitalize', color: 'var(--text-primary)' }}>
                {activeTab === 'service-groups'
                  ? 'Service Groups'
                  : activeTab === 'url-monitor'
                  ? 'URL Uptime Monitor'
                  : activeTab === 'status_portal'
                  ? 'Status Portal'
                  : activeTab === 'alerts'
                  ? 'Alert Management'
                  : activeTab === 'sla'
                  ? 'SLA & SLI Budgets'
                  : activeTab === 'users'
                  ? 'User Management & RBAC'
                  : activeTab === 'system'
                  ? 'System Health'
                  : 'Application Settings'}
              </h2>
              <p style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                {activeTab === 'service-groups'
                  ? 'Consolidated service health, weighted SLA, SLO budgets, and component monitoring'
                  : ['url-monitor', 'status_portal', 'system'].includes(activeTab)
                  ? 'Global Synthetic HTTP Uptime & Endpoint Scope'
                  : 'System Configuration, RBAC & Alert Management Scope'}
              </p>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
              {/* Fork & Use on GitHub Link */}
              <a
                href="https://github.com/PingsNest/PingsNest"
                target="_blank"
                rel="noopener noreferrer"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '4px 12px',
                  borderRadius: '8px',
                  backgroundColor: 'var(--bg-hover)',
                  border: '1px solid var(--border-main)',
                  color: 'var(--text-secondary)',
                  fontSize: '12px',
                  fontWeight: 500,
                  textDecoration: 'none',
                  transition: 'border-color 0.15s ease, color 0.15s ease'
                }}
                title="View PingsNest on GitHub"
              >
                <GitFork size={14} strokeWidth={1.5} />
                <span>GitHub</span>
              </a>

              {/* Quick Theme Selector Dropdown */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px' }}>
                <Palette size={14} color="var(--color-primary)" />
                <select
                  value={currentTheme}
                  onChange={(e) => setCurrentTheme(e.target.value)}
                  style={{
                    backgroundColor: 'var(--bg-input)',
                    border: '1px solid var(--border-main)',
                    borderRadius: '6px',
                    color: 'var(--text-primary)',
                    fontSize: '11px',
                    fontWeight: 600,
                    padding: '3px 8px',
                    cursor: 'pointer'
                  }}
                  title="Switch Visual Theme"
                >
                  <option value="cyberpunk">Cyberpunk Cyan</option>
                  <option value="dracula">Dracula Violet</option>
                  <option value="emerald">Emerald Matrix</option>
                  <option value="amber">Sunset Amber</option>
                  <option value="light">Nordic Light</option>
                  <option value="synthwave">Synthwave Neon</option>
                  <option value="tokyo-night">Tokyo Night</option>
                  <option value="solarized">Solarized Dark</option>
                  <option value="monokai">Monokai Gold</option>
                  <option value="sapphire">Midnight Sapphire</option>
                </select>
              </div>
            </div>
          </div>
        </header>

        {/* Welcome landing page — first-time visitors only */}
        {showWelcome && (
          <WelcomePage
            onEnter={(tab) => {
              localStorage.setItem('nova_visited', '1');
              setShowWelcome(false);
              const validTabs: TabType[] = ['alerts', 'sla', 'system', 'url-monitor', 'service-groups', 'settings', 'users', 'status_portal'];
              if (tab && validTabs.includes(tab as TabType)) {
                setActiveTab(tab as TabType);
              } else {
                setActiveTab('url-monitor');
              }
            }}
          />
        )}

        {/* Tab Body Content */}
        {!showWelcome && (
          <section style={{ flex: 1 }}>
            {activeTab === 'alerts' && <Settings initialSubTab="alerts" userRole={userRole} />}
            {activeTab === 'sla' && <Settings initialSubTab="sla" userRole={userRole} />}
            {activeTab === 'system' && <Settings initialSubTab="system" userRole={userRole} />}
            {activeTab === 'service-groups' && (
              <ServiceGroups
                token={token}
                userRole={userRole}
                onOpenMonitor={(targetId) => {
                  setFocusedTargetId(targetId);
                  setActiveTab('url-monitor');
                }}
              />
            )}
            {activeTab === 'url-monitor' && (
              <UrlMonitor
                token={token}
                onLogout={handleLogout}
                onOpenAlerts={() => setActiveTab('alerts')}
                initialTargetId={focusedTargetId}
              />
            )}
            {activeTab === 'status_portal' && <StatusPortal />}
            {activeTab === 'settings' && <Settings initialSubTab="themes" userRole={userRole} />}
            {activeTab === 'users' && <Settings initialSubTab="users" userRole={userRole} />}
          </section>
        )}

      </main>
    </div>
  );
}

function App() {
  return (
    <MonitorProvider>
      <MainAppShell />
    </MonitorProvider>
  );
}

export default App;
