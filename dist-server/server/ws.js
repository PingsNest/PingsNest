import { WebSocketServer, WebSocket } from 'ws';
import crypto from 'crypto';
import { Redis } from 'ioredis';
import { query } from './db.js';
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const MAX_PUBLIC_CLIENTS = 200;
// Redis Pub/Sub clients for multi-replica horizontal WebSocket fanout
let pubClient = null;
let subClient = null;
try {
    pubClient = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false });
    subClient = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false });
    // Prevent unhandled error event noise when Redis is offline
    pubClient.on('error', () => { });
    subClient.on('error', () => { });
    pubClient.connect().catch(() => { });
    subClient.connect().then(() => {
        subClient?.subscribe('ws:fanout:alert', 'ws:fanout:ping', 'ws:fanout:public_ping', (err) => {
            if (!err)
                console.log('[WS Redis Pub/Sub] Subscribed to multi-pod fanout channels.');
        });
        subClient?.on('message', (channel, messageStr) => {
            try {
                const payload = JSON.parse(messageStr);
                broadcastLocal(channel, payload);
            }
            catch { }
        });
    }).catch(() => { });
}
catch {
    console.warn('[WS Redis Pub/Sub] Redis Pub/Sub initialization skipped — running in single-pod mode.');
}
const clients = new Map();
const publicClients = new Map();
/** Strips all private fields before sending a monitor update over /ws/public. */
export function sanitizePublicTargetPayload(target) {
    return {
        id: String(target?.id || ''),
        name: String(target?.name || ''),
        method: typeof target?.method === 'string' ? target.method : 'GET',
        status: target?.status === 'paused' ? 'paused' : 'active',
        isUp: typeof target?.isUp === 'boolean' ? target.isUp : null,
        lastLatency: typeof target?.lastLatency === 'number' ? target.lastLatency : null,
        lastCheck: typeof target?.lastCheck === 'string' ? target.lastCheck : null,
        recentPings: Array.isArray(target?.recentPings)
            ? target.recentPings.slice(-50).map((p) => ({
                isUp: Boolean(p?.isUp),
                latency: typeof p?.latency === 'number' ? p.latency : 0,
                timestamp: typeof p?.timestamp === 'string' ? p.timestamp : '',
            }))
            : [],
    };
}
// ─── Initialise & attach to existing HTTP server ──────────────────────────────
export function initWebSocketServer(httpServer) {
    // Authenticated internal control-plane WebSocket (/ws)
    const wss = new WebSocketServer({
        noServer: true,
        maxPayload: 64 * 1024, // 64 KB frame limit
    });
    // Read-only, sanitized public status-page WebSocket (/ws/public)
    const publicWss = new WebSocketServer({
        noServer: true,
        maxPayload: 4 * 1024,
    });
    httpServer.on('upgrade', async (req, socket, head) => {
        let pathname = '';
        try {
            const parsed = new URL(req.url || '', 'http://localhost');
            pathname = parsed.pathname;
        }
        catch {
            socket.destroy();
            return;
        }
        if (pathname === '/ws') {
            wss.handleUpgrade(req, socket, head, (ws) => {
                wss.emit('connection', ws, req);
            });
        }
        else if (pathname === '/ws/public') {
            if (publicClients.size >= MAX_PUBLIC_CLIENTS) {
                socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
                socket.destroy();
                return;
            }
            publicWss.handleUpgrade(req, socket, head, (ws) => {
                publicWss.emit('connection', ws, req);
            });
        }
        else {
            socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
            socket.destroy();
        }
    });
    wss.on('connection', async (ws, req) => {
        // Authenticate WebSocket connection via Bearer header or ?token= (browser WS API cannot set custom headers)
        let token = '';
        const authHeader = req.headers.authorization;
        if (authHeader?.startsWith('Bearer ')) {
            token = authHeader.slice(7).trim();
        }
        else if (req.url) {
            try {
                const url = new URL(req.url, 'http://localhost');
                token = (url.searchParams.get('token') || '').trim();
            }
            catch { }
        }
        if (!token) {
            ws.close(4401, 'Unauthorized: missing session token');
            return;
        }
        let username = '';
        try {
            const { rows } = await query(`SELECT username FROM sessions WHERE token = $1 AND "expiresAt" > NOW()`, [token]);
            if (rows.length === 0) {
                ws.close(4401, 'Unauthorized: invalid or expired session token');
                return;
            }
            username = rows[0].username;
        }
        catch {
            ws.close(1011, 'Authentication check failed');
            return;
        }
        const id = crypto.randomUUID();
        const client = { id, ws, username };
        clients.set(id, client);
        console.log(`[WS] Client connected: ${id} (${username}, total: ${clients.size})`);
        safeSend(ws, { type: 'connected', clientId: id });
        ws.on('close', () => {
            clients.delete(id);
            console.log(`[WS] Client disconnected: ${id} (total: ${clients.size})`);
        });
        ws.on('error', (err) => {
            console.error(`[WS] Client error (${id}):`, err.message);
            clients.delete(id);
        });
    });
    publicWss.on('connection', (ws) => {
        const id = crypto.randomUUID();
        publicClients.set(id, ws);
        safeSend(ws, { type: 'connected', scope: 'public' });
        // Read-only stream: ignore any client frames
        ws.on('message', () => {
            // No client commands accepted on /ws/public
        });
        ws.on('close', () => {
            publicClients.delete(id);
        });
        ws.on('error', () => {
            publicClients.delete(id);
        });
    });
    // Heartbeat ping every 30s to keep connections alive through proxies
    setInterval(() => {
        for (const [id, client] of clients) {
            if (client.ws.readyState === WebSocket.OPEN) {
                client.ws.ping();
            }
            else {
                clients.delete(id);
            }
        }
        for (const [id, ws] of publicClients) {
            if (ws.readyState === WebSocket.OPEN) {
                ws.ping();
            }
            else {
                publicClients.delete(id);
            }
        }
    }, 30_000);
    console.log('[WS] WebSocket server ready at /ws (authenticated) and /ws/public (read-only sanitized)');
    return wss;
}
// ─── Local Broadcast Helper ───────────────────────────────────────────────────
function broadcastLocal(channel, payload) {
    if (channel === 'ws:fanout:alert') {
        if (clients.size === 0)
            return;
        const msg = JSON.stringify({ type: 'alert', alert: payload.alert });
        for (const client of clients.values())
            safeSend(client.ws, msg);
    }
    else if (channel === 'ws:fanout:ping') {
        if (clients.size === 0)
            return;
        const msg = JSON.stringify({ type: 'url_target_ping', target: payload.target });
        for (const client of clients.values())
            safeSend(client.ws, msg);
    }
    else if (channel === 'ws:fanout:public_ping') {
        if (publicClients.size === 0)
            return;
        const msg = JSON.stringify({ type: 'url_target_ping', target: sanitizePublicTargetPayload(payload.target) });
        for (const ws of publicClients.values())
            safeSend(ws, msg);
    }
}
function publishToFanout(channel, payload) {
    broadcastLocal(channel, payload);
    if (pubClient && pubClient.status === 'ready') {
        pubClient.publish(channel, JSON.stringify(payload)).catch(() => { });
    }
}
// ─── Exported Broadcast API ───────────────────────────────────────────────────
/** Broadcast an alert firing to all authenticated clients across all pod replicas */
export function broadcastAlert(alert) {
    publishToFanout('ws:fanout:alert', { alert });
}
/** Broadcast a URL target ping update to all authenticated clients across all pod replicas */
export function broadcastUrlTargetPing(target) {
    publishToFanout('ws:fanout:ping', { target });
}
/** Broadcast a sanitized public-visible target ping to /ws/public subscribers */
export function broadcastPublicTargetPing(target) {
    publishToFanout('ws:fanout:public_ping', { target: sanitizePublicTargetPayload(target) });
}
export function getClientCount() { return clients.size; }
export function getPublicClientCount() { return publicClients.size; }
function safeSend(ws, data) {
    try {
        if (ws.readyState === WebSocket.OPEN) {
            ws.send(typeof data === 'string' ? data : JSON.stringify(data));
        }
    }
    catch { /* ignore send errors */ }
}
