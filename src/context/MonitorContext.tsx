import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { useWebSocket, type WSMessage } from '../hooks/useWebSocket';

export interface UrlTargetSummary {
  id: string;
  name: string;
  url: string;
  method: string;
  status?: 'active' | 'paused';
  group?: string;
  isUp?: boolean | null;
  lastStatusCode?: number | null;
  lastLatency?: number | null;
  lastCheck?: string | null;
  certExpDays?: number;
  recentPings?: { isUp: boolean; latency: number; timestamp: string }[];
  showOnPublicStatus?: boolean;
}

export interface MonitorContextType {
  urlTargets: UrlTargetSummary[];
  selectedUrlTarget: UrlTargetSummary | null;
  setSelectedUrlTarget: (t: UrlTargetSummary | null) => void;
  fetchUrlTargets: () => Promise<void>;
  syncAuthToken: (token: string | null) => void;
  wsConnected: boolean;
  lastWsMessage: WSMessage | null;
}

const MonitorContext = createContext<MonitorContextType | undefined>(undefined);

export const MonitorProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [authToken, setAuthToken] = useState<string | null>(() => localStorage.getItem('nova_auth_token'));
  const { isConnected: wsConnected, lastMessage: lastWsMessage } = useWebSocket(authToken);
  const [urlTargets, setUrlTargets] = useState<UrlTargetSummary[]>([]);
  const [selectedUrlTarget, setSelectedUrlTarget] = useState<UrlTargetSummary | null>(null);

  const syncAuthToken = useCallback((nextToken: string | null) => {
    setAuthToken(prev => (prev === nextToken ? prev : nextToken));
    if (!nextToken) {
      setUrlTargets([]);
      setSelectedUrlTarget(null);
    }
  }, []);

  const fetchUrlTargets = useCallback(async () => {
    try {
      const token = authToken || localStorage.getItem('nova_auth_token');
      if (!token) return;
      const res = await fetch('/api/url-monitor/targets', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const data = await res.json();
        const list: UrlTargetSummary[] = (data.targets || []).map((t: any) => ({
          id: t.id,
          name: t.name,
          url: t.url,
          method: t.method || 'GET',
          status: t.status === 'paused' ? 'paused' : 'active',
          group: t.group,
          isUp: typeof t.isUp === 'boolean' ? t.isUp : null,
          lastStatusCode: typeof t.lastStatusCode === 'number' ? t.lastStatusCode : null,
          lastLatency: typeof t.lastLatency === 'number' ? t.lastLatency : null,
          lastCheck: t.lastCheck || null,
          certExpDays: t.certExpDays,
          recentPings: Array.isArray(t.recentPings) ? t.recentPings : [],
          showOnPublicStatus: t.showOnPublicStatus !== false,
        }));
        setUrlTargets(list);
        setSelectedUrlTarget(prev => (prev ? list.find(i => i.id === prev.id) || list[0] || null : list[0] || null));
      }
    } catch {}
  }, [authToken]);

  useEffect(() => {
    if (authToken) {
      fetchUrlTargets();
    }
  }, [authToken, fetchUrlTargets]);

  // Keep global target list synced with real-time WebSocket pings
  useEffect(() => {
    if (!lastWsMessage || lastWsMessage.type !== 'url_target_ping' || !lastWsMessage.target) return;
    const updated = lastWsMessage.target;
    setUrlTargets(prev => {
      const idx = prev.findIndex(t => t.id === updated.id);
      if (idx === -1) return prev;
      const next = [...prev];
      next[idx] = {
        ...next[idx],
        status: updated.status === 'paused' ? 'paused' : next[idx].status,
        isUp: typeof updated.isUp === 'boolean' ? updated.isUp : next[idx].isUp,
        lastStatusCode: typeof updated.lastStatusCode === 'number' ? updated.lastStatusCode : next[idx].lastStatusCode,
        lastLatency: typeof updated.lastLatency === 'number' ? updated.lastLatency : next[idx].lastLatency,
        lastCheck: updated.lastCheck || next[idx].lastCheck,
        certExpDays: typeof updated.certExpDays === 'number' ? updated.certExpDays : next[idx].certExpDays,
        recentPings: Array.isArray(updated.recentPings) ? updated.recentPings : next[idx].recentPings,
      };
      return next;
    });
  }, [lastWsMessage]);

  return (
    <MonitorContext.Provider
      value={{
        urlTargets,
        selectedUrlTarget,
        setSelectedUrlTarget,
        fetchUrlTargets,
        syncAuthToken,
        wsConnected,
        lastWsMessage,
      }}
    >
      {children}
    </MonitorContext.Provider>
  );
};

export const useMonitor = (): MonitorContextType => {
  const context = useContext(MonitorContext);
  if (!context) {
    throw new Error('useMonitor must be used within a MonitorProvider');
  }
  return context;
};
