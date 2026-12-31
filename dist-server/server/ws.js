import { WebSocketServer, WebSocket } from 'ws';
import crypto from 'crypto';
import { Redis } from 'ioredis';
import { query } from './db.js';
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
// Redis Pub/Sub clients for multi-replica horizontal WebSocket fanout
let pubClient = null;
let subClient = null;
try {
    pubClient = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false });
    subClient = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false });
    pubClient.connect().catch(() => { });
    subClient.connect().then(() => {
        subClient?.subscribe('ws:fanout:alert', 'ws:fanout:ping', (err) => {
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
// ─── Initialise & attach to existing HTTP server ──────────────────────────────
export function initWebSocketServer(httpServer) {
    const wss = new WebSocketServer({
        server: httpServer,
        path: '/ws',
        maxPayload: 64 * 1024, // 64 KB frame limit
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
    }, 30_000);
    console.log('[WS] WebSocket server ready at ws://…/ws (authenticated)');
    return wss;
}
// ─── Local Broadcast Helper ───────────────────────────────────────────────────
function broadcastLocal(channel, payload) {
    if (clients.size === 0)
        return;
    if (channel === 'ws:fanout:alert') {
        const msg = JSON.stringify({ type: 'alert', alert: payload.alert });
        for (const client of clients.values())
            safeSend(client.ws, msg);
    }
    else if (channel === 'ws:fanout:ping') {
        const msg = JSON.stringify({ type: 'url_target_ping', target: payload.target });
        for (const client of clients.values())
            safeSend(client.ws, msg);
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
export function getClientCount() { return clients.size; }
function safeSend(ws, data) {
    try {
        if (ws.readyState === WebSocket.OPEN) {
            ws.send(typeof data === 'string' ? data : JSON.stringify(data));
        }
    }
    catch { /* ignore send errors */ }
}
