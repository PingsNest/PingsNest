import { useEffect, useRef, useState } from 'react';

export interface WSMessage {
  type: 'connected' | 'alert' | 'url_target_ping';
  clientId?: string;
  alert?: any;
  target?: any;
}

export function useWebSocket() {
  const [isConnected, setIsConnected] = useState(false);
  const [lastMessage, setLastMessage] = useState<WSMessage | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimeoutRef = useRef<any>(null);

  useEffect(() => {
    let isMounted = true;

    function connect() {
      if (wsRef.current && (wsRef.current.readyState === WebSocket.CONNECTING || wsRef.current.readyState === WebSocket.OPEN)) {
        return;
      }

      const token = localStorage.getItem('nova_auth_token') || '';
      if (!token) {
        return;
      }

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      let wsUrl = `${protocol}//${window.location.host}/ws?token=${encodeURIComponent(token)}`;

      // Fallback for standalone dev server running on port 5173 without proxy
      if (window.location.port === '5173') {
        const targetPort = import.meta.env.PROD ? '3000' : '3001';
        wsUrl = `${protocol}//${window.location.hostname}:${targetPort}/ws?token=${encodeURIComponent(token)}`;
      }

      try {
        const ws = new WebSocket(wsUrl);
        wsRef.current = ws;

        ws.onopen = () => {
          if (!isMounted) return;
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
            if (isMounted) connect();
          }, 3000);
        };

        ws.onerror = () => {
          ws.close();
        };
      } catch (e) {
        console.error('[WS Hook] Failed to initialize WebSocket:', e);
      }
    }

    connect();

    return () => {
      isMounted = false;
      if (reconnectTimeoutRef.current) clearTimeout(reconnectTimeoutRef.current);
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, []);

  return { isConnected, lastMessage };
}
