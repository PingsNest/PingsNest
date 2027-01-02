import express from 'express';
import compression from 'compression';
import cors from 'cors';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import tls from 'tls';
import PDFDocument from 'pdfkit';
import crypto from 'crypto';
import { cacheGet, cacheSet, cacheDel, cacheDelPattern, getRedisStats } from './cache.js';
import { query, initDb } from './db.js';
import { dispatchUrlMonitorAlert, loadSMTPConfig, saveSMTPConfig, sendEmailViaSMTP, loadWebhookChannelsConfig, saveWebhookChannelsConfig, logAlertDispatch, getAlertDispatchHistory, maskDestination, resolvePagerDutyTarget, } from './notifications.js';
import { ALLOWED_HEALTH_MODES, calculateServiceGroupHealth, listServiceGroupsWithSummary, getServiceGroupById, getServiceGroupMembers, createServiceGroup, updateServiceGroup, replaceServiceGroupTargets, addTargetsToServiceGroup, getServiceGroupSla, getServiceGroupSlo, getServiceGroupIncidents, getPublicServiceGroups, filterPublicTargets, computeWeightedPortfolioSla, getLatencyPercentiles, } from './serviceGroups.js';
import { checkSslAlertThreshold, parseSanDomains, timedHttpProbe, } from './diagnostics.js';
import { getSlaSettings, saveSlaSettings, validateSlaSettingsInput, generateSlaReport, isValidIsoDate, } from './slaSettings.js';
import { initWebSocketServer, broadcastUrlTargetPing, broadcastPublicTargetPing, getClientCount } from './ws.js';
import { metricsRegistry } from './metrics.js';
import { securityHeadersMiddleware } from './middleware/securityHeaders.js';
import { rateLimiterMiddleware } from './middleware/rateLimiter.js';
import { requireAuth, requireOperator, requireAdmin } from './middleware/auth.js';
import { hashPassword, verifyPassword, dummyPasswordVerify, escapeHtml, escapeRegExp, sanitizeLogValue, MASKED_SECRET, isMaskedOrEmpty, validateOutboundUrl, safeFetch, readBodyWithLimit, sanitizeCustomHeaders, validateLogoUrl, checkLoginRateLimit, recordLoginFailure, clearLoginFailures, redactConnectionUri } from './security.js';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();
const PORT = process.env.PORT || 3001;
// â”€â”€â”€ Middleware â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
app.use(securityHeadersMiddleware);
app.use(compression()); // gzip/brotli â€” reduces payload sizes 3â€“10Ã— on log/metric endpoints
app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : false);
const allowedOrigins = (process.env.CORS_ALLOWED_ORIGINS || 'http://localhost:5173,http://localhost:3000,http://localhost:3001')
    .split(',').map(o => o.trim()).filter(Boolean);
app.use(cors({
    origin: (origin, callback) => {
        if (!origin || allowedOrigins.includes(origin))
            return callback(null, true);
        return callback(null, false);
    },
    credentials: true
}));
app.use(express.json({ limit: '2mb' }));
app.use(rateLimiterMiddleware({ windowMs: 60 * 1000, max: 200 }));
// Prometheus HTTP Request Metrics Tracking Middleware
app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
        const duration = (Date.now() - start) / 1000;
        metricsRegistry.incCounter('http_requests_total', { method: req.method, status: String(res.statusCode) });
        metricsRegistry.observeHistogram('http_request_duration_seconds', { method: req.method, route: req.path }, duration);
    });
    next();
});
// â”€â”€â”€ SRE Observability & Health Endpoints â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Prometheus metrics scraping endpoint
app.get('/metrics', (_req, res) => {
    metricsRegistry.setGauge('active_websocket_connections', {}, getClientCount());
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.send(metricsRegistry.toPrometheusFormat());
});
// Deep Readiness & Health Check
app.get('/health', async (_req, res) => {
    let dbStatus = 'ok';
    let redisStatus = 'ok';
    try {
        await query('SELECT 1');
    }
    catch {
        dbStatus = 'error';
    }
    try {
        const redisStats = await getRedisStats();
        if (!redisStats.connected) {
            redisStatus = 'degraded';
        }
    }
    catch {
        redisStatus = 'error';
    }
    const isHealthy = dbStatus === 'ok';
    const statusCode = isHealthy ? 200 : 503;
    res.status(statusCode).json({
        status: isHealthy ? 'healthy' : 'unhealthy',
        timestamp: new Date().toISOString(),
        uptimeSeconds: Math.floor(process.uptime()),
        components: {
            database: dbStatus,
            redis: redisStatus
        }
    });
});
import { getSlaFromRollups, startSlaRollupJobs } from './slaRollup.js';
// Serve built React SPA in production
const distPath = fs.existsSync(path.join(__dirname, '../../dist'))
    ? path.join(__dirname, '../../dist')
    : path.join(__dirname, '../dist');
if (fs.existsSync(distPath)) {
    app.use(express.static(distPath));
}
// â”€â”€â”€ Cache TTL constants (seconds) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
const TTL = { AUDIT_LOGS: 30 };
// ─── Webhook Channels Config Endpoints ──────────────────────────────────────
app.get('/api/webhooks/config', requireAuth, requireAdmin, async (_req, res) => {
    try {
        const config = await loadWebhookChannelsConfig();
        res.json(config);
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.post('/api/webhooks/config', requireAuth, requireAdmin, async (req, res) => {
    try {
        const { slackUrl, teamsUrl, pagerdutyUrl, customUrl } = req.body;
        for (const [label, candidate] of [
            ['slackUrl', slackUrl],
            ['teamsUrl', teamsUrl],
            ['pagerdutyUrl', pagerdutyUrl],
            ['customUrl', customUrl],
        ]) {
            if (candidate !== undefined && candidate !== null && typeof candidate !== 'string') {
                return res.status(400).json({ error: `Invalid ${label}: must be a string` });
            }
        }
        for (const [label, candidate] of [['slackUrl', slackUrl], ['teamsUrl', teamsUrl], ['customUrl', customUrl]]) {
            if (candidate && candidate.trim()) {
                const c = await validateOutboundUrl(candidate.trim());
                if (!c.ok)
                    return res.status(400).json({ error: `Invalid ${label}: ${c.error}` });
            }
        }
        if (pagerdutyUrl && pagerdutyUrl.trim()) {
            let pdTarget;
            try {
                pdTarget = resolvePagerDutyTarget(pagerdutyUrl);
            }
            catch (pdErr) {
                return res.status(400).json({ error: pdErr.message });
            }
            if (pagerdutyUrl.trim().startsWith('http')) {
                const c = await validateOutboundUrl(pdTarget.targetUrl);
                if (!c.ok)
                    return res.status(400).json({ error: `Invalid pagerdutyUrl: ${c.error}` });
            }
        }
        await saveWebhookChannelsConfig({
            slackUrl: (slackUrl || '').trim(),
            teamsUrl: (teamsUrl || '').trim(),
            pagerdutyUrl: (pagerdutyUrl || '').trim(),
            customUrl: (customUrl || '').trim(),
        });
        res.json({ success: true, message: 'Webhook destination channels updated cleanly.' });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.post('/api/webhooks/test', requireAuth, requireAdmin, async (req, res) => {
    const { type, url } = req.body;
    if (typeof url !== 'string' || !url.trim()) {
        return res.status(400).json({ error: 'Webhook endpoint URL or PagerDuty routing key is required.' });
    }
    const rawUrl = url.trim();
    const normalizedType = typeof type === 'string' ? type.toLowerCase() : 'custom';
    const channelName = normalizedType.toUpperCase();
    let targetUrl = rawUrl;
    let payload = {};
    const timestamp = new Date().toISOString();
    try {
        if (normalizedType === 'slack') {
            payload = {
                text: '[PingsNest Verification] Test webhook notification received.',
                attachments: [
                    {
                        color: '#22c55e',
                        title: 'PingsNest Webhook Channel Verified',
                        text: `Your Slack webhook endpoint is active. (${timestamp})`,
                    },
                ],
            };
        }
        else if (normalizedType === 'msteams' || normalizedType === 'teams') {
            payload = {
                type: 'message',
                attachments: [
                    {
                        contentType: 'application/vnd.microsoft.card.adaptive',
                        content: {
                            $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
                            type: 'AdaptiveCard',
                            version: '1.4',
                            body: [
                                { type: 'TextBlock', size: 'Medium', weight: 'Bolder', text: 'PingsNest Webhook Channel Verified' },
                                { type: 'TextBlock', text: 'Your Microsoft Teams webhook endpoint is active.', wrap: true },
                                {
                                    type: 'FactSet',
                                    facts: [
                                        { title: 'Channel', value: 'Microsoft Teams' },
                                        { title: 'Timestamp', value: timestamp },
                                    ],
                                },
                            ],
                        },
                    },
                ],
            };
        }
        else if (normalizedType === 'pagerduty') {
            let pd;
            try {
                pd = resolvePagerDutyTarget(rawUrl);
            }
            catch (pdErr) {
                return res.status(400).json({ error: pdErr.message });
            }
            targetUrl = pd.targetUrl;
            payload = {
                routing_key: pd.routingKey,
                event_action: 'trigger',
                dedup_key: 'pingsnest-webhook-test',
                payload: {
                    summary: '[PingsNest Verification] PagerDuty Events v2 integration verified',
                    source: 'pingsnest-url-monitor',
                    severity: 'info',
                    timestamp,
                },
            };
        }
        else {
            payload = {
                event: 'url_monitor.test',
                severity: 'info',
                title: 'PingsNest Webhook Channel Verified',
                message: 'Your custom HTTP webhook endpoint received the test payload.',
                source: 'pingsnest-url-monitor',
                timestamp,
            };
        }
        const whCheck = await validateOutboundUrl(targetUrl);
        if (!whCheck.ok)
            return res.status(400).json({ error: whCheck.error });
        const response = await safeFetch(targetUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(8000),
        });
        let responseText = '';
        try {
            responseText = await response.text();
        }
        catch { }
        const errorDetail = responseText ? `: ${responseText.substring(0, 200)}` : '';
        await logAlertDispatch({
            module: `Webhook (${channelName})`,
            severity: response.ok ? 'INFO' : 'WARNING',
            destination: `${channelName}: ${maskDestination(targetUrl)}`,
            title: `${channelName} Webhook Test`,
            message: response.ok ? 'Webhook test payload delivered successfully' : `HTTP ${response.status}${errorDetail}`,
            status: response.ok ? 'DELIVERED' : 'FAILED',
            httpStatus: response.status,
        });
        if (response.ok) {
            res.json({ success: true, message: `${channelName} webhook test payload sent successfully.` });
        }
        else {
            res.status(400).json({ error: `Webhook endpoint returned HTTP ${response.status}${errorDetail}` });
        }
    }
    catch (err) {
        await logAlertDispatch({
            module: `Webhook (${channelName})`,
            severity: 'CRITICAL',
            destination: `${channelName}: ${maskDestination(targetUrl)}`,
            title: 'Webhook Test Dispatch Failed',
            message: err?.message || 'Failed delivering test webhook payload',
            status: 'FAILED',
            httpStatus: 0,
        });
        res.status(500).json({ error: err?.message || 'Failed delivering test webhook payload' });
    }
});
// ─── SLA / SLI Settings & Multi-Period Budget Endpoints ─────────────────────
app.get('/api/sla/settings', requireAuth, async (_req, res) => {
    try {
        const settings = await getSlaSettings();
        res.json({ settings });
    }
    catch (err) {
        res.status(500).json({ error: err.message || 'Failed to load SLA/SLI settings' });
    }
});
app.post('/api/sla/settings', requireAuth, requireAdmin, async (req, res) => {
    const check = validateSlaSettingsInput(req.body || {});
    if (!check.ok) {
        return res.status(400).json({ error: check.error });
    }
    try {
        const saved = await saveSlaSettings(check.value);
        await cacheDelPattern('sg_sla:*');
        await cacheDelPattern('url_sla:*');
        res.json({ success: true, settings: saved });
    }
    catch (err) {
        res.status(500).json({ error: err.message || 'Failed to save SLA/SLI settings' });
    }
});
app.get('/api/sla/report', requireAuth, async (req, res) => {
    const rawScope = typeof req.query.scope === 'string' ? req.query.scope : 'global';
    const scope = rawScope === 'service_group' || rawScope === 'target' ? rawScope : 'global';
    const id = typeof req.query.id === 'string' && req.query.id.trim() ? req.query.id.trim() : undefined;
    let scanStartDateOverride = undefined;
    if (req.query.startDate !== undefined) {
        const raw = String(req.query.startDate).trim();
        if (raw === '') {
            scanStartDateOverride = null;
        }
        else if (!isValidIsoDate(raw)) {
            return res.status(400).json({ error: 'startDate must be a valid YYYY-MM-DD date.' });
        }
        else {
            scanStartDateOverride = raw;
        }
    }
    let slaTargetOverride;
    if (req.query.slaTarget !== undefined && String(req.query.slaTarget).trim() !== '') {
        const n = Number(req.query.slaTarget);
        if (!Number.isFinite(n) || n <= 0 || n > 100) {
            return res.status(400).json({ error: 'slaTarget must be between 0 and 100.' });
        }
        slaTargetOverride = n;
    }
    let sliTargetOverride;
    if (req.query.sliTarget !== undefined && String(req.query.sliTarget).trim() !== '') {
        const n = Number(req.query.sliTarget);
        if (!Number.isFinite(n) || n <= 0 || n > 100) {
            return res.status(400).json({ error: 'sliTarget must be between 0 and 100.' });
        }
        sliTargetOverride = n;
    }
    try {
        const report = await generateSlaReport({
            scope,
            id,
            scanStartDateOverride,
            slaTargetOverride,
            sliTargetOverride,
        });
        res.json({ report });
    }
    catch (err) {
        res.status(500).json({ error: err.message || 'Failed to generate SLA/SLI report' });
    }
});
// ─── Generic SMTP Config Endpoints ──────────────────────────────────────────
app.get('/api/alerts/dispatch-history', requireAuth, requireAdmin, async (req, res) => {
    try {
        const limit = Math.min(200, Math.max(1, Number.parseInt(String(req.query.limit || '50'), 10) || 50));
        const history = await getAlertDispatchHistory(limit);
        res.json({ history });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.get('/api/smtp/config', requireAuth, requireAdmin, async (_req, res) => {
    try {
        const config = await loadSMTPConfig();
        res.json({ ...config, password: config.password ? MASKED_SECRET : '', hasPassword: !!config.password });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.post('/api/smtp/config', requireAuth, requireAdmin, async (req, res) => {
    try {
        const { isEnabled, host, port, username, password, security, fromEmail, recipientEmails } = req.body;
        const parsedPort = port === undefined || port === null || port === '' ? 587 : Number.parseInt(String(port), 10);
        if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
            return res.status(400).json({ error: 'SMTP port must be an integer between 1 and 65535.' });
        }
        const allowedSecurity = ['none', 'tls', 'ssl'];
        const normalizedSecurity = security || 'tls';
        if (!allowedSecurity.includes(normalizedSecurity)) {
            return res.status(400).json({ error: 'Invalid SMTP security mode. Use none, tls, or ssl.' });
        }
        const existingSmtp = await loadSMTPConfig();
        const resolvedPassword = isMaskedOrEmpty(password) ? (existingSmtp.password || '') : String(password);
        await saveSMTPConfig({
            isEnabled: !!isEnabled,
            host: String(host || '').trim(),
            port: parsedPort,
            username: String(username || '').trim(),
            password: resolvedPassword,
            security: normalizedSecurity,
            fromEmail: String(fromEmail || '').trim(),
            recipientEmails: String(recipientEmails || '').trim(),
        });
        res.json({ success: true, message: 'SMTP mail server configuration saved cleanly.' });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.post('/api/smtp/test', requireAuth, requireAdmin, async (req, res) => {
    try {
        const rawCfg = req.body || {};
        const existingSmtp = await loadSMTPConfig();
        const hasOverrideHost = typeof rawCfg.host === 'string' && rawCfg.host.trim().length > 0;
        const testCfg = hasOverrideHost
            ? {
                isEnabled: true,
                host: rawCfg.host.trim(),
                port: rawCfg.port === undefined || rawCfg.port === null || rawCfg.port === '' ? 587 : Number.parseInt(String(rawCfg.port), 10),
                username: String(rawCfg.username || '').trim(),
                password: isMaskedOrEmpty(rawCfg.password) ? (existingSmtp.password || '') : String(rawCfg.password),
                security: (['none', 'tls', 'ssl'].includes(rawCfg.security) ? rawCfg.security : 'tls'),
                fromEmail: String(rawCfg.fromEmail || '').trim(),
                recipientEmails: String(rawCfg.recipientEmails || '').trim(),
            }
            : existingSmtp;
        const result = await sendEmailViaSMTP('[TEST ALERT] PingsNest SMTP Server Verification', `
        <div style="font-family: Arial, sans-serif; background-color: #0f172a; color: #f8fafc; padding: 24px; border-radius: 12px;">
          <h2 style="color: #38bdf8; margin-top: 0;">SMTP Mail Dispatcher Verified</h2>
          <p style="font-size: 14px; color: #cbd5e1;">
            Your SMTP integration is active and operating cleanly.
          </p>
          <div style="background: rgba(255,255,255,0.05); padding: 14px; border-radius: 8px; font-family: monospace; font-size: 12px; margin: 16px 0;">
            <strong>Test Timestamp:</strong> ${new Date().toISOString()}<br/>
            <strong>SMTP Host:</strong> ${escapeHtml(testCfg.host || 'Default')}:${escapeHtml(testCfg.port || 587)}<br/>
            <strong>From Email:</strong> ${escapeHtml(testCfg.fromEmail || 'Default')}<br/>
            <strong>Recipients:</strong> ${escapeHtml(testCfg.recipientEmails || 'Default')}
          </div>
          <p style="font-size: 12px; color: #94a3b8;">
            PingsNest will automatically route URL outage and recovery alerts to these recipients.
          </p>
        </div>
      `, testCfg);
        await logAlertDispatch({
            module: 'SMTP',
            severity: 'INFO',
            destination: `SMTP: ${testCfg.recipientEmails || 'Recipients'}`,
            title: 'SMTP Test Verification',
            message: `Test email dispatched successfully (MessageId: ${result.messageId || 'OK'})`,
            status: 'DELIVERED',
        });
        res.json({ success: true, message: `SMTP test email sent successfully! MessageId: ${result.messageId || 'OK'}` });
    }
    catch (err) {
        await logAlertDispatch({
            module: 'SMTP',
            severity: 'CRITICAL',
            destination: 'SMTP',
            title: 'SMTP Test Dispatch Failed',
            message: err?.message || 'Failed sending SMTP test email',
            status: 'FAILED',
        });
        res.status(500).json({ error: err?.message || 'Failed sending SMTP test email' });
    }
});
// ─── URL Monitor Targets ────────────────────────────────────────────────────
const TARGETS_PATH = fs.existsSync('/app/credentials')
    ? '/app/credentials/url_targets.json'
    : path.join(process.cwd(), 'url_targets.json');
// Helper: Check if status code matches ignored status codes/ranges (e.g. "300, 301, 300-399")
function isStatusCodeIgnored(code, ignoredStr) {
    if (!ignoredStr || !ignoredStr.trim())
        return false;
    const parts = ignoredStr.split(/[,;\s]+/).map(p => p.trim()).filter(Boolean);
    for (const part of parts) {
        if (part.includes('-')) {
            const [minStr, maxStr] = part.split('-').map(s => s.trim());
            const min = Number(minStr);
            const max = Number(maxStr);
            if (!isNaN(min) && !isNaN(max) && code >= min && code <= max) {
                return true;
            }
        }
        else {
            const num = Number(part);
            if (!isNaN(num) && code === num) {
                return true;
            }
        }
    }
    return false;
}
// â”€â”€â”€ In-memory target cache (8s TTL) â€” avoids hammering DB on every poll tick â”€â”€
let _targetsCacheData = null;
let _targetsCacheAt = 0;
const TARGETS_CACHE_TTL_MS = 8000;
function invalidateTargetsCache() {
    _targetsCacheData = null;
    _targetsCacheAt = 0;
}
// Helper: Load all targets from DB (with short-lived in-memory cache)
async function loadTargets(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && _targetsCacheData && (now - _targetsCacheAt) < TARGETS_CACHE_TTL_MS) {
        return _targetsCacheData;
    }
    try {
        const { rows } = await query('SELECT * FROM targets');
        const mapped = rows.map(r => ({
            id: r.id, name: r.name, url: r.url, interval: r.interval, method: r.method,
            headers: r.headers || undefined, body: r.body || undefined, bodyEncoding: r.bodyEncoding || undefined,
            status: r.status, timeout: r.timeout, retries: r.retries, retryInterval: r.retryInterval,
            group: r.groupName || undefined, certExpiryDate: r.certExpiryDate || undefined,
            certExpDays: typeof r.certExpDays === 'number' ? r.certExpDays : undefined,
            certIssuer: r.certIssuer || undefined,
            tlsVersion: r.tlsVersion || undefined,
            cipherSuite: r.cipherSuite || undefined,
            certSanDomains: Array.isArray(r.certSanDomains) ? r.certSanDomains : [],
            lastSslAlertDays: typeof r.lastSslAlertDays === 'number' ? r.lastSslAlertDays : null,
            dnsLatency: typeof r.dnsLatency === 'number' ? r.dnsLatency : undefined,
            tcpLatency: typeof r.tcpLatency === 'number' ? r.tcpLatency : undefined,
            tlsLatency: typeof r.tlsLatency === 'number' ? r.tlsLatency : undefined,
            ttfbLatency: typeof r.ttfbLatency === 'number' ? r.ttfbLatency : undefined,
            lastCheck: r.lastCheck || undefined, lastStatusCode: typeof r.lastStatusCode === 'number' ? r.lastStatusCode : undefined,
            lastStatusText: r.lastStatusText || undefined, lastLatency: typeof r.lastLatency === 'number' ? r.lastLatency : undefined,
            isUp: typeof r.isUp === 'boolean' ? r.isUp : undefined,
            recentPings: Array.isArray(r.recentPings) ? r.recentPings : [],
            steps: Array.isArray(r.steps) ? r.steps : [],
            assertions: Array.isArray(r.assertions) ? r.assertions : [],
            suppressAlertsUntil: r.suppressAlertsUntil || undefined,
            ignoredStatusCodes: r.ignoredStatusCodes || undefined,
            showOnPublicStatus: r.showOnPublicStatus !== false
        }));
        _targetsCacheData = mapped;
        _targetsCacheAt = now;
        return mapped;
    }
    catch (err) {
        console.error('[URL Monitor] Failed to load targets:', err);
        return _targetsCacheData || [];
    }
}
// Helper: Upsert single target (also invalidates in-memory targets cache)
async function saveTarget(t) {
    invalidateTargetsCache();
    await query(`INSERT INTO targets (id, name, url, interval, method, headers, body, "bodyEncoding", status, timeout, retries, "retryInterval", "groupName", "certExpiryDate", "certExpDays", "certIssuer", "tlsVersion", "cipherSuite", "certSanDomains", "lastSslAlertDays", "dnsLatency", "tcpLatency", "tlsLatency", "ttfbLatency", "lastCheck", "lastStatusCode", "lastStatusText", "lastLatency", "isUp", "recentPings", steps, "ignoredStatusCodes", assertions, "suppressAlertsUntil", "showOnPublicStatus")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35)
     ON CONFLICT (id) DO UPDATE SET
       name=EXCLUDED.name, url=EXCLUDED.url, interval=EXCLUDED.interval, method=EXCLUDED.method,
       headers=EXCLUDED.headers, body=EXCLUDED.body, "bodyEncoding"=EXCLUDED."bodyEncoding",
       status=EXCLUDED.status, timeout=EXCLUDED.timeout, retries=EXCLUDED.retries,
       "retryInterval"=EXCLUDED."retryInterval", "groupName"=EXCLUDED."groupName",
       "certExpiryDate"=EXCLUDED."certExpiryDate", "certExpDays"=EXCLUDED."certExpDays",
       "certIssuer"=EXCLUDED."certIssuer", "tlsVersion"=EXCLUDED."tlsVersion",
       "cipherSuite"=EXCLUDED."cipherSuite", "certSanDomains"=EXCLUDED."certSanDomains",
       "lastSslAlertDays"=EXCLUDED."lastSslAlertDays",
       "dnsLatency"=EXCLUDED."dnsLatency", "tcpLatency"=EXCLUDED."tcpLatency",
       "tlsLatency"=EXCLUDED."tlsLatency", "ttfbLatency"=EXCLUDED."ttfbLatency",
       "lastCheck"=EXCLUDED."lastCheck", "lastStatusCode"=EXCLUDED."lastStatusCode",
       "lastStatusText"=EXCLUDED."lastStatusText", "lastLatency"=EXCLUDED."lastLatency",
       "isUp"=EXCLUDED."isUp", "recentPings"=EXCLUDED."recentPings", steps=EXCLUDED.steps,
       "ignoredStatusCodes"=EXCLUDED."ignoredStatusCodes",
       assertions=EXCLUDED.assertions,
       "suppressAlertsUntil"=EXCLUDED."suppressAlertsUntil",
       "showOnPublicStatus"=EXCLUDED."showOnPublicStatus"`, [t.id, t.name, t.url, t.interval, t.method, t.headers || null, t.body || null,
        t.bodyEncoding || 'JSON', t.status, t.timeout || 48, t.retries || 0, t.retryInterval || 60,
        t.group || null, t.certExpiryDate || null, t.certExpDays ?? null,
        t.certIssuer || null, t.tlsVersion || null, t.cipherSuite || null,
        JSON.stringify(t.certSanDomains || []), t.lastSslAlertDays ?? null,
        t.dnsLatency ?? null, t.tcpLatency ?? null, t.tlsLatency ?? null, t.ttfbLatency ?? null,
        t.lastCheck || null,
        t.lastStatusCode ?? null, t.lastStatusText || null, t.lastLatency ?? null,
        typeof t.isUp === 'boolean' ? t.isUp : null,
        JSON.stringify(t.recentPings || []),
        JSON.stringify(t.steps || []),
        t.ignoredStatusCodes || null,
        JSON.stringify(t.assertions || []),
        t.suppressAlertsUntil || null,
        t.showOnPublicStatus !== false]);
}
// Helper: save entire list (delete removed, upsert existing)
async function saveTargets(targets) {
    invalidateTargetsCache();
    try {
        if (targets.length === 0) {
            await query('DELETE FROM targets');
            return;
        }
        const ids = targets.map((_, i) => `$${i + 1}`).join(',');
        await query(`DELETE FROM targets WHERE id NOT IN (${ids})`, targets.map(t => t.id));
        for (const t of targets)
            await saveTarget(t);
    }
    catch (err) {
        console.error('[URL Monitor] Failed to save targets:', err);
    }
}
// Migrate json data to PostgreSQL if old file exists (one-time)
if (fs.existsSync(TARGETS_PATH)) {
    (async () => {
        try {
            const raw = fs.readFileSync(TARGETS_PATH, 'utf-8');
            const oldTargets = JSON.parse(raw);
            console.log(`[URL Monitor] Migrating ${oldTargets.length} targets from JSON to PostgreSQLâ€¦`);
            for (const t of oldTargets) {
                await saveTarget({
                    id: t.id, name: t.name, url: t.url, interval: t.interval, method: t.method,
                    headers: t.headers || undefined, body: t.body || undefined, bodyEncoding: t.bodyEncoding || 'JSON',
                    status: t.status, timeout: t.timeout || 48, retries: t.retries || 0, retryInterval: t.retryInterval || 60,
                    group: t.group || undefined, certExpiryDate: t.certExpiryDate || undefined, certExpDays: t.certExpDays || undefined,
                    lastCheck: t.lastCheck || undefined, lastStatusCode: t.lastStatusCode || undefined,
                    lastStatusText: t.lastStatusText || undefined, lastLatency: t.lastLatency || undefined,
                    isUp: t.isUp || undefined, recentPings: t.recentPings || []
                });
                if (t.recentPings?.length) {
                    for (const p of t.recentPings) {
                        await query(`INSERT INTO pings ("targetId", timestamp, "statusCode", latency, "isUp", "statusText") VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [t.id, p.timestamp, 200, p.latency, !!p.isUp, p.isUp ? 'OK' : 'Error']);
                    }
                }
            }
            fs.renameSync(TARGETS_PATH, `${TARGETS_PATH}.bak`);
            console.log('[URL Monitor] PostgreSQL migration completed.');
        }
        catch (err) {
            console.error('[URL Monitor] Failed to migrate JSON targets:', err);
        }
    })();
}
// ─── In-memory SSL cert cache (24h TTL) — certs change at most every 90 days ──
const _certCache = new Map();
const CERT_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
// Helper: Certificate & TLS metadata details (cached per hostname)
function getCertificateDetails(urlStr) {
    const empty = { expiry: null, issuer: null, tlsVersion: null, cipherSuite: null, sanDomains: [] };
    return new Promise((resolve) => {
        try {
            const parsed = new URL(urlStr);
            if (parsed.protocol !== 'https:')
                return resolve(empty);
            validateOutboundUrl(urlStr).then((chk) => {
                if (!chk.ok)
                    return resolve(empty);
                const cacheKey = `${parsed.hostname}:${parsed.port || 443}`;
                const cached = _certCache.get(cacheKey);
                if (cached && (Date.now() - cached.fetchedAt) < CERT_CACHE_TTL_MS) {
                    return resolve({
                        expiry: cached.expiry,
                        issuer: cached.issuer,
                        tlsVersion: cached.tlsVersion,
                        cipherSuite: cached.cipherSuite,
                        sanDomains: cached.sanDomains,
                    });
                }
                // Metadata-only TLS handshake so expired/self-signed certs can still be inspected
                // without sending any HTTP request or reading application data.
                const socket = tls.connect({
                    host: parsed.hostname,
                    port: Number(parsed.port) || 443,
                    servername: parsed.hostname,
                    rejectUnauthorized: false,
                    timeout: 5000,
                }, () => {
                    try {
                        const cert = socket.getPeerCertificate();
                        if (cert && Object.keys(cert).length > 0) {
                            const expiry = cert.valid_to ? new Date(cert.valid_to) : null;
                            const rawIssuer = cert.issuer ? (cert.issuer.O || cert.issuer.CN || 'Verified SSL Authority') : null;
                            const issuer = Array.isArray(rawIssuer) ? rawIssuer.join(', ') : (rawIssuer ? String(rawIssuer) : null);
                            const tlsVersion = typeof socket.getProtocol === 'function' ? socket.getProtocol() || null : null;
                            const cipher = typeof socket.getCipher === 'function' ? socket.getCipher() : null;
                            const cipherSuite = cipher?.name || null;
                            const sanDomains = parseSanDomains(cert.subjectaltname);
                            const details = { expiry, issuer, tlsVersion, cipherSuite, sanDomains };
                            _certCache.set(cacheKey, { ...details, fetchedAt: Date.now() });
                            socket.destroy();
                            resolve(details);
                            return;
                        }
                    }
                    catch { }
                    socket.destroy();
                    resolve(empty);
                });
                socket.on('error', () => { socket.destroy(); resolve(empty); });
                socket.on('timeout', () => { socket.destroy(); resolve(empty); });
            }).catch(() => resolve(empty));
            return;
        }
        catch {
            resolve(empty);
        }
    });
}
// Helper: Ping a target with outage tracking, timing waterfall, and SSL expiry alerts
async function pingTarget(target) {
    const startTime = Date.now();
    let statusCode = 0, statusText = 'Timeout/Failed', isUp = false, latency = 0;
    let certExpiryDate = target.certExpiryDate, certExpDays = target.certExpDays;
    let certIssuer = target.certIssuer;
    let tlsVersion = target.tlsVersion;
    let cipherSuite = target.cipherSuite;
    let certSanDomains = target.certSanDomains || [];
    let lastSslAlertDays = typeof target.lastSslAlertDays === 'number' ? target.lastSslAlertDays : null;
    let dnsLatency;
    let tcpLatency;
    let tlsLatency;
    let ttfbLatency;
    if (target.url.startsWith('https://')) {
        try {
            const details = await getCertificateDetails(target.url);
            if (details.expiry) {
                certExpiryDate = details.expiry.toISOString();
                certExpDays = Math.ceil((details.expiry.getTime() - Date.now()) / 86400000);
            }
            else if (certExpiryDate) {
                certExpDays = Math.ceil((new Date(certExpiryDate).getTime() - Date.now()) / 86400000);
            }
            if (details.issuer)
                certIssuer = details.issuer;
            if (details.tlsVersion)
                tlsVersion = details.tlsVersion;
            if (details.cipherSuite)
                cipherSuite = details.cipherSuite;
            if (details.sanDomains.length > 0)
                certSanDomains = details.sanDomains;
        }
        catch (err) {
            console.warn('[SSL Check Error]:', err);
        }
    }
    if (Array.isArray(target.steps) && target.steps.length > 0) {
        // Multi-step scenario engine
        const stepResults = [];
        let scenarioUp = true;
        const contextVars = new Map();
        const BLOCKED_VAR_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
        for (let i = 0; i < target.steps.length; i++) {
            const step = target.steps[i];
            const stepStartTime = Date.now();
            let stepUrl = step.url || target.url;
            let stepBody = step.body || '';
            let stepHeaders = step.headers || '';
            // Interpolate context variables e.g. {{token}} safely (escape regex metacharacters)
            for (const [k, v] of contextVars.entries()) {
                const re = new RegExp(`{{\\s*${escapeRegExp(k)}\\s*}}`, 'g');
                stepUrl = stepUrl.replace(re, () => v);
                stepBody = stepBody.replace(re, () => v);
                stepHeaders = stepHeaders.replace(re, () => v);
            }
            let parsedHeaders = {};
            if (stepHeaders) {
                try {
                    parsedHeaders = sanitizeCustomHeaders(JSON.parse(stepHeaders));
                }
                catch { }
            }
            let stepStatusCode = 500;
            let stepStatusText = '';
            let stepLatency = 0;
            let stepIsUp = false;
            try {
                const stepController = new AbortController();
                const stepTimeoutId = setTimeout(() => stepController.abort(), (step.timeout || 15) * 1000);
                const res = await safeFetch(stepUrl, {
                    method: step.method || 'GET',
                    headers: { 'User-Agent': 'PingsNest-Synthetics/1.0', ...parsedHeaders },
                    body: (step.method !== 'GET' && step.method !== 'HEAD' && stepBody) ? stepBody : undefined,
                    signal: stepController.signal
                });
                clearTimeout(stepTimeoutId);
                stepLatency = Date.now() - stepStartTime;
                stepStatusCode = res.status;
                stepStatusText = res.statusText;
                const resText = await readBodyWithLimit(res, 1024 * 1024);
                let resJson = null;
                try {
                    resJson = JSON.parse(resText);
                }
                catch { }
                // Assertion evaluation
                const expectedStatus = step.expectedStatus || 200;
                const stepStatusIgnored = isStatusCodeIgnored(stepStatusCode, target.ignoredStatusCodes);
                stepIsUp = res.status === expectedStatus || (expectedStatus === 200 && res.ok) || stepStatusIgnored;
                if (stepStatusIgnored && !res.ok) {
                    stepStatusText = `OK (Ignored ${stepStatusCode})`;
                }
                if (step.assertionPattern && resText) {
                    if (!resText.includes(step.assertionPattern)) {
                        stepIsUp = false;
                        stepStatusText = `Assertion failed: missing pattern "${step.assertionPattern}"`;
                    }
                }
                // Variable extraction (use Map + block prototype keys)
                if (step.extractVar && typeof step.extractVar === 'string' && !BLOCKED_VAR_KEYS.has(step.extractVar) && resJson && typeof resJson === 'object') {
                    const ownVal = Object.prototype.hasOwnProperty.call(resJson, step.extractVar) ? resJson[step.extractVar] : undefined;
                    const dataVal = resJson.data && typeof resJson.data === 'object' && Object.prototype.hasOwnProperty.call(resJson.data, step.extractVar)
                        ? resJson.data[step.extractVar]
                        : undefined;
                    const extractedVal = ownVal ?? dataVal ?? resJson.token ?? resJson.access_token;
                    if (extractedVal !== undefined && extractedVal !== null) {
                        contextVars.set(step.extractVar, String(extractedVal));
                    }
                }
            }
            catch (err) {
                stepLatency = Date.now() - stepStartTime;
                stepStatusText = err.message || 'Step Error';
                stepIsUp = false;
            }
            stepResults.push({
                stepName: step.name || `Step ${i + 1}`,
                method: step.method || 'GET',
                url: stepUrl,
                statusCode: stepStatusCode,
                latency: stepLatency,
                isUp: stepIsUp,
                statusText: stepStatusText
            });
            if (!stepIsUp) {
                scenarioUp = false;
                break; // Stop scenario on first failed step
            }
        }
        isUp = scenarioUp;
        latency = stepResults.reduce((acc, s) => acc + s.latency, 0);
        statusCode = stepResults[stepResults.length - 1]?.statusCode || 500;
        statusText = stepResults.map(s => `${s.stepName}: ${s.statusText || 'OK'}`).join(' | ');
    }
    else {
        try {
            let parsedHeaders = {};
            if (target.headers) {
                try {
                    parsedHeaders = sanitizeCustomHeaders(JSON.parse(target.headers));
                }
                catch { }
            }
            if (target.body && target.method !== 'GET' && target.method !== 'HEAD') {
                const hasContentType = Object.keys(parsedHeaders).some(k => k.toLowerCase() === 'content-type');
                if (!hasContentType)
                    parsedHeaders['Content-Type'] = target.bodyEncoding === 'XML' ? 'application/xml' : target.bodyEncoding === 'TEXT' ? 'text/plain' : 'application/json';
            }
            const probe = await timedHttpProbe(target.url, {
                method: target.method,
                headers: { 'User-Agent': 'PingsNest-Uptime/1.0', ...parsedHeaders },
                body: target.method !== 'GET' && target.method !== 'HEAD' && target.body ? target.body : undefined,
                timeoutMs: (target.timeout || 48) * 1000,
                maxBytes: 1024 * 1024,
            });
            latency = probe.timings.totalLatency || (Date.now() - startTime);
            dnsLatency = probe.timings.dnsLatency ?? undefined;
            tcpLatency = probe.timings.tcpLatency ?? undefined;
            tlsLatency = probe.timings.tlsLatency ?? undefined;
            ttfbLatency = probe.timings.ttfbLatency ?? undefined;
            if (probe.tlsVersion)
                tlsVersion = probe.tlsVersion;
            if (probe.cipherSuite)
                cipherSuite = probe.cipherSuite;
            statusCode = probe.statusCode;
            statusText = probe.statusText;
            const resText = probe.body;
            const statusIgnored = isStatusCodeIgnored(statusCode, target.ignoredStatusCodes);
            isUp = probe.ok || (statusCode >= 200 && statusCode < 400) || statusIgnored;
            if (statusIgnored && !probe.ok) {
                statusText = `OK (Ignored ${statusCode})`;
            }
            // Evaluate Synthetic Assertion Rules
            if (isUp && target.assertions && Array.isArray(target.assertions) && target.assertions.length > 0) {
                const { evaluateSyntheticAssertions } = await import('./syntheticAssertions.js');
                const { allPassed, results } = evaluateSyntheticAssertions(statusCode, probe.headers, resText, target.assertions);
                if (!allPassed) {
                    isUp = false;
                    const failedRule = results.find(r => !r.passed);
                    statusText = `Assertion Failed: ${failedRule?.ruleSummary || 'Rule Violation'}`;
                }
            }
        }
        catch (e) {
            latency = Date.now() - startTime;
            statusText = e.message || 'Connection Error';
            statusCode = e.name === 'AbortError' ? 504 : 500;
            isUp = false;
        }
    }
    try {
        await query(`INSERT INTO pings ("targetId", timestamp, "statusCode", latency, "isUp", "statusText", "dnsLatency", "tcpLatency", "tlsLatency", "ttfbLatency")
       VALUES ($1, NOW(), $2, $3, $4, $5, $6, $7, $8, $9)`, [target.id, statusCode, latency, isUp, statusText, dnsLatency ?? null, tcpLatency ?? null, tlsLatency ?? null, ttfbLatency ?? null]);
    }
    catch (err) {
        console.error('[URL Monitor] Failed to archive ping:', err);
    }
    // â”€â”€ Outage Incident Lifecycle Management â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    try {
        let isMaintenanceMuted = target.suppressAlertsUntil && new Date(target.suppressAlertsUntil) > new Date();
        if (!isMaintenanceMuted) {
            try {
                // Check one-time windows: target is currently inside startTime–endTime
                const { rows: activeWindows } = await query(`SELECT id FROM maintenance_windows
           WHERE ("targetId" = $1 OR "targetId" = 'all' OR "targetId" IS NULL)
             AND "isActive" = true
             AND "isRecurring" = false
             AND NOW() BETWEEN "startTime" AND "endTime"
           LIMIT 1`, [target.id]);
                if (activeWindows.length > 0)
                    isMaintenanceMuted = true;
                // Check recurring windows: match day-of-week and current HH:MM (UTC)
                if (!isMaintenanceMuted) {
                    const { rows: recurringWindows } = await query(`SELECT id, "recurringDays", "recurringStartHHMM", "recurringEndHHMM"
             FROM maintenance_windows
             WHERE ("targetId" = $1 OR "targetId" = 'all' OR "targetId" IS NULL)
               AND "isActive" = true
               AND "isRecurring" = true`, [target.id]);
                    if (recurringWindows.length > 0) {
                        const now = new Date();
                        const currentDow = now.getUTCDay(); // 0=Sun … 6=Sat
                        const currentHHMM = now.getUTCHours().toString().padStart(2, '0') + ':' + now.getUTCMinutes().toString().padStart(2, '0');
                        for (const rw of recurringWindows) {
                            const days = Array.isArray(rw.recurringDays) ? rw.recurringDays : [];
                            const start = rw.recurringStartHHMM || '00:00';
                            const end = rw.recurringEndHHMM || '00:00';
                            const dayMatch = days.length === 0 || days.includes(currentDow);
                            // Handle windows that cross midnight (e.g. 23:00–01:00)
                            const inWindow = start <= end
                                ? currentHHMM >= start && currentHHMM < end
                                : currentHHMM >= start || currentHHMM < end;
                            if (dayMatch && inWindow) {
                                isMaintenanceMuted = true;
                                break;
                            }
                        }
                    }
                }
            }
            catch { }
        }
        const { rows: openIncidents } = await query(`SELECT * FROM url_incidents WHERE "targetId" = $1 AND "isResolved" = false ORDER BY "startedAt" DESC LIMIT 1`, [target.id]);
        const hasOpenIncident = openIncidents.length > 0;
        if (!isUp && !hasOpenIncident && !isMaintenanceMuted) {
            // Create new outage incident
            const incidentId = `inc-${crypto.randomUUID()}`;
            await query(`INSERT INTO url_incidents (id, "targetId", "targetName", "targetUrl", "startedAt", "statusCode", "errorReason", "isResolved")
         VALUES ($1, $2, $3, $4, NOW(), $5, $6, false)`, [incidentId, target.id, target.name, target.url, statusCode, statusText]);
            console.log(`[URL Outage] Incident ${sanitizeLogValue(incidentId)} logged for ${sanitizeLogValue(target.name)} (${statusCode})`);
            // Dispatch Outage Alert to ALL configured Notification Channels & Audit Log
            await dispatchUrlMonitorAlert({
                targetId: target.id,
                targetName: target.name,
                targetUrl: target.url,
                statusCode,
                statusText,
                eventType: 'down'
            }).catch(err => console.error('[URL Outage Alert Dispatch Error]:', err));
        }
        else if (isUp && hasOpenIncident) {
            // Resolve existing outage incident
            const inc = openIncidents[0];
            const { rows: updateRows } = await query(`UPDATE url_incidents SET "endedAt" = NOW(), "durationSec" = GREATEST(1, EXTRACT(EPOCH FROM (NOW() - "startedAt"))::int), "isResolved" = true WHERE id = $1 RETURNING "durationSec"`, [inc.id]);
            const durationSec = updateRows[0]?.durationSec || 0;
            console.log(`[URL Outage] Incident ${sanitizeLogValue(inc.id)} resolved for ${sanitizeLogValue(target.name)} (Duration: ${durationSec}s)`);
            // Dispatch Recovery Alert to ALL configured Notification Channels & Audit Log
            await dispatchUrlMonitorAlert({
                targetId: target.id,
                targetName: target.name,
                targetUrl: target.url,
                statusCode,
                statusText,
                eventType: 'up',
                durationSec
            }).catch(err => console.error('[URL Recovery Alert Dispatch Error]:', err));
        }
        // ── SSL Expiry Warning Alerts (30d / 14d / 7d / 1d thresholds) ─────────
        if (typeof certExpDays === 'number' && !isMaintenanceMuted) {
            const sslDecision = checkSslAlertThreshold(certExpDays, lastSslAlertDays);
            if (sslDecision.resetLastAlertDays) {
                lastSslAlertDays = null;
            }
            else if (sslDecision.shouldAlert && sslDecision.threshold !== null) {
                lastSslAlertDays = sslDecision.threshold;
                await dispatchUrlMonitorAlert({
                    targetId: target.id,
                    targetName: target.name,
                    targetUrl: target.url,
                    eventType: 'ssl_warning',
                    certExpDays,
                }).catch(err => console.error('[SSL Warning Alert Dispatch Error]:', err));
            }
        }
    }
    catch (incErr) {
        console.error('[URL Incident Error]:', incErr);
    }
    const recent = [...(target.recentPings || []), { isUp, latency, timestamp: new Date().toISOString() }].slice(-50);
    return {
        ...target,
        lastCheck: new Date().toISOString(),
        lastStatusCode: statusCode,
        lastStatusText: statusText,
        lastLatency: latency,
        isUp,
        certExpiryDate,
        certExpDays,
        certIssuer,
        tlsVersion,
        cipherSuite,
        certSanDomains,
        lastSslAlertDays,
        dnsLatency,
        tcpLatency,
        tlsLatency,
        ttfbLatency,
        recentPings: recent,
    };
}
async function pingTargetWithRetries(target) {
    const maxRetries = typeof target.retries === 'number' ? target.retries : 0;
    const retryIntervalMs = (target.retryInterval || 60) * 1000;
    let result = await pingTarget(target);
    let attempt = 0;
    while (!result.isUp && attempt < maxRetries) {
        attempt++;
        console.log(`[URL Monitor] Retry ${attempt}/${maxRetries} for ${sanitizeLogValue(target.name)} in ${Number(target.retryInterval) || 60}s...`);
        await new Promise(r => setTimeout(r, retryIntervalMs));
        // Fetch only the one target we care about instead of a full loadTargets() scan
        try {
            const { rows } = await query('SELECT status FROM targets WHERE id=$1', [target.id]);
            if (!rows[0] || rows[0].status !== 'active')
                return result;
        }
        catch {
            return result;
        }
        result = await pingTarget(target);
    }
    return result;
}
// ─── Authentication Routes ──────────────────────────────────────────────────
app.post('/api/auth/login', async (req, res) => {
    const { username, password } = req.body;
    if (!username || !password)
        return res.status(400).json({ error: 'Missing username or password' });
    const cleanUser = String(username).trim();
    const cleanPass = String(password).trim();
    const loginIp = req.ip || req.socket.remoteAddress || 'unknown';
    const rl = checkLoginRateLimit(loginIp, cleanUser);
    if (!rl.allowed) {
        res.setHeader('Retry-After', String(rl.retryAfterSec || 60));
        return res.status(429).json({ error: 'Too many failed login attempts. Please try again later.' });
    }
    try {
        const { rows } = await query(`SELECT username, "passwordHash", role, permissions, "mustChangePassword" FROM users WHERE LOWER(username)=LOWER($1)`, [cleanUser]);
        const user = rows[0];
        let check;
        if (user) {
            check = verifyPassword(cleanPass, user.passwordHash);
        }
        else {
            dummyPasswordVerify(cleanPass);
            check = { valid: false, needsRehash: false };
        }
        if (!user || !check.valid) {
            recordLoginFailure(loginIp, cleanUser);
            return res.status(401).json({ error: 'Invalid username or password' });
        }
        clearLoginFailures(loginIp, cleanUser);
        if (check.needsRehash) {
            await query(`UPDATE users SET "passwordHash"=$1 WHERE username=$2`, [hashPassword(cleanPass), user.username]);
        }
        const isWeakOrDefault = cleanPass === cleanUser || cleanPass === 'admin';
        const mustChange = !!user.mustChangePassword || isWeakOrDefault;
        if (isWeakOrDefault && !user.mustChangePassword) {
            await query(`UPDATE users SET "mustChangePassword"=true WHERE username=$1`, [user.username]);
        }
        const token = crypto.randomUUID();
        const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
        await query(`INSERT INTO sessions (token, username, "expiresAt") VALUES ($1,$2,$3)`, [token, user.username, expiresAt]);
        res.json({
            success: true,
            token,
            username: user.username,
            role: user.role || 'viewer',
            permissions: user.permissions || [],
            mustChangePassword: mustChange
        });
    }
    catch (err) {
        console.error('[Login Error]:', err);
        res.status(500).json({ error: 'Internal login error: ' + err.message });
    }
});
function validatePasswordComplexity(pass) {
    if (!pass || pass.length < 8 || pass.length > 16) {
        return 'Password must be between 8 and 16 characters in length.';
    }
    if (!/[a-z]/.test(pass)) {
        return 'Password must contain at least one lowercase letter (a-z).';
    }
    if (!/[A-Z]/.test(pass)) {
        return 'Password must contain at least one uppercase letter (A-Z).';
    }
    if (!/[0-9]/.test(pass)) {
        return 'Password must contain at least one numeric digit (0-9).';
    }
    if (!/[!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?]/.test(pass)) {
        return 'Password must contain at least one special character (!@#$%^&* etc.).';
    }
    return null;
}
app.post('/api/auth/change-password', requireAuth, async (req, res) => {
    const { newUsername, newPassword } = req.body;
    const currentUsername = req.user;
    const cleanPass = (newPassword || '').trim();
    const cleanUser = (newUsername || '').trim() || currentUsername;
    const passErr = validatePasswordComplexity(cleanPass);
    if (passErr) {
        return res.status(400).json({ error: passErr });
    }
    if (cleanUser.length < 3) {
        return res.status(400).json({ error: 'Username must be at least 3 characters long.' });
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(cleanUser)) {
        return res.status(400).json({ error: 'Username may only contain letters, numbers, underscores, and hyphens.' });
    }
    if (cleanPass.toLowerCase() === cleanUser.toLowerCase()) {
        return res.status(400).json({ error: 'Password cannot be identical to your username.' });
    }
    if (cleanPass.toLowerCase() === 'admin' || cleanPass.toLowerCase() === 'password') {
        return res.status(400).json({ error: 'Password cannot be a default term ("admin", "password"). Please choose a secure password.' });
    }
    try {
        const hash = hashPassword(cleanPass);
        if (cleanUser !== currentUsername) {
            const { rows: existing } = await query(`SELECT username FROM users WHERE username=$1`, [cleanUser]);
            if (existing.length > 0) {
                return res.status(400).json({ error: `Username "${cleanUser}" is already taken. Please choose another.` });
            }
            await query(`UPDATE users SET username=$1, "passwordHash"=$2, "mustChangePassword"=false WHERE username=$3`, [cleanUser, hash, currentUsername]);
            await query(`UPDATE sessions SET username=$1 WHERE username=$2`, [cleanUser, currentUsername]);
        }
        else {
            await query(`UPDATE users SET "passwordHash"=$1, "mustChangePassword"=false WHERE username=$2`, [hash, currentUsername]);
        }
        // Revoke other active sessions for this user after password change
        const activeToken = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7).trim() : '';
        if (activeToken) {
            await query(`DELETE FROM sessions WHERE username=$1 AND token<>$2`, [cleanUser, activeToken]);
        }
        else {
            await query(`DELETE FROM sessions WHERE username=$1`, [cleanUser]);
        }
        res.json({ success: true, username: cleanUser, message: 'Credentials updated successfully.' });
    }
    catch (err) {
        res.status(500).json({ error: 'Failed to update credentials: ' + err.message });
    }
});
app.get('/api/auth/me', requireAuth, async (req, res) => {
    res.json({ success: true, user: req.userObj });
});
app.post('/api/auth/logout', async (req, res) => {
    const authHeader = req.headers.authorization;
    const tokenRaw = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const token = typeof tokenRaw === 'string' ? tokenRaw : '';
    if (token) {
        try {
            await query('DELETE FROM sessions WHERE token=$1', [token]);
        }
        catch (err) {
            console.error('[Logout Error]:', err);
        }
    }
    res.json({ success: true });
});
// â”€â”€â”€ User Management Endpoints â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
app.get('/api/users', requireAuth, async (_req, res) => {
    try {
        const { rows } = await query(`SELECT username, role, permissions, "mustChangePassword", "createdAt" FROM users ORDER BY "createdAt" DESC`);
        res.json({ users: rows });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.post('/api/users', requireAuth, requireAdmin, async (req, res) => {
    const { username, password, role, permissions } = req.body;
    if (!username || !password)
        return res.status(400).json({ error: 'Username and initial password are required' });
    const passErr = validatePasswordComplexity(password.trim());
    if (passErr)
        return res.status(400).json({ error: passErr });
    const ALLOWED_ROLES = new Set(['admin', 'operator', 'viewer']);
    const userRole = ALLOWED_ROLES.has(role) ? role : 'viewer';
    try {
        const { rows: dupRows } = await query(`SELECT username FROM users WHERE LOWER(username)=LOWER($1)`, [username.trim()]);
        if (dupRows.length > 0)
            return res.status(400).json({ error: 'Username already exists' });
        const hash = hashPassword(password.trim());
        const userPerms = JSON.stringify(Array.isArray(permissions) ? permissions : []);
        await query(`INSERT INTO users (username, "passwordHash", role, permissions, "mustChangePassword", "createdAt")
       VALUES ($1, $2, $3, $4::jsonb, true, NOW())`, [username.trim(), hash, userRole, userPerms]);
        res.json({ success: true });
    }
    catch (err) {
        if (err.message?.includes('unique') || err.message?.includes('primary')) {
            return res.status(400).json({ error: 'Username already exists' });
        }
        res.status(500).json({ error: err.message });
    }
});
app.put('/api/users/:username', requireAuth, requireAdmin, async (req, res) => {
    const { username } = req.params;
    const { role, permissions, resetPassword } = req.body;
    try {
        if (resetPassword) {
            const passErr = validatePasswordComplexity(resetPassword.trim());
            if (passErr)
                return res.status(400).json({ error: passErr });
            const hash = hashPassword(resetPassword.trim());
            await query(`UPDATE users SET "passwordHash"=$1, "mustChangePassword"=true WHERE username=$2`, [hash, username]);
            await query(`DELETE FROM sessions WHERE username=$1`, [username]);
        }
        if (role) {
            const ALLOWED_ROLES = new Set(['admin', 'operator', 'viewer']);
            if (!ALLOWED_ROLES.has(role))
                return res.status(400).json({ error: 'Invalid role' });
            const userPerms = JSON.stringify(Array.isArray(permissions) ? permissions : []);
            await query(`UPDATE users SET role=$1, permissions=$2::jsonb WHERE username=$3`, [role, userPerms, username]);
        }
        res.json({ success: true });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.delete('/api/users/:username', requireAuth, requireAdmin, async (req, res) => {
    const { username } = req.params;
    if (username === 'admin' || username === req.user) {
        return res.status(400).json({ error: 'Cannot delete default admin or currently logged-in account.' });
    }
    try {
        await query(`DELETE FROM sessions WHERE username=$1`, [username]);
        await query(`DELETE FROM users WHERE username=$1`, [username]);
        res.json({ success: true });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// â”€â”€â”€ REST endpoints for URL Monitor â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
app.get('/api/url-monitor/targets', requireAuth, async (_req, res) => {
    res.json({ targets: await loadTargets() });
});
app.post('/api/url-monitor/targets', requireAuth, requireOperator, async (req, res) => {
    const { name, url, interval, method, headers, body, timeout, retries, retryInterval, group, bodyEncoding, ignoredStatusCodes, steps, assertions, suppressAlertsUntil, showOnPublicStatus } = req.body;
    if (!name || !url)
        return res.status(400).json({ error: 'Missing target parameters' });
    const urlCheck = await validateOutboundUrl(String(url));
    if (!urlCheck.ok)
        return res.status(400).json({ error: urlCheck.error });
    if (Array.isArray(steps)) {
        for (const s of steps) {
            if (s?.url && !String(s.url).includes('{{')) {
                const sc = await validateOutboundUrl(String(s.url));
                if (!sc.ok)
                    return res.status(400).json({ error: `Invalid step URL: ${sc.error}` });
            }
        }
    }
    let newTarget = {
        id: crypto.randomUUID(),
        name,
        url,
        interval: Number(interval) || 60,
        method: method || 'GET',
        headers,
        body,
        bodyEncoding: bodyEncoding || 'JSON',
        status: 'active',
        timeout: typeof timeout !== 'undefined' ? Number(timeout) : 48,
        retries: typeof retries !== 'undefined' ? Number(retries) : 0,
        retryInterval: typeof retryInterval !== 'undefined' ? Number(retryInterval) : 60,
        group: group || '',
        ignoredStatusCodes: ignoredStatusCodes || '',
        steps: Array.isArray(steps) ? steps : [],
        assertions: Array.isArray(assertions) ? assertions : [],
        suppressAlertsUntil,
        showOnPublicStatus: typeof showOnPublicStatus !== 'undefined' ? Boolean(showOnPublicStatus) : true
    };
    newTarget = await pingTarget(newTarget);
    await saveTarget(newTarget);
    res.json({ success: true, target: newTarget });
});
app.put('/api/url-monitor/targets/:id', requireAuth, requireOperator, async (req, res) => {
    const { id } = req.params;
    const { name, url, interval, method, headers, body, timeout, retries, retryInterval, group, bodyEncoding, ignoredStatusCodes, steps, assertions, suppressAlertsUntil, showOnPublicStatus } = req.body;
    const targets = await loadTargets();
    const idx = targets.findIndex(t => t.id === id);
    if (idx === -1)
        return res.status(404).json({ error: 'Target not found' });
    if (url) {
        const urlCheck = await validateOutboundUrl(String(url));
        if (!urlCheck.ok)
            return res.status(400).json({ error: urlCheck.error });
    }
    if (Array.isArray(steps)) {
        for (const s of steps) {
            if (s?.url && !String(s.url).includes('{{')) {
                const sc = await validateOutboundUrl(String(s.url));
                if (!sc.ok)
                    return res.status(400).json({ error: `Invalid step URL: ${sc.error}` });
            }
        }
    }
    const updatedTarget = {
        ...targets[idx],
        name: name || targets[idx].name,
        url: url || targets[idx].url,
        interval: typeof interval !== 'undefined' ? Number(interval) : targets[idx].interval,
        method: method || targets[idx].method,
        headers: typeof headers !== 'undefined' ? headers : targets[idx].headers,
        body: typeof body !== 'undefined' ? body : targets[idx].body,
        bodyEncoding: typeof bodyEncoding !== 'undefined' ? bodyEncoding : targets[idx].bodyEncoding,
        timeout: typeof timeout !== 'undefined' ? Number(timeout) : targets[idx].timeout,
        retries: typeof retries !== 'undefined' ? Number(retries) : targets[idx].retries,
        retryInterval: typeof retryInterval !== 'undefined' ? Number(retryInterval) : targets[idx].retryInterval,
        group: typeof group !== 'undefined' ? group : targets[idx].group,
        ignoredStatusCodes: typeof ignoredStatusCodes !== 'undefined' ? ignoredStatusCodes : targets[idx].ignoredStatusCodes,
        steps: typeof steps !== 'undefined' ? (Array.isArray(steps) ? steps : []) : targets[idx].steps,
        assertions: typeof assertions !== 'undefined' ? (Array.isArray(assertions) ? assertions : []) : targets[idx].assertions,
        suppressAlertsUntil: typeof suppressAlertsUntil !== 'undefined' ? suppressAlertsUntil : targets[idx].suppressAlertsUntil,
        showOnPublicStatus: typeof showOnPublicStatus !== 'undefined' ? Boolean(showOnPublicStatus) : (targets[idx].showOnPublicStatus !== false)
    };
    const checked = await pingTarget(updatedTarget);
    await saveTarget(checked);
    res.json({ success: true, target: checked });
});
app.post('/api/url-monitor/targets/clone', requireAuth, requireOperator, async (req, res) => {
    const { id } = req.body;
    if (!id)
        return res.status(400).json({ error: 'Missing ID' });
    const targets = await loadTargets();
    const source = targets.find(t => t.id === id);
    if (!source)
        return res.status(404).json({ error: 'Target not found' });
    let cloned = { ...source, id: crypto.randomUUID(), name: `${source.name} (Copy)`, status: 'active' };
    cloned = await pingTarget(cloned);
    await saveTarget(cloned);
    res.json({ success: true, target: cloned });
});
app.post('/api/url-monitor/targets/toggle', requireAuth, requireOperator, async (req, res) => {
    const { id } = req.body;
    if (!id)
        return res.status(400).json({ error: 'Missing ID' });
    const targets = await loadTargets();
    const target = targets.find(t => t.id === id);
    if (!target)
        return res.status(404).json({ error: 'Target not found' });
    target.status = target.status === 'active' ? 'paused' : 'active';
    await saveTarget(target);
    res.json({ success: true, target });
});
app.post('/api/url-monitor/targets/:id/toggle-public', requireAuth, requireOperator, async (req, res) => {
    const { id } = req.params;
    const targets = await loadTargets();
    const target = targets.find(t => t.id === id);
    if (!target)
        return res.status(404).json({ error: 'Target not found' });
    target.showOnPublicStatus = target.showOnPublicStatus === false ? true : false;
    await saveTarget(target);
    res.json({ success: true, target });
});
app.delete('/api/url-monitor/targets/:id', requireAuth, requireOperator, async (req, res) => {
    const { id } = req.params;
    await query('DELETE FROM targets WHERE id=$1', [id]);
    invalidateTargetsCache();
    await cacheDelPattern('sg_sla:*');
    res.json({ success: true });
});
// ─── Service Groups REST Endpoints ──────────────────────────────────────────
app.get('/api/service-groups', requireAuth, async (_req, res) => {
    try {
        const groups = await listServiceGroupsWithSummary();
        res.json({ serviceGroups: groups });
    }
    catch (err) {
        res.status(500).json({ error: err.message || 'Failed to load service groups' });
    }
});
app.post('/api/service-groups', requireAuth, requireOperator, async (req, res) => {
    const { name, description, healthMode, sloTarget, showOnPublicStatus, targets } = req.body || {};
    if (typeof name !== 'string' || !name.trim()) {
        return res.status(400).json({ error: 'Service group name is required.' });
    }
    if (name.trim().length > 100) {
        return res.status(400).json({ error: 'Service group name must be 100 characters or fewer.' });
    }
    if (healthMode !== undefined && !ALLOWED_HEALTH_MODES.has(healthMode)) {
        return res.status(400).json({ error: 'Invalid healthMode. Use STRICT, CRITICAL_ONLY, or DEGRADED_OK.' });
    }
    if (sloTarget !== undefined) {
        const n = Number(sloTarget);
        if (!Number.isFinite(n) || n < 0 || n > 100) {
            return res.status(400).json({ error: 'sloTarget must be a number between 0 and 100.' });
        }
    }
    try {
        const defaultSla = sloTarget === undefined ? (await getSlaSettings()).slaTarget : Number(sloTarget);
        const created = await createServiceGroup({
            name: name.trim(),
            description: typeof description === 'string' ? description : '',
            healthMode,
            sloTarget: defaultSla,
            showOnPublicStatus: typeof showOnPublicStatus === 'boolean' ? showOnPublicStatus : true,
            targets: Array.isArray(targets) ? targets : undefined,
        });
        const components = await getServiceGroupMembers(created.id);
        const health = calculateServiceGroupHealth(components, created.healthMode);
        res.status(201).json({ success: true, serviceGroup: { ...created, health, components, activeIncidents: 0 } });
    }
    catch (err) {
        if (err?.code === '23505') {
            return res.status(409).json({ error: 'A service group with that name already exists.' });
        }
        res.status(500).json({ error: err.message || 'Failed to create service group' });
    }
});
app.get('/api/service-groups/:id', requireAuth, async (req, res) => {
    const { id } = req.params;
    try {
        const group = await getServiceGroupById(id);
        if (!group)
            return res.status(404).json({ error: 'Service group not found.' });
        const [components, incidents] = await Promise.all([
            getServiceGroupMembers(id),
            getServiceGroupIncidents(id, 50),
        ]);
        const health = calculateServiceGroupHealth(components, group.healthMode);
        const activeIncidents = incidents.filter(i => !i.isResolved).length;
        res.json({ serviceGroup: { ...group, health, components, activeIncidents, incidents } });
    }
    catch (err) {
        res.status(500).json({ error: err.message || 'Failed to load service group' });
    }
});
app.put('/api/service-groups/:id', requireAuth, requireOperator, async (req, res) => {
    const { id } = req.params;
    const { name, description, healthMode, sloTarget, showOnPublicStatus } = req.body || {};
    if (name !== undefined && (typeof name !== 'string' || !name.trim())) {
        return res.status(400).json({ error: 'Service group name must be a non-empty string.' });
    }
    if (healthMode !== undefined && !ALLOWED_HEALTH_MODES.has(healthMode)) {
        return res.status(400).json({ error: 'Invalid healthMode. Use STRICT, CRITICAL_ONLY, or DEGRADED_OK.' });
    }
    if (sloTarget !== undefined) {
        const n = Number(sloTarget);
        if (!Number.isFinite(n) || n < 0 || n > 100) {
            return res.status(400).json({ error: 'sloTarget must be a number between 0 and 100.' });
        }
    }
    try {
        const updated = await updateServiceGroup(id, {
            name: typeof name === 'string' ? name.trim() : undefined,
            description: typeof description === 'string' ? description : undefined,
            healthMode,
            sloTarget: sloTarget !== undefined ? Number(sloTarget) : undefined,
            showOnPublicStatus: typeof showOnPublicStatus === 'boolean' ? showOnPublicStatus : undefined,
        });
        if (!updated)
            return res.status(404).json({ error: 'Service group not found.' });
        const components = await getServiceGroupMembers(id);
        const health = calculateServiceGroupHealth(components, updated.healthMode);
        await cacheDel(`sg_sla:${id}`);
        res.json({ success: true, serviceGroup: { ...updated, health, components } });
    }
    catch (err) {
        if (err?.code === '23505') {
            return res.status(409).json({ error: 'A service group with that name already exists.' });
        }
        res.status(500).json({ error: err.message || 'Failed to update service group' });
    }
});
app.delete('/api/service-groups/:id', requireAuth, requireOperator, async (req, res) => {
    const { id } = req.params;
    try {
        const { rowCount } = await query(`DELETE FROM service_groups WHERE id = $1`, [id]);
        if (!rowCount)
            return res.status(404).json({ error: 'Service group not found.' });
        await cacheDel(`sg_sla:${id}`);
        res.json({ success: true });
    }
    catch (err) {
        res.status(500).json({ error: err.message || 'Failed to delete service group' });
    }
});
app.get('/api/service-groups/:id/targets', requireAuth, async (req, res) => {
    const { id } = req.params;
    try {
        const group = await getServiceGroupById(id);
        if (!group)
            return res.status(404).json({ error: 'Service group not found.' });
        const targets = await getServiceGroupMembers(id);
        res.json({ targets });
    }
    catch (err) {
        res.status(500).json({ error: err.message || 'Failed to load service group targets' });
    }
});
app.post('/api/service-groups/:id/targets', requireAuth, requireOperator, async (req, res) => {
    const { id } = req.params;
    const body = req.body || {};
    const items = Array.isArray(body.targets)
        ? body.targets
        : typeof body.targetId === 'string'
            ? [{ targetId: body.targetId, role: body.role, isCritical: body.isCritical, displayOrder: body.displayOrder }]
            : [];
    if (items.length === 0) {
        return res.status(400).json({ error: 'Provide targetId or a targets array.' });
    }
    try {
        const result = await addTargetsToServiceGroup(id, items);
        if (!result.ok)
            return res.status(result.status).json({ error: result.error });
        await cacheDel(`sg_sla:${id}`);
        const targets = await getServiceGroupMembers(id);
        res.json({ success: true, added: result.added, targets });
    }
    catch (err) {
        res.status(500).json({ error: err.message || 'Failed to add monitors to service group' });
    }
});
app.put('/api/service-groups/:id/targets', requireAuth, requireOperator, async (req, res) => {
    const { id } = req.params;
    const { targets } = req.body || {};
    if (!Array.isArray(targets)) {
        return res.status(400).json({ error: 'targets array is required.' });
    }
    try {
        const result = await replaceServiceGroupTargets(id, targets);
        if (!result.ok)
            return res.status(result.status).json({ error: result.error });
        await cacheDel(`sg_sla:${id}`);
        const updated = await getServiceGroupMembers(id);
        res.json({ success: true, targets: updated });
    }
    catch (err) {
        res.status(500).json({ error: err.message || 'Failed to update service group monitors' });
    }
});
app.delete('/api/service-groups/:id/targets/:targetId', requireAuth, requireOperator, async (req, res) => {
    const { id, targetId } = req.params;
    try {
        const { rowCount } = await query(`DELETE FROM service_group_targets WHERE "serviceGroupId" = $1 AND "targetId" = $2`, [id, targetId]);
        if (!rowCount)
            return res.status(404).json({ error: 'Monitor is not a member of this service group.' });
        await query(`UPDATE service_groups SET "updatedAt" = NOW() WHERE id = $1`, [id]);
        await cacheDel(`sg_sla:${id}`);
        const targets = await getServiceGroupMembers(id);
        res.json({ success: true, targets });
    }
    catch (err) {
        res.status(500).json({ error: err.message || 'Failed to remove monitor from service group' });
    }
});
app.get('/api/service-groups/:id/health', requireAuth, async (req, res) => {
    const { id } = req.params;
    try {
        const group = await getServiceGroupById(id);
        if (!group)
            return res.status(404).json({ error: 'Service group not found.' });
        const components = await getServiceGroupMembers(id);
        const health = calculateServiceGroupHealth(components, group.healthMode);
        res.json({ serviceGroupId: id, name: group.name, health });
    }
    catch (err) {
        res.status(500).json({ error: err.message || 'Failed to compute service group health' });
    }
});
app.get('/api/service-groups/:id/sla', requireAuth, async (req, res) => {
    const { id } = req.params;
    try {
        const group = await getServiceGroupById(id);
        if (!group)
            return res.status(404).json({ error: 'Service group not found.' });
        const cacheKey = `sg_sla:${id}`;
        const cached = await cacheGet(cacheKey);
        if (cached)
            return res.json(cached);
        const data = await getServiceGroupSla(id);
        await cacheSet(cacheKey, data, 30);
        res.json(data);
    }
    catch (err) {
        res.status(500).json({ error: err.message || 'Failed to calculate service group SLA' });
    }
});
app.get('/api/service-groups/:id/slo', requireAuth, async (req, res) => {
    const { id } = req.params;
    const rawSlo = req.query.slo;
    const overrideSlo = rawSlo !== undefined && rawSlo !== '' ? Number(rawSlo) : undefined;
    try {
        const slo = await getServiceGroupSlo(id, overrideSlo);
        if (!slo)
            return res.status(404).json({ error: 'Service group not found.' });
        res.json({ success: true, slo });
    }
    catch (err) {
        res.status(500).json({ error: err.message || 'Failed to calculate service group SLO' });
    }
});
app.get('/api/service-groups/:id/incidents', requireAuth, async (req, res) => {
    const { id } = req.params;
    const limit = Math.min(200, Math.max(1, Number.parseInt(String(req.query.limit || '50'), 10) || 50));
    try {
        const group = await getServiceGroupById(id);
        if (!group)
            return res.status(404).json({ error: 'Service group not found.' });
        const incidents = await getServiceGroupIncidents(id, limit);
        res.json({ incidents });
    }
    catch (err) {
        res.status(500).json({ error: err.message || 'Failed to load service group incidents' });
    }
});
app.get('/api/url-monitor/history/:id', requireAuth, async (req, res) => {
    const { id } = req.params;
    try {
        const { rows } = await query(`SELECT timestamp, "statusCode", latency, "isUp", "dnsLatency", "tcpLatency", "tlsLatency", "ttfbLatency"
       FROM pings WHERE "targetId"=$1 ORDER BY timestamp DESC LIMIT 50`, [id]);
        const history = rows
            .map(r => ({
            timestamp: r.timestamp instanceof Date ? r.timestamp.toISOString() : r.timestamp,
            statusCode: r.statusCode,
            latency: r.latency,
            isUp: r.isUp,
            dnsLatency: typeof r.dnsLatency === 'number' ? r.dnsLatency : null,
            tcpLatency: typeof r.tcpLatency === 'number' ? r.tcpLatency : null,
            tlsLatency: typeof r.tlsLatency === 'number' ? r.tlsLatency : null,
            ttfbLatency: typeof r.ttfbLatency === 'number' ? r.ttfbLatency : null,
        }))
            .reverse();
        res.json({ history });
    }
    catch {
        res.json({ history: [] });
    }
});
app.get('/api/url-monitor/percentiles/:id', requireAuth, async (req, res) => {
    const { id } = req.params;
    const rawHours = Number.parseInt(String(req.query.hours || '24'), 10);
    const hours = Number.isInteger(rawHours) && rawHours >= 1 && rawHours <= 720 ? rawHours : 24;
    try {
        const percentiles = await getLatencyPercentiles([id], hours);
        res.json({ targetId: id, hours, percentiles });
    }
    catch (err) {
        res.status(500).json({ error: err?.message || 'Failed to compute latency percentiles' });
    }
});
// Static route MUST be registered before dynamic :id route
app.get('/api/url-monitor/incidents/all', requireAuth, async (_req, res) => {
    try {
        const { rows } = await query(`SELECT id, "targetId", "targetName", "targetUrl", "startedAt", "endedAt", "durationSec", "statusCode", "errorReason", "isResolved"
       FROM url_incidents ORDER BY "startedAt" DESC LIMIT 50`);
        res.json({ incidents: rows });
    }
    catch {
        res.json({ incidents: [] });
    }
});
app.get('/api/url-monitor/incidents/:id', requireAuth, async (req, res) => {
    const { id } = req.params;
    try {
        const { rows } = await query(`SELECT id, "targetId", "targetName", "targetUrl", "startedAt", "endedAt", "durationSec", "statusCode", "errorReason", "isResolved"
       FROM url_incidents WHERE "targetId"=$1 ORDER BY "startedAt" DESC LIMIT 20`, [id]);
        res.json({ incidents: rows });
    }
    catch {
        res.json({ incidents: [] });
    }
});
// â”€â”€â”€ Public Real-Time Status Portal API â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
app.get('/api/status/public', async (_req, res) => {
    try {
        const targets = await loadTargets();
        let settings = { title: 'PingsNest System Status', notice: '', logoUrl: '', accentColor: '#00f2fe', visibleTargetIds: null };
        try {
            const { rows: setRows } = await query('SELECT * FROM status_portal_settings WHERE id = $1', ['default']);
            if (setRows.length > 0)
                settings = setRows[0];
        }
        catch { }
        let allowedIds = null;
        if (settings.visibleTargetIds) {
            let parsed = settings.visibleTargetIds;
            if (typeof parsed === 'string') {
                try {
                    parsed = JSON.parse(parsed);
                }
                catch { }
            }
            if (Array.isArray(parsed)) {
                allowedIds = new Set(parsed);
            }
        }
        const filteredTargets = targets.filter(t => {
            if (t.showOnPublicStatus === false)
                return false;
            if (allowedIds !== null)
                return allowedIds.has(t.id);
            return true;
        });
        const visibleTargetIds = new Set(filteredTargets.map(t => t.id));
        let incidents = [];
        try {
            const { rows } = await query(`SELECT id, "targetId", "targetName", "targetUrl", "startedAt", "endedAt", "durationSec", "statusCode", "errorReason", "isResolved"
         FROM url_incidents ORDER BY "startedAt" DESC LIMIT 50`);
            incidents = rows
                .filter(r => !r.targetId || visibleTargetIds.has(r.targetId))
                .slice(0, 30)
                .map(r => ({
                id: r.id,
                targetId: r.targetId,
                targetName: r.targetName,
                targetUrl: r.targetUrl,
                startedAt: r.startedAt instanceof Date ? r.startedAt.toISOString() : r.startedAt,
                endedAt: r.endedAt ? (r.endedAt instanceof Date ? r.endedAt.toISOString() : r.endedAt) : undefined,
                durationSec: r.durationSec,
                statusCode: r.statusCode,
                errorReason: r.errorReason,
                isResolved: r.isResolved
            }));
        }
        catch { }
        const sanitizedTargets = filteredTargets.map(t => ({
            id: t.id,
            name: t.name,
            url: t.url,
            method: t.method,
            group: t.group,
            isUp: t.isUp !== false,
            lastStatusCode: t.lastStatusCode,
            lastLatency: t.lastLatency,
            lastCheck: t.lastCheck,
            certExpDays: t.certExpDays,
            recentPings: t.recentPings || []
        }));
        let serviceGroups = [];
        try {
            serviceGroups = await getPublicServiceGroups(allowedIds);
        }
        catch { }
        res.json({
            success: true,
            targets: sanitizedTargets,
            serviceGroups,
            incidents,
            title: settings.title,
            notice: settings.notice,
            logoUrl: settings.logoUrl,
            accentColor: settings.accentColor,
            supportEmail: settings.supportEmail,
            customDomain: settings.customDomain,
            updatedAt: new Date().toISOString()
        });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// ─── Status Portal Settings (Custom Branding & Logo) ──────────────────────────
app.get('/api/status/settings', async (_req, res) => {
    try {
        const { rows } = await query('SELECT * FROM status_portal_settings WHERE id = $1', ['default']);
        if (rows.length > 0) {
            let visibleTargetIds = rows[0].visibleTargetIds;
            if (typeof visibleTargetIds === 'string') {
                try {
                    visibleTargetIds = JSON.parse(visibleTargetIds);
                }
                catch { }
            }
            res.json({ settings: { ...rows[0], visibleTargetIds: Array.isArray(visibleTargetIds) ? visibleTargetIds : null } });
        }
        else {
            res.json({
                settings: {
                    title: 'PingsNest System Status',
                    notice: '',
                    logoUrl: '',
                    accentColor: '#00f2fe',
                    supportEmail: '',
                    customDomain: '',
                    visibleTargetIds: null
                }
            });
        }
    }
    catch {
        res.json({ settings: { title: 'PingsNest System Status', notice: '', logoUrl: '', accentColor: '#00f2fe', visibleTargetIds: null } });
    }
});
app.post('/api/status/settings', requireAuth, requireAdmin, async (req, res) => {
    const { title, notice, logoUrl, accentColor, supportEmail, customDomain, visibleTargetIds } = req.body;
    if (!validateLogoUrl(logoUrl)) {
        return res.status(400).json({ error: 'Invalid logoUrl scheme. Allowed: https://, http://, relative path, or data:image/*;base64.' });
    }
    try {
        const visibleJson = visibleTargetIds === null || typeof visibleTargetIds === 'undefined'
            ? null
            : JSON.stringify(Array.isArray(visibleTargetIds) ? visibleTargetIds : []);
        await query(`INSERT INTO status_portal_settings (id, title, notice, "logoUrl", "accentColor", "supportEmail", "customDomain", "visibleTargetIds", "updatedAt")
       VALUES ('default', $1, $2, $3, $4, $5, $6, $7, NOW())
       ON CONFLICT (id) DO UPDATE SET
         title = EXCLUDED.title,
         notice = EXCLUDED.notice,
         "logoUrl" = EXCLUDED."logoUrl",
         "accentColor" = EXCLUDED."accentColor",
         "supportEmail" = EXCLUDED."supportEmail",
         "customDomain" = EXCLUDED."customDomain",
         "visibleTargetIds" = EXCLUDED."visibleTargetIds",
         "updatedAt" = NOW()`, [
            title || 'PingsNest System Status',
            notice || '',
            logoUrl || '',
            accentColor || '#00f2fe',
            supportEmail || '',
            customDomain || '',
            visibleJson
        ]);
        res.json({ success: true });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// ─── RSS 2.0 XML Status Feed ──────────────────────────────────────────────────
app.get(['/public-status/rss.xml', '/api/status/rss.xml'], async (req, res) => {
    try {
        const targets = await loadTargets();
        let settings = { visibleTargetIds: null };
        try {
            const { rows: setRows } = await query('SELECT * FROM status_portal_settings WHERE id = $1', ['default']);
            if (setRows.length > 0)
                settings = setRows[0];
        }
        catch { }
        let allowedIds = null;
        if (settings.visibleTargetIds) {
            let parsed = settings.visibleTargetIds;
            if (typeof parsed === 'string') {
                try {
                    parsed = JSON.parse(parsed);
                }
                catch { }
            }
            if (Array.isArray(parsed))
                allowedIds = new Set(parsed);
        }
        const publicTargetIds = new Set(targets.filter(t => t.showOnPublicStatus !== false && (allowedIds === null || allowedIds.has(t.id))).map(t => t.id));
        const { rows: allIncidents } = await query(`SELECT * FROM url_incidents ORDER BY "startedAt" DESC LIMIT 50`);
        const incidents = allIncidents.filter((inc) => !inc.targetId || publicTargetIds.has(inc.targetId)).slice(0, 20);
        const rawBase = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
        const safeHost = rawBase || `${req.protocol === 'https' ? 'https' : 'http'}://${String(req.get('host') || 'localhost').replace(/[^a-zA-Z0-9.:\-]/g, '')}`;
        const host = safeHost;
        const pubDate = new Date().toUTCString();
        const escapeXml = (unsafe) => {
            if (unsafe === null || unsafe === undefined)
                return '';
            return String(unsafe).replace(/[<>&'"]/g, (c) => {
                switch (c) {
                    case '<': return '&lt;';
                    case '>': return '&gt;';
                    case '&': return '&amp;';
                    case '\'': return '&apos;';
                    case '"': return '&quot;';
                    default: return c;
                }
            });
        };
        const cleanCdata = (unsafe) => {
            if (unsafe === null || unsafe === undefined)
                return '';
            return String(unsafe).replace(/]]>/g, ']]&gt;');
        };
        let itemsXml = '';
        for (const inc of incidents) {
            const incDate = new Date(inc.startedAt).toUTCString();
            const statusText = inc.isResolved ? 'RESOLVED' : 'ACTIVE OUTAGE';
            itemsXml += `
    <item>
      <title>[${escapeXml(statusText)}] Outage Incident for ${escapeXml(inc.targetName || 'Service')}</title>
      <link>${escapeXml(host)}/public-status</link>
      <guid isPermaLink="false">${escapeXml(inc.id)}</guid>
      <pubDate>${incDate}</pubDate>
      <description><![CDATA[Service: ${cleanCdata(inc.targetName)} | Status Code: ${Number(inc.statusCode) || 500} | Reason: ${cleanCdata(inc.errorReason || 'Connection Timeout')} | Duration: ${Number(inc.durationSec) || 0} seconds]]></description>
    </item>`;
        }
        const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>PingsNest System Status Feed</title>
    <link>${escapeXml(host)}/public-status</link>
    <description>Live Uptime &amp; Outage Incident Announcements RSS 2.0 Feed</description>
    <language>en-us</language>
    <pubDate>${pubDate}</pubDate>
    <lastBuildDate>${pubDate}</lastBuildDate>
    <atom:link href="${escapeXml(host)}/public-status/rss.xml" rel="self" type="application/rss+xml" />
    ${itemsXml}
  </channel>
</rss>`;
        res.setHeader('Content-Type', 'application/xml; charset=utf-8');
        res.send(rssXml);
    }
    catch (_err) {
        res.status(500).send('Error generating RSS feed');
    }
});
// â”€â”€â”€ Incident Root Cause Analysis (RCA) Post-Mortem â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
app.get('/api/url-monitor/incidents/:id/rca', requireAuth, async (req, res) => {
    const { id } = req.params;
    try {
        const { rows } = await query('SELECT * FROM url_incidents WHERE id = $1', [id]);
        if (rows.length === 0)
            return res.status(404).json({ error: 'Incident record not found' });
        const { generateIncidentRca } = await import('./rcaGenerator.js');
        const report = generateIncidentRca(rows[0]);
        res.json({ success: true, report });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// â”€â”€â”€ SLO Error Budget & Burn Rate Endpoint â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
app.get('/api/url-monitor/slo/:id', requireAuth, async (req, res) => {
    const { id } = req.params;
    const targetSlo = Number(req.query.slo) || 99.9;
    try {
        const { calculateTargetSlo } = await import('./sloTracker.js');
        const sloMetrics = await calculateTargetSlo(id, targetSlo);
        res.json({ success: true, slo: sloMetrics });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.post('/api/url-monitor/check', requireAuth, requireOperator, async (req, res) => {
    const { id } = req.body;
    const targets = await loadTargets();
    const target = targets.find(t => t.id === id);
    if (!target)
        return res.status(404).json({ error: 'Target not found' });
    const updated = await pingTarget(target);
    await saveTarget(updated);
    broadcastUrlTargetPing(updated);
    res.json({ success: true, target: updated });
});
// â”€â”€â”€ Alert Destinations CRUD â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
app.get('/api/url-monitor/maintenance', requireAuth, async (_req, res) => {
    try {
        const { rows } = await query('SELECT * FROM maintenance_windows ORDER BY "createdAt" DESC');
        res.json({ windows: rows });
    }
    catch {
        res.json({ windows: [] });
    }
});
app.post('/api/url-monitor/maintenance', requireAuth, requireOperator, async (req, res) => {
    const { targetId, title, description, startTime, endTime, isRecurring, recurringDays, recurringStartHHMM, recurringEndHHMM } = req.body;
    if (!title)
        return res.status(400).json({ error: 'Title is required' });
    const recurring = !!isRecurring;
    // For one-time windows both timestamps are required; for recurring they are optional
    if (!recurring && (!startTime || !endTime)) {
        return res.status(400).json({ error: 'startTime and endTime are required for one-time windows' });
    }
    // Provide dummy timestamps for recurring windows (DB columns are NOT NULL)
    const effectiveStart = startTime || new Date().toISOString();
    const effectiveEnd = endTime || new Date().toISOString();
    const id = 'maint-' + Math.random().toString(36).substring(2, 9);
    await query(`INSERT INTO maintenance_windows
       (id, "targetId", title, description, "startTime", "endTime", "isActive",
        "isRecurring", "recurringDays", "recurringStartHHMM", "recurringEndHHMM")
     VALUES ($1,$2,$3,$4,$5,$6,true,$7,$8,$9,$10)`, [
        id, targetId || null, title, description || '',
        effectiveStart, effectiveEnd,
        recurring,
        JSON.stringify(recurringDays || []),
        recurringStartHHMM || null,
        recurringEndHHMM || null
    ]);
    res.json({
        success: true,
        window: {
            id, targetId, title, description,
            startTime: effectiveStart, endTime: effectiveEnd, isActive: true,
            isRecurring: recurring,
            recurringDays: recurringDays || [],
            recurringStartHHMM: recurringStartHHMM || null,
            recurringEndHHMM: recurringEndHHMM || null
        }
    });
});
app.delete('/api/url-monitor/maintenance/:id', requireAuth, requireOperator, async (req, res) => {
    const { id } = req.params;
    await query('DELETE FROM maintenance_windows WHERE id=$1', [id]);
    res.json({ success: true });
});
// Helper: Generate crisp, vector SVG status badge
function generateSvgBadge(label, value, colorHex) {
    const cleanLabel = escapeHtml(label);
    const cleanValue = escapeHtml(value);
    const safeColor = /^#[0-9a-fA-F]{3,8}$/.test(colorHex) ? colorHex : '#555';
    const labelLen = String(label ?? '').length;
    const valueLen = String(value ?? '').length;
    const labelWidth = Math.max(38, Math.round(labelLen * 6.6 + 12));
    const valueWidth = Math.max(38, Math.round(valueLen * 6.6 + 12));
    const totalWidth = labelWidth + valueWidth;
    const labelX = (labelWidth / 2).toFixed(1);
    const valueX = (labelWidth + valueWidth / 2).toFixed(1);
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="20" role="img" aria-label="${cleanLabel}: ${cleanValue}">
  <title>${cleanLabel}: ${cleanValue}</title>
  <linearGradient id="s" x2="0" y2="100%">
    <stop offset="0" stop-color="#bbb" stop-opacity=".1"/>
    <stop offset="1" stop-opacity=".1"/>
  </linearGradient>
  <clipPath id="r">
    <rect width="${totalWidth}" height="20" rx="3" fill="#fff"/>
  </clipPath>
  <g clip-path="url(#r)">
    <rect width="${labelWidth}" height="20" fill="#555"/>
    <rect x="${labelWidth}" width="${valueWidth}" height="20" fill="${safeColor}"/>
    <rect width="${totalWidth}" height="20" fill="url(#s)"/>
  </g>
  <g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" text-rendering="geometricPrecision" font-size="11">
    <text x="${labelX}" y="15" fill="#010101" fill-opacity=".3">${cleanLabel}</text>
    <text x="${labelX}" y="14" fill="#fff">${cleanLabel}</text>
    <text x="${valueX}" y="15" fill="#010101" fill-opacity=".3">${cleanValue}</text>
    <text x="${valueX}" y="14" fill="#fff">${cleanValue}</text>
  </g>
</svg>`;
}
// Shared helper: loads public visibility allowlist from status_portal_settings
async function loadPublicAllowedTargetIds() {
    try {
        const { rows } = await query('SELECT "visibleTargetIds" FROM status_portal_settings WHERE id = $1', ['default']);
        if (rows.length === 0 || !rows[0].visibleTargetIds)
            return null;
        let parsed = rows[0].visibleTargetIds;
        if (typeof parsed === 'string') {
            try {
                parsed = JSON.parse(parsed);
            }
            catch {
                return null;
            }
        }
        if (Array.isArray(parsed))
            return new Set(parsed);
    }
    catch { }
    return null;
}
// ——— Public Live SVG Status Badge Service Endpoint (strictly public-visible targets) —
app.get([
    '/api/status/badge/all.svg', '/api/status/badge/all',
    '/api/status/badge/:id.svg', '/api/status/badge/:id',
    '/api/url-monitor/badge/:id.svg', '/api/url-monitor/badge/:id'
], async (req, res) => {
    const rawId = req.params.id || 'all';
    const id = rawId.replace(/\.svg$/, '');
    const badgeType = req.query.type || 'uptime';
    const labelParam = req.query.label || '';
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
    try {
        const [allTargets, allowedIds] = await Promise.all([
            loadTargets(),
            loadPublicAllowedTargetIds(),
        ]);
        const publicTargets = filterPublicTargets(allTargets, allowedIds);
        if (id === 'all' || req.path.includes('/badge/all')) {
            const totalCount = publicTargets.length;
            if (totalCount === 0) {
                return res.send(generateSvgBadge(labelParam || 'pingsnest', 'no data', '#9f9f9f'));
            }
            const checkedTargets = publicTargets.filter(t => t.lastCheck && typeof t.isUp === 'boolean');
            if (checkedTargets.length === 0) {
                return res.send(generateSvgBadge(labelParam || 'pingsnest', 'no data', '#9f9f9f'));
            }
            const upCount = checkedTargets.filter(t => t.isUp === true).length;
            const isAllUp = upCount === checkedTargets.length;
            const ratio = ((upCount / checkedTargets.length) * 100).toFixed(1);
            const label = labelParam || 'pingsnest';
            const value = isAllUp ? `${ratio}% operational` : `${upCount}/${checkedTargets.length} operational`;
            const color = isAllUp ? '#4c1' : upCount > 0 ? '#dfb317' : '#e05d44';
            return res.send(generateSvgBadge(label, value, color));
        }
        const target = publicTargets.find(t => t.id === id);
        if (!target) {
            return res.status(404).send(generateSvgBadge(labelParam || 'monitor', 'not found', '#64748b'));
        }
        let label = labelParam;
        let value = 'unknown';
        let color = '#9f9f9f';
        if (badgeType === 'status') {
            label = label || 'status';
            if (!target.lastCheck || typeof target.isUp !== 'boolean') {
                value = 'no data';
                color = '#9f9f9f';
            }
            else {
                value = target.isUp ? `up (${target.lastStatusCode || 200})` : `down (${target.lastStatusCode || 500})`;
                color = target.isUp ? '#4c1' : '#e05d44';
            }
        }
        else if (badgeType === 'latency' || badgeType === 'response') {
            label = label || 'response';
            const lat = typeof target.lastLatency === 'number' ? target.lastLatency : null;
            if (lat === null) {
                value = 'n/a';
                color = '#9f9f9f';
            }
            else {
                value = `${lat} ms`;
                color = lat < 300 ? '#4c1' : lat < 1000 ? '#dfb317' : '#e05d44';
            }
        }
        else if (badgeType === 'ssl') {
            label = label || 'ssl cert';
            if (typeof target.certExpDays === 'number') {
                value = `${target.certExpDays} days`;
                color = target.certExpDays > 30 ? '#4c1' : target.certExpDays > 10 ? '#dfb317' : '#e05d44';
            }
            else {
                value = 'n/a';
                color = '#9f9f9f';
            }
        }
        else {
            // Uptime from 3-tier rollups -- raw pings only kept 2 days
            const periodParam = (req.query.period || req.query.range || '').toString().toLowerCase();
            let periodKey = '24h';
            let defaultLabel = 'uptime (24h)';
            if (periodParam === '7d' || periodParam === '1w' || periodParam === 'week') {
                periodKey = '7d';
                defaultLabel = 'uptime (7d)';
            }
            else if (periodParam === '30d' || periodParam === '1m' || periodParam === 'month') {
                periodKey = '1m';
                defaultLabel = 'uptime (30d)';
            }
            else if (periodParam === '90d' || periodParam === '3m' || periodParam === '1q' || periodParam === 'quarter') {
                periodKey = '3m';
                defaultLabel = 'uptime (90d)';
            }
            else if (periodParam === '6m' || periodParam === '180d') {
                periodKey = '6m';
                defaultLabel = 'uptime (6m)';
            }
            else if (periodParam === '365d' || periodParam === '1y' || periodParam === 'year') {
                periodKey = '1y';
                defaultLabel = 'uptime (1y)';
            }
            else if (periodParam === '2y' || periodParam === '730d') {
                periodKey = '2y';
                defaultLabel = 'uptime (2y)';
            }
            label = label || defaultLabel;
            const slaResult = await getSlaFromRollups(id);
            const period = slaResult[periodKey];
            if (period.total === 0) {
                value = 'no data';
                color = '#9f9f9f';
            }
            else {
                const ratio = period.ratio;
                value = `${ratio.toFixed(1)}%`;
                color = ratio >= 99.0 ? '#4c1' : ratio >= 95.0 ? '#dfb317' : '#e05d44';
            }
        }
        return res.send(generateSvgBadge(label, value, color));
    }
    catch {
        return res.status(500).send(generateSvgBadge('error', '500', '#e05d44'));
    }
});
// ——— SLA Statistics (3-tier rollup: raw pings / daily rollups / monthly rollups) —
// Routing: 24h → raw pings | 7d/30d → daily rollups + today raw | 90d/6m/1y/2y → monthly rollups
// Uptime% = SUM(up_checks) / SUM(total_checks) — weighted, never averaged percentages.
app.get('/api/url-monitor/sla/:id', requireAuth, async (req, res) => {
    const { id } = req.params;
    const cacheKey = `url_sla:${id}`;
    const cached = await cacheGet(cacheKey);
    if (cached)
        return res.json(cached);
    try {
        const sla = await getSlaFromRollups(id);
        const result = { sla };
        await cacheSet(cacheKey, result, 60); // 60s cache
        res.json(result);
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// ——— PDF SLA Report (Single Target - Official Executive Audit Format) —————
app.all('/api/url-monitor/report/pdf/:id', requireAuth, async (req, res) => {
    const { id } = req.params;
    const companyName = (req.body?.companyName || req.query?.companyName || '').trim();
    const companyLogo = req.body?.companyLogo || req.query?.companyLogo || '';
    try {
        const { rows: targetRows } = await query('SELECT * FROM targets WHERE id=$1', [id]);
        const target = targetRows[0];
        if (!target)
            return res.status(404).send('Monitor target not found');
        const now = new Date();
        const docRef = `SLA-AUDIT-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
        const getSlaForPeriod = async (days) => {
            const cutOff = new Date(now);
            cutOff.setDate(now.getDate() - days);
            const { rows } = await query(`SELECT COUNT(*) AS total, SUM(CASE WHEN "isUp" THEN 1 ELSE 0 END) AS "upCount", AVG(latency) AS "avgLatency" FROM pings WHERE "targetId"=$1 AND timestamp>=$2`, [id, cutOff.toISOString()]);
            const total = Number(rows[0]?.total || 0), up = Number(rows[0]?.upCount || 0);
            return { ratio: total > 0 ? Math.round((up / total) * 10000) / 100 : 100, total, up, avgLatency: total > 0 ? Math.round(Number(rows[0].avgLatency) || 0) : 0 };
        };
        const [sla24h, sla1m, sla3m, sla6m, sla1y, sla2y] = await Promise.all([
            getSlaForPeriod(1), getSlaForPeriod(30), getSlaForPeriod(90),
            getSlaForPeriod(180), getSlaForPeriod(365), getSlaForPeriod(730)
        ]);
        const doc = new PDFDocument({ margin: 40, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="official-sla-report-${target.name.replace(/[^a-z0-9]/gi, '_')}.pdf"`);
        doc.pipe(res);
        // ——— Official Header Banner ———
        doc.fillColor('#0F172A').rect(0, 0, 595, 90).fill();
        let textLeftMargin = 40;
        if (companyLogo && companyLogo.startsWith('data:')) {
            try {
                const imageBuffer = Buffer.from(companyLogo.split(',')[1], 'base64');
                doc.image(imageBuffer, 40, 15, { fit: [60, 60] });
                textLeftMargin = 115;
            }
            catch (err) {
                console.error('[PDF] Logo render failed:', err);
            }
        }
        const orgTitle = companyName ? companyName.toUpperCase() : 'PINGSNEST ENTERPRISE TELEMETRY';
        doc.fillColor('#38BDF8').fontSize(14).font('Helvetica-Bold').text(orgTitle, textLeftMargin, 22, { lineBreak: false });
        doc.fillColor('#FFFFFF').fontSize(11).font('Helvetica-Bold').text('SERVICE LEVEL AGREEMENT (SLA) AUDIT REPORT', textLeftMargin, 40, { lineBreak: false });
        doc.fillColor('#94A3B8').fontSize(8).font('Helvetica').text(`REF: ${docRef}  |  CLASSIFICATION: OFFICIAL AUDIT RECORD  |  DATE: ${now.toUTCString()}`, textLeftMargin, 58, { lineBreak: false });
        // ——— Document Metadata Box ———
        const metaY = 100;
        doc.fillColor('#F8FAFC').rect(40, metaY, 515, 58).fill();
        doc.strokeColor('#CBD5E1').lineWidth(0.8).rect(40, metaY, 515, 58).stroke();
        const mLine = metaY + 8;
        doc.fillColor('#475569').fontSize(8.5).font('Helvetica-Bold').text('Target Name:', 52, mLine, { lineBreak: false });
        doc.fillColor('#0F172A').font('Helvetica').text(target.name, 120, mLine, { lineBreak: false });
        doc.fillColor('#475569').font('Helvetica-Bold').text('Target Endpoint:', 52, mLine + 16, { lineBreak: false });
        doc.fillColor('#0F172A').font('Helvetica').text(target.url.substring(0, 38), 120, mLine + 16, { lineBreak: false });
        doc.fillColor('#475569').font('Helvetica-Bold').text('Check Interval:', 52, mLine + 32, { lineBreak: false });
        doc.fillColor('#0F172A').font('Helvetica').text(`Every ${target.interval}s`, 120, mLine + 32, { lineBreak: false });
        doc.fillColor('#475569').font('Helvetica-Bold').text('Audit Scope:', 310, mLine, { lineBreak: false });
        doc.fillColor('#0F172A').font('Helvetica').text('Single Target Availability', 380, mLine, { lineBreak: false });
        doc.fillColor('#475569').font('Helvetica-Bold').text('System Status:', 310, mLine + 16, { lineBreak: false });
        doc.fillColor(target.isUp ? '#10B981' : '#EF4444').font('Helvetica-Bold').text(target.isUp ? 'OPERATIONAL (UP)' : 'OUTAGE (DOWN)', 380, mLine + 16, { lineBreak: false });
        doc.fillColor('#475569').font('Helvetica-Bold').text('SSL Certificate:', 310, mLine + 32, { lineBreak: false });
        doc.fillColor('#0F172A').font('Helvetica').text(typeof target.certExpDays === 'number' ? `${target.certExpDays} days remaining` : 'N/A', 380, mLine + 32, { lineBreak: false });
        // ——— Executive KPI Cards ———
        const cardY = 170;
        const cardWidth = 116;
        const cardHeight = 42;
        const cards = [
            { title: '24h SLA', val: `${sla24h.ratio.toFixed(2)}%`, color: sla24h.ratio >= 99.9 ? '#10B981' : '#F59E0B' },
            { title: '30d SLA', val: `${sla1m.ratio.toFixed(2)}%`, color: sla1m.ratio >= 99.9 ? '#10B981' : '#F59E0B' },
            { title: 'Avg Latency', val: `${sla1m.avgLatency} ms`, color: '#0284C7' },
            { title: 'Total Checks', val: `${sla1m.total}`, color: '#475569' }
        ];
        cards.forEach((c, idx) => {
            const cx = 40 + idx * (cardWidth + 17);
            doc.fillColor('#F1F5F9').rect(cx, cardY, cardWidth, cardHeight).fill();
            doc.strokeColor('#CBD5E1').lineWidth(0.6).rect(cx, cardY, cardWidth, cardHeight).stroke();
            doc.fillColor('#64748B').fontSize(7.5).font('Helvetica-Bold').text(c.title.toUpperCase(), cx + 8, cardY + 7, { lineBreak: false });
            doc.fillColor(c.color).fontSize(12.5).font('Helvetica-Bold').text(c.val, cx + 8, cardY + 21, { lineBreak: false });
        });
        // ——— Official SLA Audit Table ———
        const tableTitleY = 228;
        doc.fillColor('#0F172A').fontSize(11).font('Helvetica-Bold').text('Historical SLA Performance Breakdown', 40, tableTitleY, { lineBreak: false });
        doc.strokeColor('#0284C7').lineWidth(1.2).moveTo(40, tableTitleY + 14).lineTo(555, tableTitleY + 14).stroke();
        const tableTop = tableTitleY + 22;
        doc.fillColor('#1E293B').rect(40, tableTop, 515, 20).fill();
        doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(8);
        doc.text('AUDIT TIMEFRAME', 50, tableTop + 6, { lineBreak: false });
        doc.text('AVAILABILITY SLA (%)', 190, tableTop + 6, { lineBreak: false });
        doc.text('CHECK ATTEMPTS', 330, tableTop + 6, { lineBreak: false });
        doc.text('AVG LATENCY (MS)', 450, tableTop + 6, { lineBreak: false });
        const timeframes = [
            { label: 'Past 24 Hours', data: sla24h },
            { label: 'Past 30 Days', data: sla1m },
            { label: 'Past 90 Days', data: sla3m },
            { label: 'Past 180 Days', data: sla6m },
            { label: 'Past 365 Days', data: sla1y },
            { label: 'Past 730 Days', data: sla2y }
        ];
        let currentY = tableTop + 20;
        timeframes.forEach((tf, idx) => {
            const isEven = idx % 2 === 0;
            doc.fillColor(isEven ? '#FFFFFF' : '#F8FAFC').rect(40, currentY, 515, 20).fill();
            doc.strokeColor('#E2E8F0').lineWidth(0.5).rect(40, currentY, 515, 20).stroke();
            doc.fillColor('#334155').font('Helvetica').fontSize(8.5).text(tf.label, 50, currentY + 6, { lineBreak: false });
            doc.fillColor(tf.data.ratio >= 99.9 ? '#10B981' : (tf.data.ratio >= 99.0 ? '#F59E0B' : '#EF4444')).font('Helvetica-Bold').text(`${tf.data.ratio.toFixed(2)}%`, 190, currentY + 6, { lineBreak: false });
            doc.fillColor('#475569').font('Helvetica').text(`${tf.data.total} pings`, 330, currentY + 6, { lineBreak: false });
            doc.fillColor('#475569').font('Helvetica').text(`${tf.data.avgLatency} ms`, 450, currentY + 6, { lineBreak: false });
            currentY += 20;
        });
        // ——— Official Audit Attestation & Stamp ———
        const certBoxY = currentY + 20;
        doc.fillColor('#F8FAFC').rect(40, certBoxY, 515, 60).fill();
        doc.strokeColor('#CBD5E1').lineWidth(0.8).rect(40, certBoxY, 515, 60).stroke();
        const certY = certBoxY + 8;
        doc.fillColor('#0F172A').fontSize(8.5).font('Helvetica-Bold').text('AUDIT ATTESTATION & COMPLIANCE STATEMENT', 50, certY, { lineBreak: false });
        doc.fillColor('#64748B').fontSize(7.5).font('Helvetica').text('This document certifies that the service level agreement metrics, response latencies, and availability checks presented herein were compiled from PostgreSQL monitoring and rollup storage by the PingsNest Automated Uptime Engine.', 50, certY + 14, { width: 495, align: 'justify' });
        const singleDigest = crypto.createHash('sha256').update(`${docRef}:${target.id}:${now.toISOString()}`).digest('hex').slice(0, 32).toUpperCase();
        doc.fillColor('#0284C7').fontSize(7.5).font('Helvetica-Bold').text(`VERIFIED BY: PINGSNEST  |  SHA-256: ${singleDigest}`, 50, certY + 42, { lineBreak: false });
        // Footer page number
        doc.fillColor('#94A3B8').fontSize(7.5).font('Helvetica').text('Page 1 of 1  •  PingsNest URL Uptime & Service Group Monitoring System', 40, 785, { align: 'center', width: 515, lineBreak: false });
        doc.end();
    }
    catch (err) {
        console.error('[URL Monitor] PDF Report failed:', err);
        res.status(500).send(`Failed to generate SLA PDF report: ${err.message}`);
    }
});
// ——— Consolidated All-URLs PDF SLA Report (Official Executive Audit Format) ———
app.all('/api/url-monitor/report/pdf-all', requireAuth, async (req, res) => {
    const companyName = (req.body?.companyName || req.query?.companyName || '').trim();
    const companyLogo = req.body?.companyLogo || req.query?.companyLogo || '';
    try {
        const targets = await loadTargets();
        if (!targets || targets.length === 0)
            return res.status(404).send('No URL monitor targets found.');
        const now = new Date();
        const docRef = `PORTFOLIO-SLA-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
        // Reuse 3-tier SLA rollups for exact dashboard parity and weighted check-count math
        const targetStatsList = await Promise.all(targets.map(async (t) => {
            const rollups = await getSlaFromRollups(t.id);
            return {
                target: t,
                stats: {
                    s24h: rollups['24h'],
                    s30d: rollups['1m'],
                    s90d: rollups['3m'],
                },
            };
        }));
        const portfolio24h = computeWeightedPortfolioSla(targetStatsList.map(x => x.stats.s24h));
        const portfolio30d = computeWeightedPortfolioSla(targetStatsList.map(x => x.stats.s30d));
        const overallLat = portfolio24h.avgLatency;
        const doc = new PDFDocument({ margin: 40, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="official-consolidated-sla-report-${now.toISOString().slice(0, 10)}.pdf"`);
        doc.pipe(res);
        // ——— Official Header Banner ———
        doc.fillColor('#0F172A').rect(0, 0, 595, 90).fill();
        let textLeftMargin = 40;
        if (companyLogo && companyLogo.startsWith('data:')) {
            try {
                const imageBuffer = Buffer.from(companyLogo.split(',')[1], 'base64');
                doc.image(imageBuffer, 40, 15, { fit: [60, 60] });
                textLeftMargin = 115;
            }
            catch (err) {
                console.error('[PDF] Logo render error:', err);
            }
        }
        const orgTitle = companyName ? companyName.toUpperCase() : 'PINGSNEST PORTFOLIO AUDIT';
        doc.fillColor('#38BDF8').fontSize(14).font('Helvetica-Bold').text(orgTitle, textLeftMargin, 22, { lineBreak: false });
        doc.fillColor('#FFFFFF').fontSize(11).font('Helvetica-Bold').text('CONSOLIDATED ENTERPRISE SLA AUDIT REPORT', textLeftMargin, 40, { lineBreak: false });
        doc.fillColor('#94A3B8').fontSize(8).font('Helvetica').text(`REF: ${docRef}  |  CLASSIFICATION: OFFICIAL AUDIT RECORD  |  DATE: ${now.toUTCString()}`, textLeftMargin, 58, { lineBreak: false });
        // ——— Executive Summary KPI Tiles ———
        const cardY = 100;
        const cardWidth = 116;
        const cardHeight = 42;
        const fmtPct = (v) => (v === null ? 'N/A' : `${v.toFixed(2)}%`);
        const pctColor = (v) => (v === null ? '#64748B' : v >= 99.9 ? '#10B981' : '#F59E0B');
        const cards = [
            { title: '24h Portfolio SLA', val: fmtPct(portfolio24h.ratio), color: pctColor(portfolio24h.ratio) },
            { title: '30d Portfolio SLA', val: fmtPct(portfolio30d.ratio), color: pctColor(portfolio30d.ratio) },
            { title: 'Avg Response', val: overallLat === null ? 'N/A' : `${overallLat} ms`, color: overallLat === null ? '#64748B' : '#0284C7' },
            { title: 'Endpoints Audited', val: `${targets.length}`, color: '#475569' }
        ];
        cards.forEach((c, idx) => {
            const cx = 40 + idx * (cardWidth + 17);
            doc.fillColor('#F1F5F9').rect(cx, cardY, cardWidth, cardHeight).fill();
            doc.strokeColor('#CBD5E1').lineWidth(0.6).rect(cx, cardY, cardWidth, cardHeight).stroke();
            doc.fillColor('#64748B').fontSize(7.5).font('Helvetica-Bold').text(c.title.toUpperCase(), cx + 8, cardY + 7, { lineBreak: false });
            doc.fillColor(c.color).fontSize(12.5).font('Helvetica-Bold').text(c.val, cx + 8, cardY + 21, { lineBreak: false });
        });
        // ——— Executive Portfolio Summary Table ———
        const tableTitleY = 158;
        doc.fillColor('#0F172A').fontSize(11).font('Helvetica-Bold').text('Monitored Endpoint SLA Compliance Table', 40, tableTitleY, { lineBreak: false });
        doc.strokeColor('#0284C7').lineWidth(1.2).moveTo(40, tableTitleY + 14).lineTo(555, tableTitleY + 14).stroke();
        const tableTop = tableTitleY + 22;
        doc.fillColor('#1E293B').rect(40, tableTop, 515, 20).fill();
        doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(7.5);
        doc.text('ENDPOINT NAME & URL', 46, tableTop + 6, { lineBreak: false });
        doc.text('STATUS', 220, tableTop + 6, { lineBreak: false });
        doc.text('24H SLA', 270, tableTop + 6, { lineBreak: false });
        doc.text('30D SLA', 320, tableTop + 6, { lineBreak: false });
        doc.text('90D SLA', 370, tableTop + 6, { lineBreak: false });
        doc.text('AVG LATENCY', 425, tableTop + 6, { lineBreak: false });
        doc.text('SSL EXP.', 495, tableTop + 6, { lineBreak: false });
        let currentY = tableTop + 20;
        targetStatsList.forEach(({ target, stats }, idx) => {
            if (currentY > 720) {
                doc.addPage();
                currentY = 40;
            }
            const isEven = idx % 2 === 0;
            doc.fillColor(isEven ? '#FFFFFF' : '#F8FAFC').rect(40, currentY, 515, 24).fill();
            doc.strokeColor('#E2E8F0').lineWidth(0.5).rect(40, currentY, 515, 24).stroke();
            doc.fillColor('#0F172A').font('Helvetica-Bold').fontSize(8).text(target.name.substring(0, 24), 46, currentY + 4, { lineBreak: false });
            doc.fillColor('#64748B').font('Helvetica').fontSize(7).text(target.url.substring(0, 32), 46, currentY + 14, { lineBreak: false });
            const statusText = target.status === 'paused' ? 'PAUSED' : (target.isUp ? 'UP' : 'DOWN');
            const statusColor = target.status === 'paused' ? '#64748B' : (target.isUp ? '#10B981' : '#EF4444');
            doc.fillColor(statusColor).font('Helvetica-Bold').fontSize(8).text(statusText, 220, currentY + 8, { lineBreak: false });
            const formatPeriod = (p) => (p.total === 0 ? 'N/A' : `${p.ratio.toFixed(1)}%`);
            const ratioColor = (p) => p.total === 0 ? '#64748B' : p.ratio >= 99.9 ? '#10B981' : p.ratio >= 99 ? '#F59E0B' : '#EF4444';
            doc.fillColor(ratioColor(stats.s24h)).font('Helvetica-Bold').fontSize(8).text(formatPeriod(stats.s24h), 270, currentY + 8, { lineBreak: false });
            doc.fillColor(ratioColor(stats.s30d)).font('Helvetica-Bold').fontSize(8).text(formatPeriod(stats.s30d), 320, currentY + 8, { lineBreak: false });
            doc.fillColor(ratioColor(stats.s90d)).font('Helvetica-Bold').fontSize(8).text(formatPeriod(stats.s90d), 370, currentY + 8, { lineBreak: false });
            const displayLat = typeof target.lastLatency === 'number'
                ? `${target.lastLatency} ms`
                : stats.s24h.total > 0
                    ? `${stats.s24h.avgLatency} ms`
                    : 'N/A';
            doc.fillColor('#334155').font('Helvetica').fontSize(8).text(displayLat, 425, currentY + 8, { lineBreak: false });
            doc.fillColor(typeof target.certExpDays === 'number' && target.certExpDays < 14 ? '#EF4444' : '#475569').font('Helvetica').fontSize(8).text(typeof target.certExpDays === 'number' ? `${target.certExpDays}d` : 'N/A', 495, currentY + 8, { lineBreak: false });
            currentY += 24;
        });
        // ——— Official Audit Attestation Footer ———
        const certBoxY = currentY + 18;
        if (certBoxY > 720)
            doc.addPage();
        doc.fillColor('#F8FAFC').rect(40, certBoxY, 515, 55).fill();
        doc.strokeColor('#CBD5E1').lineWidth(0.8).rect(40, certBoxY, 515, 55).stroke();
        const certY = certBoxY + 7;
        doc.fillColor('#0F172A').fontSize(8.5).font('Helvetica-Bold').text('PORTFOLIO AUDIT ATTESTATION & COMPLIANCE STATEMENT', 50, certY, { lineBreak: false });
        doc.fillColor('#64748B').fontSize(7.5).font('Helvetica').text('This document serves as an official portfolio SLA record compiled from PostgreSQL monitoring and 3-tier rollup storage. Availability ratios are weighted by check counts (SUM(up checks) / SUM(total checks)).', 50, certY + 14, { width: 495, align: 'justify' });
        const portfolioDigest = crypto.createHash('sha256').update(`${docRef}:${portfolio24h.total}:${portfolio30d.total}:${now.toISOString()}`).digest('hex').slice(0, 32).toUpperCase();
        doc.fillColor('#0284C7').fontSize(7.5).font('Helvetica-Bold').text(`VERIFIED BY: PINGSNEST  |  SHA-256: ${portfolioDigest}`, 50, certY + 38, { lineBreak: false });
        // Footer page number
        doc.fillColor('#94A3B8').fontSize(7.5).font('Helvetica').text('Page 1 of 1  •  PingsNest URL Uptime & Service Group Monitoring System  •  Official Audit Report', 40, 785, { align: 'center', width: 515, lineBreak: false });
        doc.end();
    }
    catch (err) {
        console.error('[URL Monitor] Portfolio PDF Report failed:', err);
        res.status(500).send(`Failed to generate portfolio SLA PDF report: ${err.message}`);
    }
});
// â”€â”€â”€ Concurrency limiter for polling loop â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Limits simultaneous outbound pings to avoid event-loop/fd exhaustion
const MAX_CONCURRENT_PINGS = 10;
async function withConcurrencyLimit(tasks, limit) {
    const results = [];
    let idx = 0;
    async function worker() {
        while (idx < tasks.length) {
            const i = idx++;
            results[i] = await tasks[i]();
        }
    }
    const workers = Array.from({ length: Math.min(limit, tasks.length) }, worker);
    await Promise.all(workers);
    return results;
}
// In-flight target lock tracking to prevent overlapping pings across ticks
const inProgressTargetIds = new Set();
/**
 * Calculates a jittered interval (+/- 10%) per target based on target ID
 * to prevent synchronized thundering-herd scheduling stampedes.
 */
function getTargetJitteredInterval(target) {
    const base = target.interval || 60;
    if (!target.id)
        return base;
    const hash = target.id.split('').reduce((acc, c) => (acc * 31 + c.charCodeAt(0)) | 0, 0);
    const jitterPct = ((Math.abs(hash) % 21) - 10) / 100; // -10% to +10%
    return Math.max(5, Math.round(base * (1 + jitterPct)));
}
// ─── Periodic check loop (every 10s, max 10 concurrent pings) ────────────────
setInterval(async () => {
    const targets = await loadTargets(true); // force-refresh the cache each tick
    const now = Date.now();
    const due = targets.filter(t => {
        if (t.status !== 'active')
            return false;
        // Concurrency guard: skip targets currently executing a ping/retry sequence
        if (inProgressTargetIds.has(t.id))
            return false;
        const lastTime = t.lastCheck ? new Date(t.lastCheck).getTime() : 0;
        const effectiveInterval = getTargetJitteredInterval(t);
        return (now - lastTime) / 1000 >= effectiveInterval;
    });
    if (due.length === 0)
        return;
    // Lock all selected targets
    for (const t of due) {
        inProgressTargetIds.add(t.id);
    }
    const tasks = due.map(target => async () => {
        try {
            return await pingTargetWithRetries(target);
        }
        catch {
            return null;
        }
        finally {
            // Release in-flight concurrency lock
            inProgressTargetIds.delete(target.id);
        }
    });
    const results = await withConcurrencyLimit(tasks, MAX_CONCURRENT_PINGS);
    const publicAllowedIds = await loadPublicAllowedTargetIds();
    for (const result of results) {
        if (result) {
            await saveTarget(result);
            broadcastUrlTargetPing(result);
            if (filterPublicTargets([result], publicAllowedIds).length > 0) {
                broadcastPublicTargetPing(result);
            }
        }
    }
}, 10000);
// â”€â”€â”€ Housekeeping interval (every 5 minutes) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// NOTE: Raw ping deletion is now owned by slaRollup.ts (rollupYesterdayPings).
// It aggregates yesterday's pings into sla_daily_rollups BEFORE deleting them,
// guaranteeing SLA continuity even after log retention deletes older raw pings.
// This interval only cleans up 2-year-old pings that slipped past the nightly job.
setInterval(async () => {
    try {
        // Emergency backstop: remove any raw pings older than 2 years that weren't caught by nightly job
        await query(`DELETE FROM pings WHERE timestamp < NOW() - INTERVAL '2 years'`);
        // Also trim daily rollups older than 2 years (monthly rollups are kept forever)
        await query(`DELETE FROM sla_daily_rollups WHERE date < CURRENT_DATE - INTERVAL '2 years'`);
    }
    catch (err) {
        console.error('[URL Monitor] Housekeeping failed:', err);
    }
}, 5 * 60 * 1000);
// ─── System Health endpoint ─────────────────────────────────────────────────
app.get('/api/system/health', requireAuth, async (req, res) => {
    const startMs = Date.now();
    // DB health
    let dbOk = false;
    let dbPoolIdle = 0;
    let dbPoolTotal = 0;
    try {
        const { pool } = await import('./db.js');
        await pool.query('SELECT 1');
        dbOk = true;
        dbPoolIdle = pool.idleCount;
        dbPoolTotal = pool.totalCount;
    }
    catch { /* db offline */ }
    // Redis health
    const redis = await getRedisStats();
    // Memory
    const mem = process.memoryUsage();
    const memMB = Math.round(mem.rss / 1024 / 1024);
    res.json({
        db: { connected: dbOk, poolTotal: dbPoolTotal, poolIdle: dbPoolIdle },
        redis: { connected: redis.connected, memUsed: redis.memUsed },
        websocket: { clients: getClientCount() },
        uptime: Math.floor(process.uptime()),
        memoryMB: memMB,
        version: '0.1.0',
        latencyMs: Date.now() - startMs,
    });
});
// â”€â”€â”€ Catch-all: serve React SPA â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
if (fs.existsSync(distPath)) {
    app.get('*', (_req, res) => { res.sendFile(path.join(distPath, 'index.html')); });
}
// â”€â”€â”€ Bootstrap: init DB then start server â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
const startServer = () => {
    const httpServer = app.listen(PORT, () => {
        console.log(`[Server] Running on http://localhost:${PORT}`);
        console.log(`[Server] Database: ${redactConnectionUri(process.env.DATABASE_URL || '')}`);
        console.log(`[Server] Redis URL: ${redactConnectionUri(process.env.REDIS_URL || 'redis://localhost:6379')}`);
    });
    // Attach WebSocket server to the same HTTP server
    initWebSocketServer(httpServer);
};
initDb()
    .then(async () => {
    startServer();
    startSlaRollupJobs(); // start nightly + monthly SLA aggregation jobs
})
    .catch((err) => {
    console.warn('[Server] Database connection issue (starting in resilient fallback mode):', err.message);
    startServer();
});
// â”€â”€â”€ Graceful shutdown â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
process.on('SIGTERM', async () => {
    console.log('[Server] SIGTERM received â€” closing connections and shutting downâ€¦');
    try {
        const { pool } = await import('./db.js');
        await pool.end();
    }
    catch (err) {
        console.error('[Server] Error during graceful shutdown:', err.message);
    }
    process.exit(0);
});
process.on('SIGINT', async () => {
    console.log('[Server] SIGINT received â€” closing connections and shutting downâ€¦');
    try {
        const { pool } = await import('./db.js');
        await pool.end();
    }
    catch (err) {
        console.error('[Server] Error during graceful shutdown:', err.message);
    }
    process.exit(0);
});
