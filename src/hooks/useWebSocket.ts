import { useEffect, useRef, useState } from 'react';

export interface WSMessage {
  type: 'connected' | 'alert' | 'url_target_ping';
  clientId?: string;
  alert?: any;
  target?: any;
}

export function useWebSocket(explicitToken?: string | null) {
  const [isConnected, setIsConnected] = useState(false);
  const [lastMessage, setLastMessage] = useState<WSMessage | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let isMounted = true;
    let retryDelay = 1000;
    const MAX_DELAY = 30000;

    const activeToken =
      explicitToken !== undefined
        ? explicitToken || ''
        : localStorage.getItem('nova_auth_token') || '';

    if (!activeToken) {
      setIsConnected(false);
      return;
    }

    function connect() {
      if (!isMounted) return;
      if (wsRef.current && (wsRef.current.readyState === WebSocket.CONNECTING || wsRef.current.readyState === WebSocket.OPEN)) {
        return;
      }

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      let wsUrl = `${protocol}//${window.location.host}/ws?token=${encodeURIComponent(activeToken)}`;

      // Fallback for standalone dev server running on port 5173 without proxy
      if (window.location.port === '5173') {
        const targetPort = import.meta.env.PROD ? '3000' : '3001';
        wsUrl = `${protocol}//${window.location.hostname}:${targetPort}/ws?token=${encodeURIComponent(activeToken)}`;
      }

      try {
        const ws = new WebSocket(wsUrl);
        wsRef.current = ws;

        ws.onopen = () => {
          if (!isMounted) return;
          retryDelay = 1000;
          setIsConnected(true);
        };

        ws.onmessage = (event) => {
          if (!isMounted) return;
          try {
            const parsed: WSMessage = JSON.parse(event.data);
            setLastMessage(parsed);
          } catch (err) {
            console.error('[WS Hook] Message parse error:', err);
          }
        };

        ws.onclose = () => {
          if (!isMounted) return;
          setIsConnected(false);
          wsRef.current = null;
          reconnectTimeoutRef.current = setTimeout(() => {
            if (isMounted) {
              retryDelay = Math.min(retryDelay * 2, MAX_DELAY);
              connect();
            }
          }, retryDelay);
        };

        ws.onerror = () => {
          try { ws.close(); } catch {}
        };
      } catch (e) {
        console.error('[WS Hook] Failed to initialize WebSocket:', e);
      }
    }

    connect();

    return () => {
      isMounted = false;
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
        reconnectTimeoutRef.current = null;
      }
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      setIsConnected(false);
    };
  }, [explicitToken]);

  return { isConnected, lastMessage };
}
