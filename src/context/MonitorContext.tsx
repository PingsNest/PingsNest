import React, { createContext, useContext, useState, useEffect } from 'react';
import { useWebSocket } from '../hooks/useWebSocket';

export interface UrlTargetSummary {
  id: string;
  name: string;
  url: string;
  method: string;
  group?: string;
  isUp?: boolean;
  lastStatusCode?: number;
  lastLatency?: number;
  lastCheck?: string;
  certExpDays?: number;
  recentPings?: { isUp: boolean; latency: number; timestamp: string }[];
  showOnPublicStatus?: boolean;
}

export interface MonitorContextType {
  urlTargets: UrlTargetSummary[];
  selectedUrlTarget: UrlTargetSummary | null;
  setSelectedUrlTarget: (t: UrlTargetSummary | null) => void;
  fetchUrlTargets: () => Promise<void>;
  wsConnected: boolean;
}

const MonitorContext = createContext<MonitorContextType | undefined>(undefined);

export const MonitorProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { isConnected: wsConnected } = useWebSocket();
  const [urlTargets, setUrlTargets] = useState<UrlTargetSummary[]>([]);
  const [selectedUrlTarget, setSelectedUrlTarget] = useState<UrlTargetSummary | null>(null);

  const fetchUrlTargets = async () => {
    try {
      const token = localStorage.getItem('nova_auth_token');
      const res = await fetch('/api/url-monitor/targets', {
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      });
      if (res.ok) {
        const data = await res.json();
        const list: UrlTargetSummary[] = (data.targets || []).map((t: any) => ({
          id: t.id,
          name: t.name,
          url: t.url,
          method: t.method || 'GET',
          group: t.group,
          isUp: t.isUp !== false,
          lastStatusCode: t.lastStatusCode || 200,
          lastLatency: t.lastLatency || 0,
          lastCheck: t.lastCheck,
          certExpDays: t.certExpDays,
          recentPings: Array.isArray(t.recentPings) ? t.recentPings : [],
          showOnPublicStatus: t.showOnPublicStatus !== false
        }));
        setUrlTargets(list);
        if (list.length > 0 && !selectedUrlTarget) {
          setSelectedUrlTarget(list[0]);
        }
      }
    } catch {}
  };

  useEffect(() => {
    fetchUrlTargets();
  }, []);

  return (
    <MonitorContext.Provider
      value={{
        urlTargets,
        selectedUrlTarget,
        setSelectedUrlTarget,
        fetchUrlTargets,
        wsConnected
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
