import nodemailer from 'nodemailer';
import { query, encryptSecret, decryptSecret } from './db.js';
import { escapeHtml, safeFetch } from './security.js';
import { getServiceGroupsForTarget } from './serviceGroups.js';
// Per-group alert dedup window to prevent duplicate group summary notifications
const GROUP_ALERT_COOLDOWN_MS = 2 * 60 * 1000;
const recentGroupAlerts = new Map();
function shouldIncludeGroupAlert(groupId, eventType, healthStatus) {
    const now = Date.now();
    const key = `${groupId}:${eventType}:${healthStatus}`;
    const last = recentGroupAlerts.get(key) || 0;
    if (now - last < GROUP_ALERT_COOLDOWN_MS)
        return false;
    recentGroupAlerts.set(key, now);
    if (recentGroupAlerts.size > 1000) {
        for (const [k, ts] of recentGroupAlerts) {
            if (now - ts > GROUP_ALERT_COOLDOWN_MS * 5)
                recentGroupAlerts.delete(k);
        }
    }
    return true;
}
// ─── SMTP Configuration (works with AWS SES SMTP, Gmail, Office365, SendGrid, Resend) ─
export async function loadSMTPConfig() {
    try {
        const { rows } = await query(`SELECT * FROM smtp_config WHERE id = 'default'`);
        if (rows.length > 0) {
            const r = rows[0];
            return {
                isEnabled: !!r.isEnabled,
                host: r.host || '',
                port: parseInt(r.port || '587', 10),
                username: r.username || '',
                password: decryptSecret(r.password || ''),
                security: r.security || 'tls',
                fromEmail: r.fromEmail || '',
                recipientEmails: r.recipientEmails || '',
            };
        }
    }
    catch { }
    return {
        isEnabled: false,
        host: '',
        port: 587,
        username: '',
        password: '',
        security: 'tls',
        fromEmail: '',
        recipientEmails: '',
    };
}
export async function saveSMTPConfig(cfg) {
    await query(`INSERT INTO smtp_config (id, "isEnabled", host, port, username, password, security, "fromEmail", "recipientEmails", "updatedAt")
     VALUES ('default', $1, $2, $3, $4, $5, $6, $7, $8, NOW())
     ON CONFLICT (id) DO UPDATE SET
       "isEnabled" = EXCLUDED."isEnabled",
       host = EXCLUDED.host,
       port = EXCLUDED.port,
       username = EXCLUDED.username,
       password = EXCLUDED.password,
       security = EXCLUDED.security,
       "fromEmail" = EXCLUDED."fromEmail",
       "recipientEmails" = EXCLUDED."recipientEmails",
       "updatedAt" = NOW()`, [
        cfg.isEnabled,
        cfg.host,
        cfg.port,
        cfg.username,
        encryptSecret(cfg.password || ''),
        cfg.security,
        cfg.fromEmail,
        cfg.recipientEmails,
    ]);
}
export function maskDestination(raw) {
    const val = String(raw || '').trim();
    if (!val)
        return '';
    if (/^https?:\/\//i.test(val)) {
        try {
            const u = new URL(val);
            return `${u.origin}${u.pathname ? '/…' : ''}`;
        }
        catch {
            return 'URL (masked)';
        }
    }
    if (val.startsWith('SMTP:'))
        return val;
    if (val.length > 8)
        return `…${val.slice(-4)}`;
    return '…';
}
export function resolvePagerDutyTarget(raw) {
    const trimmed = raw.trim();
    if (!trimmed) {
        throw new Error('PagerDuty routing key is required.');
    }
    if (!/^https?:\/\//i.test(trimmed)) {
        return { targetUrl: 'https://events.pagerduty.com/v2/enqueue', routingKey: trimmed };
    }
    let parsed;
    try {
        parsed = new URL(trimmed);
    }
    catch {
        throw new Error('Invalid PagerDuty URL.');
    }
    const keyFromQuery = parsed.searchParams.get('routing_key')?.trim();
    if (keyFromQuery) {
        parsed.searchParams.delete('routing_key');
        return { targetUrl: parsed.toString(), routingKey: keyFromQuery };
    }
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1] || '';
    if (!last || last.toLowerCase() === 'enqueue') {
        throw new Error('PagerDuty Events v2 requires a routing key (paste your integration routing key instead of the bare enqueue URL).');
    }
    return { targetUrl: trimmed, routingKey: last };
}
function normalizeSmtpPort(port) {
    if (port === undefined || port === null || port === '')
        return 587;
    const parsed = typeof port === 'number' ? port : Number.parseInt(String(port), 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        throw new Error('SMTP port must be an integer between 1 and 65535.');
    }
    return parsed;
}
function normalizeSmtpSecurity(security) {
    if (security === 'none' || security === 'tls' || security === 'ssl')
        return security;
    return 'tls';
}
export async function sendEmailViaSMTP(subject, htmlBody, cfgOverride) {
    const cfg = cfgOverride || await loadSMTPConfig();
    if (!cfg.host || !cfg.fromEmail || !cfg.recipientEmails) {
        throw new Error('SMTP host, sender address, or recipient emails are not configured.');
    }
    const recipients = cfg.recipientEmails.split(',').map(e => e.trim()).filter(Boolean);
    if (recipients.length === 0) {
        throw new Error('No recipient email addresses specified for SMTP.');
    }
    const port = normalizeSmtpPort(cfg.port);
    const security = normalizeSmtpSecurity(cfg.security);
    const transporter = nodemailer.createTransport({
        host: cfg.host.trim(),
        port,
        secure: security === 'ssl',
        ...(security === 'tls' ? { requireTLS: true } : {}),
        ...(security === 'none' ? { ignoreTLS: true } : {}),
        ...(cfg.username
            ? { auth: { user: cfg.username, pass: cfg.password || '' } }
            : {}),
        tls: {
            rejectUnauthorized: process.env.SMTP_ALLOW_INSECURE_TLS !== 'true',
        },
    });
    const info = await transporter.sendMail({
        from: cfg.fromEmail.trim(),
        to: recipients.join(', '),
        subject,
        html: htmlBody,
    });
    if (Array.isArray(info.rejected) && info.rejected.length > 0) {
        throw new Error(`SMTP rejected recipient(s): ${info.rejected.map(String).join(', ')}`);
    }
    return { success: true, messageId: info.messageId };
}
// ─── Webhook Channels (Slack, Microsoft Teams, PagerDuty, Custom) ───────────
export async function loadWebhookChannelsConfig() {
    try {
        const { rows } = await query(`SELECT * FROM webhook_channels_config WHERE id = 'default'`);
        if (rows.length > 0) {
            const r = rows[0];
            return {
                slackUrl: r.slackUrl || '',
                teamsUrl: r.teamsUrl || '',
                pagerdutyUrl: r.pagerdutyUrl || '',
                customUrl: r.customUrl || '',
            };
        }
    }
    catch { }
    return {
        slackUrl: '',
        teamsUrl: '',
        pagerdutyUrl: '',
        customUrl: '',
    };
}
export async function saveWebhookChannelsConfig(cfg) {
    await query(`INSERT INTO webhook_channels_config (id, "slackUrl", "teamsUrl", "pagerdutyUrl", "discordUrl", "customUrl", "updatedAt")
     VALUES ('default', $1, $2, $3, '', $4, NOW())
     ON CONFLICT (id) DO UPDATE SET
       "slackUrl" = EXCLUDED."slackUrl",
       "teamsUrl" = EXCLUDED."teamsUrl",
       "pagerdutyUrl" = EXCLUDED."pagerdutyUrl",
       "discordUrl" = '',
       "customUrl" = EXCLUDED."customUrl",
       "updatedAt" = NOW()`, [cfg.slackUrl || '', cfg.teamsUrl || '', cfg.pagerdutyUrl || '', cfg.customUrl || '']);
}
// ─── Alert Dispatch History ───────────────────────────────────────────────────
export async function logAlertDispatch(item) {
    try {
        const id = `disp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        await query(`INSERT INTO alert_dispatch_history (id, module, severity, destination, title, message, status, "rawPayload", "httpStatus", timestamp)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())`, [
            id,
            item.module,
            item.severity,
            item.destination,
            item.title,
            item.message,
            item.status,
            item.rawPayload || null,
            item.httpStatus ?? null,
        ]);
    }
    catch (err) {
        console.error('[Alert Dispatch Log Error]:', err);
    }
}
export async function getAlertDispatchHistory(limit = 50) {
    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
    const { rows } = await query(`SELECT id, module, severity, destination, title, message, status, "rawPayload", "httpStatus", timestamp AS "dispatchedAt"
     FROM alert_dispatch_history
     ORDER BY timestamp DESC
     LIMIT $1`, [safeLimit]);
    return rows;
}
// ─── Unified URL Monitor Outage / Recovery / SSL Alert Dispatcher ─────────────
export async function dispatchUrlMonitorAlert(payload) {
    const isDown = payload.eventType === 'down';
    const isUp = payload.eventType === 'up';
    const severity = isDown ? 'critical' : isUp ? 'info' : 'warning';
    const label = isDown ? 'OUTAGE' : isUp ? 'RECOVERY' : 'SSL WARNING';
    const title = isDown
        ? `[OUTAGE] ${payload.targetName} is down`
        : isUp
            ? `[RECOVERY] ${payload.targetName} is back up`
            : `[SSL WARNING] ${payload.targetName} certificate expiring soon`;
    const detailsText = isDown
        ? `Endpoint ${payload.targetUrl} failed with ${payload.statusCode ? `HTTP ${payload.statusCode}` : 'connection timeout'} (${payload.statusText || 'Down'}).`
        : isUp
            ? `Endpoint ${payload.targetUrl} recovered. Downtime: ${payload.durationSec ? `${payload.durationSec}s` : 'resolved'}.`
            : `SSL certificate for ${payload.targetUrl} expires in ${payload.certExpDays ?? '?'} days.`;
    const colorHex = isDown ? '#ef4444' : isUp ? '#22c55e' : '#eab308';
    const resolvedGroups = payload.serviceGroups ?? await getServiceGroupsForTarget(payload.targetId);
    const groupSummaryLines = resolvedGroups
        .filter(g => shouldIncludeGroupAlert(g.id, payload.eventType, g.healthStatus))
        .map(g => `${g.name} (${g.role}${g.isCritical ? ', critical' : ''}) — ${g.healthStatus.replace('_', ' ')}`);
    const groupContextText = resolvedGroups.length > 0
        ? `Service Groups: ${resolvedGroups.map(g => `${g.name} [${g.role}] (${g.healthStatus.replace('_', ' ')})`).join(', ')}`
        : '';
    const whConfig = await loadWebhookChannelsConfig();
    const destinations = ([
        { type: 'slack', url: whConfig.slackUrl },
        { type: 'teams', url: whConfig.teamsUrl },
        { type: 'pagerduty', url: whConfig.pagerdutyUrl },
        { type: 'custom', url: whConfig.customUrl },
    ]).filter(d => d.url && d.url.trim().length > 0);
    const tasks = destinations.map(async (dest) => {
        try {
            let body;
            let targetUrl = dest.url.trim();
            if (dest.type === 'slack') {
                body = {
                    text: `${title}\n${detailsText}${groupContextText ? `\n${groupContextText}` : ''}`,
                    attachments: [
                        {
                            color: colorHex,
                            title,
                            text: detailsText,
                            fields: [
                                { title: 'Monitor', value: payload.targetName, short: true },
                                { title: 'Event', value: label, short: true },
                                ...(resolvedGroups.length > 0
                                    ? [{
                                            title: 'Service Group(s)',
                                            value: resolvedGroups.map(g => `${g.name} (${g.role} · ${g.healthStatus.replace('_', ' ')})`).join('\n'),
                                            short: false,
                                        }]
                                    : []),
                                { title: 'URL', value: payload.targetUrl, short: false },
                            ],
                        },
                    ],
                };
            }
            else if (dest.type === 'teams') {
                body = {
                    type: 'message',
                    attachments: [
                        {
                            contentType: 'application/vnd.microsoft.card.adaptive',
                            content: {
                                $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
                                type: 'AdaptiveCard',
                                version: '1.4',
                                body: [
                                    { type: 'TextBlock', size: 'Medium', weight: 'Bolder', text: title },
                                    { type: 'TextBlock', text: detailsText, wrap: true },
                                    {
                                        type: 'FactSet',
                                        facts: [
                                            { title: 'Monitor', value: payload.targetName },
                                            { title: 'Status', value: String(payload.statusCode ?? 'Timeout') },
                                            { title: 'Event', value: label },
                                            ...(groupContextText
                                                ? [{ title: 'Service Groups', value: resolvedGroups.map(g => `${g.name} (${g.role}: ${g.healthStatus.replace('_', ' ')})`).join(', ') }]
                                                : []),
                                        ],
                                    },
                                ],
                            },
                        },
                    ],
                };
            }
            else if (dest.type === 'pagerduty') {
                const pd = resolvePagerDutyTarget(targetUrl);
                targetUrl = pd.targetUrl;
                body = {
                    routing_key: pd.routingKey,
                    event_action: isUp ? 'resolve' : 'trigger',
                    dedup_key: `pingsnest-url-${payload.targetId}`,
                    payload: {
                        summary: resolvedGroups.length > 0 ? `${title} [${resolvedGroups.map(g => g.name).join(', ')}]` : title,
                        source: payload.targetUrl,
                        severity: isDown ? 'critical' : 'warning',
                        custom_details: {
                            details: detailsText,
                            statusCode: payload.statusCode,
                            event: label,
                            serviceGroups: resolvedGroups.map(g => ({ name: g.name, role: g.role, isCritical: g.isCritical, healthStatus: g.healthStatus })),
                            groupStateUpdates: groupSummaryLines,
                        },
                    },
                };
            }
            else {
                body = {
                    event: `url_monitor.${payload.eventType}`,
                    severity,
                    title,
                    message: detailsText,
                    target: {
                        id: payload.targetId,
                        name: payload.targetName,
                        url: payload.targetUrl,
                        statusCode: payload.statusCode,
                        durationSec: payload.durationSec,
                    },
                    serviceGroups: resolvedGroups.map(g => ({
                        id: g.id,
                        name: g.name,
                        role: g.role,
                        isCritical: g.isCritical,
                        healthStatus: g.healthStatus,
                    })),
                    timestamp: new Date().toISOString(),
                };
            }
            const res = await safeFetch(targetUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(8000),
            });
            await logAlertDispatch({
                module: `URL Monitor (${payload.targetName})`,
                severity: severity.toUpperCase(),
                destination: `${dest.type.toUpperCase()}: ${maskDestination(targetUrl)}`,
                title,
                message: res.ok ? detailsText : `HTTP ${res.status}`,
                status: res.ok ? 'DELIVERED' : 'FAILED',
                httpStatus: res.status,
            });
        }
        catch (err) {
            await logAlertDispatch({
                module: `URL Monitor (${payload.targetName})`,
                severity: severity.toUpperCase(),
                destination: `${dest.type.toUpperCase()}: ${maskDestination(dest.url)}`,
                title,
                message: err?.message || 'Webhook dispatch failed',
                status: 'FAILED',
                httpStatus: 0,
            });
        }
    });
    // SMTP Email dispatch
    tasks.push((async () => {
        try {
            const smtpCfg = await loadSMTPConfig();
            if (!smtpCfg.isEnabled || !smtpCfg.host || !smtpCfg.fromEmail || !smtpCfg.recipientEmails)
                return;
            const html = `<div style="font-family:Inter,Arial,sans-serif;padding:24px;color:#0f172a;">
          <h2 style="margin:0 0 8px;color:${colorHex};">${escapeHtml(title)}</h2>
          <p style="margin:0 0 8px;font-size:14px;line-height:1.5;">${escapeHtml(detailsText)}</p>
          ${groupContextText ? `<p style="margin:0;font-size:13px;color:#475569;">${escapeHtml(groupContextText)}</p>` : ''}
        </div>`;
            await sendEmailViaSMTP(title, html, smtpCfg);
            await logAlertDispatch({
                module: `URL Monitor (${payload.targetName})`,
                severity: severity.toUpperCase(),
                destination: `SMTP: ${smtpCfg.recipientEmails}`,
                title,
                message: detailsText,
                status: 'DELIVERED',
            });
        }
        catch (err) {
            await logAlertDispatch({
                module: `URL Monitor (${payload.targetName})`,
                severity: severity.toUpperCase(),
                destination: 'SMTP',
                title,
                message: err?.message || 'SMTP dispatch failed',
                status: 'FAILED',
            });
        }
    })());
    await Promise.allSettled(tasks);
}
