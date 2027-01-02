import pg from 'pg';
import crypto from 'crypto';
import { hashPassword } from './security.js';
const { Pool } = pg;
// ─── Connection Pool ──────────────────────────────────────────────────────────
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
    throw new Error('[DB] DATABASE_URL environment variable is required. Copy .env.example to .env and configure DATABASE_URL.');
}
export const pool = new Pool({
    connectionString: DATABASE_URL,
    max: 25, // up from 10 — handles concurrent API + background pollers
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    allowExitOnIdle: true, // allows graceful shutdown without hanging
});
pool.on('error', (err) => {
    console.error('[DB] Unexpected pool error:', err.message);
});
// ─── Thin query helper ────────────────────────────────────────────────────────
export async function query(sql, params) {
    const client = await pool.connect();
    try {
        const result = await client.query(sql, params);
        return { rows: result.rows, rowCount: result.rowCount };
    }
    finally {
        client.release();
    }
}
// ─── Schema bootstrap ─────────────────────────────────────────────────────────
export async function initDb() {
    console.log('[DB] Initialising schema…');
    // ── Core tables ──────────────────────────────────────────────────────────────
    await query(`
    CREATE TABLE IF NOT EXISTS targets (
      id            TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      url           TEXT NOT NULL,
      interval      INTEGER NOT NULL,
      method        TEXT NOT NULL,
      headers       TEXT,
      body          TEXT,
      "bodyEncoding" TEXT,
      status        TEXT NOT NULL,
      timeout       INTEGER NOT NULL,
      retries       INTEGER NOT NULL,
      "retryInterval" INTEGER NOT NULL,
      "groupName"   TEXT,
      "certExpiryDate" TEXT,
      "certExpDays" INTEGER,
      "lastCheck"   TEXT,
      "lastStatusCode" INTEGER,
      "lastStatusText" TEXT,
      "lastLatency" INTEGER,
      "isUp"        BOOLEAN,
      "recentPings" JSONB DEFAULT '[]'
    );
  `);
    await query(`
    CREATE TABLE IF NOT EXISTS pings (
      id          SERIAL PRIMARY KEY,
      "targetId"  TEXT NOT NULL REFERENCES targets(id) ON DELETE CASCADE,
      timestamp   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      "statusCode" INTEGER NOT NULL,
      latency     INTEGER NOT NULL,
      "isUp"      BOOLEAN NOT NULL,
      "statusText" TEXT
    );
  `);
    await query(`
    CREATE INDEX IF NOT EXISTS idx_pings_target_time
      ON pings("targetId", timestamp);
  `);
    // ── Target Schema Migrations ──────────────────────────────────────────────
    await query(`ALTER TABLE targets ADD COLUMN IF NOT EXISTS "certIssuer" TEXT;`).catch(() => { });
    await query(`ALTER TABLE targets ADD COLUMN IF NOT EXISTS "dnsLatency" INTEGER;`).catch(() => { });
    await query(`ALTER TABLE targets ADD COLUMN IF NOT EXISTS "tcpLatency" INTEGER;`).catch(() => { });
    await query(`ALTER TABLE targets ADD COLUMN IF NOT EXISTS "tlsLatency" INTEGER;`).catch(() => { });
    await query(`ALTER TABLE targets ADD COLUMN IF NOT EXISTS "ttfbLatency" INTEGER;`).catch(() => { });
    await query(`ALTER TABLE targets ADD COLUMN IF NOT EXISTS "tlsVersion" TEXT;`).catch(() => { });
    await query(`ALTER TABLE targets ADD COLUMN IF NOT EXISTS "cipherSuite" TEXT;`).catch(() => { });
    await query(`ALTER TABLE targets ADD COLUMN IF NOT EXISTS "certSanDomains" JSONB DEFAULT '[]';`).catch(() => { });
    await query(`ALTER TABLE targets ADD COLUMN IF NOT EXISTS "suppressAlertsUntil" TIMESTAMPTZ;`).catch(() => { });
    await query(`ALTER TABLE targets ADD COLUMN IF NOT EXISTS "assertions" JSONB DEFAULT '[]';`).catch(() => { });
    await query(`ALTER TABLE targets ADD COLUMN IF NOT EXISTS "ignoredStatusCodes" TEXT;`).catch(() => { });
    await query(`ALTER TABLE targets ADD COLUMN IF NOT EXISTS "showOnPublicStatus" BOOLEAN DEFAULT true;`).catch(() => { });
    await query(`ALTER TABLE pings ADD COLUMN IF NOT EXISTS "dnsLatency" INTEGER;`).catch(() => { });
    await query(`ALTER TABLE pings ADD COLUMN IF NOT EXISTS "tcpLatency" INTEGER;`).catch(() => { });
    await query(`ALTER TABLE pings ADD COLUMN IF NOT EXISTS "tlsLatency" INTEGER;`).catch(() => { });
    await query(`ALTER TABLE pings ADD COLUMN IF NOT EXISTS "ttfbLatency" INTEGER;`).catch(() => { });
    // ── URL Outage Incidents Table ─────────────────────────────────────────────
    await query(`
    CREATE TABLE IF NOT EXISTS url_incidents (
      id              TEXT PRIMARY KEY,
      "targetId"      TEXT NOT NULL REFERENCES targets(id) ON DELETE CASCADE,
      "targetName"    TEXT NOT NULL,
      "targetUrl"     TEXT NOT NULL,
      "startedAt"     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      "endedAt"       TIMESTAMPTZ,
      "durationSec"   INTEGER,
      "statusCode"    INTEGER,
      "errorReason"   TEXT,
      "isResolved"    BOOLEAN NOT NULL DEFAULT false
    );
  `);
    // ── Maintenance Windows Table ──────────────────────────────────────────────
    await query(`
    CREATE TABLE IF NOT EXISTS maintenance_windows (
      id                    TEXT PRIMARY KEY,
      "targetId"            TEXT,
      title                 TEXT NOT NULL,
      description           TEXT,
      "startTime"           TIMESTAMPTZ NOT NULL,
      "endTime"             TIMESTAMPTZ NOT NULL,
      "isActive"            BOOLEAN NOT NULL DEFAULT true,
      "createdAt"           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      -- Recurring schedule fields (added via migration below for existing DBs)
      "isRecurring"         BOOLEAN NOT NULL DEFAULT false,
      "recurringDays"       JSONB DEFAULT '[]',
      "recurringStartHHMM"  TEXT,
      "recurringEndHHMM"    TEXT
    );
  `).catch(() => { });
    // Safe migrations for existing maintenance_windows tables
    await query(`ALTER TABLE maintenance_windows ADD COLUMN IF NOT EXISTS "isRecurring" BOOLEAN NOT NULL DEFAULT false`).catch(() => { });
    await query(`ALTER TABLE maintenance_windows ADD COLUMN IF NOT EXISTS "recurringDays" JSONB DEFAULT '[]'`).catch(() => { });
    await query(`ALTER TABLE maintenance_windows ADD COLUMN IF NOT EXISTS "recurringStartHHMM" TEXT`).catch(() => { });
    await query(`ALTER TABLE maintenance_windows ADD COLUMN IF NOT EXISTS "recurringEndHHMM" TEXT`).catch(() => { });
    // ── Alert Destinations / Webhooks Table ─────────────────────────────────────
    // ── Status Portal Settings Table ──────────────────────────────────────────
    await query(`
    CREATE TABLE IF NOT EXISTS status_portal_settings (
      id            TEXT PRIMARY KEY DEFAULT 'default',
      title         TEXT DEFAULT 'PingsNest System Status',
      notice        TEXT DEFAULT '',
      "logoUrl"     TEXT DEFAULT '',
      "accentColor" TEXT DEFAULT '#00f2fe',
      "supportEmail" TEXT DEFAULT '',
      "customDomain" TEXT DEFAULT '',
      "visibleTargetIds" JSONB DEFAULT NULL,
      "updatedAt"   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `).catch(() => { });
    await query(`ALTER TABLE status_portal_settings ADD COLUMN IF NOT EXISTS "visibleTargetIds" JSONB DEFAULT NULL;`).catch(() => { });
    // ── AWS SES Configuration Table ─────────────────────────────────────────────
    // ── Generic SMTP Mail Server Configuration Table ───────────────────────────
    await query(`
    CREATE TABLE IF NOT EXISTS smtp_config (
      id               TEXT PRIMARY KEY DEFAULT 'default',
      "isEnabled"      BOOLEAN NOT NULL DEFAULT false,
      host             TEXT DEFAULT '',
      port             INTEGER DEFAULT 587,
      username         TEXT DEFAULT '',
      password         TEXT DEFAULT '',
      security         TEXT DEFAULT 'tls',
      "fromEmail"      TEXT DEFAULT '',
      "recipientEmails" TEXT DEFAULT '',
      "updatedAt"      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `).catch(() => { });
    // ── Webhook Channels Configuration Table ───────────────────────────────────
    await query(`
    CREATE TABLE IF NOT EXISTS webhook_channels_config (
      id            TEXT PRIMARY KEY DEFAULT 'default',
      "slackUrl"    TEXT DEFAULT '',
      "teamsUrl"    TEXT DEFAULT '',
      "pagerdutyUrl" TEXT DEFAULT '',
      "discordUrl"  TEXT DEFAULT '',
      "customUrl"   TEXT DEFAULT '',
      "updatedAt"   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `).catch(() => { });
    // ── Generic Cross-Module Alert Rules Table ─────────────────────────────────
    // ── Alert Dispatch Audit Log Table ─────────────────────────────────────────
    await query(`
    CREATE TABLE IF NOT EXISTS alert_dispatch_history (
      id           TEXT PRIMARY KEY,
      timestamp    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      module       TEXT NOT NULL,
      severity     TEXT NOT NULL,
      destination  TEXT NOT NULL,
      title        TEXT NOT NULL,
      message      TEXT NOT NULL,
      status       TEXT NOT NULL,
      "rawPayload" TEXT,
      "httpStatus" INTEGER
    );
  `).catch(() => { });
    await query(`ALTER TABLE alert_dispatch_history ADD COLUMN IF NOT EXISTS "rawPayload" TEXT;`).catch(() => { });
    await query(`ALTER TABLE alert_dispatch_history ADD COLUMN IF NOT EXISTS "httpStatus" INTEGER;`).catch(() => { });
    await query(`
    CREATE INDEX IF NOT EXISTS idx_url_incidents_target
      ON url_incidents("targetId", "startedAt" DESC);
  `);
    await query(`
    CREATE TABLE IF NOT EXISTS users (
      username              TEXT PRIMARY KEY,
      "passwordHash"        TEXT NOT NULL,
      role                  TEXT NOT NULL DEFAULT 'viewer',
      permissions           JSONB NOT NULL DEFAULT '[]',
      "mustChangePassword"  BOOLEAN NOT NULL DEFAULT true,
      "createdAt"           TIMESTAMPTZ DEFAULT NOW()
    );
  `);
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'viewer';`).catch(() => { });
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS permissions JSONB NOT NULL DEFAULT '[]';`).catch(() => { });
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS "mustChangePassword" BOOLEAN NOT NULL DEFAULT true;`).catch(() => { });
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS "createdAt" TIMESTAMPTZ DEFAULT NOW();`).catch(() => { });
    await query(`UPDATE users SET role='admin', permissions='["manage_users","manage_credentials","manage_alerts","manage_urls","view_logs","view_metrics"]'::jsonb WHERE username='admin';`).catch(() => { });
    await query(`
    CREATE TABLE IF NOT EXISTS sessions (
      token       TEXT PRIMARY KEY,
      username    TEXT NOT NULL REFERENCES users(username) ON UPDATE CASCADE ON DELETE CASCADE,
      "expiresAt" TIMESTAMPTZ NOT NULL
    );
  `);
    await query(`
    DO $$
    BEGIN
      ALTER TABLE sessions DROP CONSTRAINT IF EXISTS sessions_username_fkey;
      ALTER TABLE sessions ADD CONSTRAINT sessions_username_fkey FOREIGN KEY (username) REFERENCES users(username) ON UPDATE CASCADE ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN NULL;
    END $$;
  `).catch(() => { });
    // ── TimescaleDB hypertable for gateway logs ───────────────────────────────
    // ── Alert firing history ──────────────────────────────────────────────────
    // ── Multi-Account AWS Connections Table ─────────────────────────────────────
    await query(`ALTER TABLE targets ADD COLUMN IF NOT EXISTS "tenantId" TEXT NOT NULL DEFAULT 'default-tenant';`).catch(() => { });
    await query(`ALTER TABLE pings ADD COLUMN IF NOT EXISTS "tenantId" TEXT NOT NULL DEFAULT 'default-tenant';`).catch(() => { });
    await query(`ALTER TABLE pings ADD COLUMN IF NOT EXISTS "traceId" TEXT;`).catch(() => { });
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS "tenantId" TEXT NOT NULL DEFAULT 'default-tenant';`).catch(() => { });
    // ── Multi-Step Synthetics Migration ───────────────────────────────────────
    await query(`ALTER TABLE targets ADD COLUMN IF NOT EXISTS steps JSONB DEFAULT '[]';`).catch(() => { });
    // ── Seed default admin user (from INITIAL_ADMIN_PASSWORD env var) ──────────
    const initAdminUser = (process.env.INITIAL_ADMIN_USER || 'admin').trim();
    const { rows: adminRows } = await query(`SELECT username FROM users WHERE LOWER(username)=LOWER($1)`, [initAdminUser]);
    if (adminRows.length === 0) {
        const envAdminPass = process.env.INITIAL_ADMIN_PASSWORD?.trim();
        if (!envAdminPass) {
            throw new Error('[DB] No admin user exists. Set INITIAL_ADMIN_PASSWORD in .env before first startup.');
        }
        const hash = hashPassword(envAdminPass);
        const adminPermissions = JSON.stringify(['manage_users', 'manage_alerts', 'manage_urls']);
        await query(`INSERT INTO users (username, "passwordHash", role, permissions, "mustChangePassword", "createdAt")
       VALUES ($1, $2, 'admin', $3::jsonb, true, NOW()) ON CONFLICT (username) DO NOTHING`, [initAdminUser, hash, adminPermissions]);
        console.log(`[DB] Seeded initial admin user "${initAdminUser}" from INITIAL_ADMIN_PASSWORD (mustChangePassword=true)`);
    }
    // ── Global SLA / SLI Configuration Table ──────────────────────────────────
    await query(`
    CREATE TABLE IF NOT EXISTS sla_settings (
      id              TEXT PRIMARY KEY DEFAULT 'default',
      "slaTarget"     DOUBLE PRECISION NOT NULL DEFAULT 99.9,
      "sliTarget"     DOUBLE PRECISION NOT NULL DEFAULT 99.9,
      "scanStartDate" DATE DEFAULT NULL,
      "updatedAt"     TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `).catch(() => { });
    // ── SLA Daily Rollups Table ───────────────────────────────────────────────
    await query(`
    CREATE TABLE IF NOT EXISTS sla_daily_rollups (
      id                SERIAL PRIMARY KEY,
      "targetId"        TEXT NOT NULL REFERENCES targets(id) ON DELETE CASCADE,
      date              DATE NOT NULL,
      total_checks      INTEGER NOT NULL DEFAULT 0,
      up_checks         INTEGER NOT NULL DEFAULT 0,
      total_latency_ms  BIGINT NOT NULL DEFAULT 0,
      downtime_sec      INTEGER NOT NULL DEFAULT 0,
      "createdAt"       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE ("targetId", date)
    );
  `).catch(() => { });
    await query(`
    CREATE INDEX IF NOT EXISTS idx_sla_daily_target_date
      ON sla_daily_rollups("targetId", date DESC);
  `).catch(() => { });
    // ── SLA Monthly Rollups ───────────────────────────────────────────────────
    // One row per (targetId, year, month). Aggregated on 1st of each month from daily rollups.
    // Never deleted by log retention — this is the permanent long-term SLA ledger.
    await query(`
    CREATE TABLE IF NOT EXISTS sla_monthly_rollups (
      id                SERIAL PRIMARY KEY,
      "targetId"        TEXT NOT NULL REFERENCES targets(id) ON DELETE CASCADE,
      year              INTEGER NOT NULL,
      month             INTEGER NOT NULL,
      total_checks      INTEGER NOT NULL DEFAULT 0,
      up_checks         INTEGER NOT NULL DEFAULT 0,
      total_latency_ms  BIGINT NOT NULL DEFAULT 0,
      downtime_sec      INTEGER NOT NULL DEFAULT 0,
      "createdAt"       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE ("targetId", year, month)
    );
  `).catch(() => { });
    await query(`
    CREATE INDEX IF NOT EXISTS idx_sla_monthly_target_period
      ON sla_monthly_rollups("targetId", year DESC, month DESC);
  `).catch(() => { });
    // ── Service Groups Tables ─────────────────────────────────────────────────
    await query(`
    CREATE TABLE IF NOT EXISTS service_groups (
      id                   TEXT PRIMARY KEY,
      name                 TEXT NOT NULL,
      slug                 TEXT NOT NULL UNIQUE,
      description          TEXT DEFAULT '',
      "healthMode"         TEXT NOT NULL DEFAULT 'STRICT',
      "sloTarget"          DOUBLE PRECISION NOT NULL DEFAULT 99.9,
      "showOnPublicStatus" BOOLEAN NOT NULL DEFAULT true,
      "alertChannelConfig" JSONB DEFAULT NULL,
      "tenantId"           TEXT NOT NULL DEFAULT 'default-tenant',
      "createdAt"          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      "updatedAt"          TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `).catch(() => { });
    await query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_service_groups_name_ci
      ON service_groups (LOWER(TRIM(name)));
  `).catch(() => { });
    await query(`
    CREATE INDEX IF NOT EXISTS idx_service_groups_tenant
      ON service_groups ("tenantId");
  `).catch(() => { });
    await query(`
    CREATE TABLE IF NOT EXISTS service_group_targets (
      id               TEXT PRIMARY KEY,
      "serviceGroupId" TEXT NOT NULL REFERENCES service_groups(id) ON DELETE CASCADE,
      "targetId"       TEXT NOT NULL REFERENCES targets(id) ON DELETE CASCADE,
      role             TEXT NOT NULL DEFAULT 'custom',
      "isCritical"     BOOLEAN NOT NULL DEFAULT false,
      "displayOrder"   INTEGER NOT NULL DEFAULT 0,
      "createdAt"      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE ("serviceGroupId", "targetId")
    );
  `).catch(() => { });
    await query(`
    CREATE INDEX IF NOT EXISTS idx_sgt_group_order
      ON service_group_targets ("serviceGroupId", "displayOrder");
  `).catch(() => { });
    await query(`
    CREATE INDEX IF NOT EXISTS idx_sgt_target
      ON service_group_targets ("targetId");
  `).catch(() => { });
    // ── Idempotent Migration: Legacy targets."groupName" → service_groups ────
    try {
        const { rows: legacyRows } = await query(`SELECT id, TRIM("groupName") AS "groupName"
       FROM targets
       WHERE "groupName" IS NOT NULL AND TRIM("groupName") <> ''`);
        if (legacyRows.length > 0) {
            const slugify = (name) => name
                .toLowerCase()
                .trim()
                .replace(/[^a-z0-9]+/g, '-')
                .replace(/^-+|-+$/g, '') || 'group';
            const { rows: existingGroups } = await query(`SELECT id, name, slug FROM service_groups`);
            const groupByNameCi = new Map();
            const usedSlugs = new Set();
            for (const g of existingGroups) {
                groupByNameCi.set(g.name.trim().toLowerCase(), g.id);
                usedSlugs.add(g.slug.toLowerCase());
            }
            const nextOrderByGroup = new Map();
            const { rows: orderRows } = await query(`SELECT "serviceGroupId", COALESCE(MAX("displayOrder"), -1)::int AS "maxOrder"
         FROM service_group_targets
         GROUP BY "serviceGroupId"`);
            for (const r of orderRows) {
                nextOrderByGroup.set(r.serviceGroupId, Number(r.maxOrder) + 1);
            }
            let migratedGroups = 0;
            let migratedLinks = 0;
            for (const row of legacyRows) {
                const cleanName = row.groupName.trim();
                const key = cleanName.toLowerCase();
                let groupId = groupByNameCi.get(key);
                if (!groupId) {
                    const baseSlug = slugify(cleanName);
                    let slug = baseSlug;
                    let suffix = 2;
                    while (usedSlugs.has(slug)) {
                        slug = `${baseSlug}-${suffix++}`;
                    }
                    groupId = `sg-${crypto.randomUUID()}`;
                    const { rowCount } = await query(`INSERT INTO service_groups (id, name, slug, description, "healthMode", "sloTarget", "showOnPublicStatus", "tenantId")
             VALUES ($1, $2, $3, '', 'STRICT', 99.9, true, 'default-tenant')
             ON CONFLICT DO NOTHING`, [groupId, cleanName, slug]);
                    if (rowCount && rowCount > 0) {
                        migratedGroups++;
                        groupByNameCi.set(key, groupId);
                        usedSlugs.add(slug);
                    }
                    else {
                        const { rows: found } = await query(`SELECT id FROM service_groups WHERE LOWER(TRIM(name)) = LOWER($1) LIMIT 1`, [cleanName]);
                        if (!found[0])
                            continue;
                        groupId = found[0].id;
                        groupByNameCi.set(key, groupId);
                    }
                }
                const displayOrder = nextOrderByGroup.get(groupId) ?? 0;
                const { rowCount: linkCount } = await query(`INSERT INTO service_group_targets (id, "serviceGroupId", "targetId", role, "isCritical", "displayOrder")
           VALUES ($1, $2, $3, 'custom', false, $4)
           ON CONFLICT ("serviceGroupId", "targetId") DO NOTHING`, [`sgt-${crypto.randomUUID()}`, groupId, row.id, displayOrder]);
                if (linkCount && linkCount > 0) {
                    migratedLinks++;
                    nextOrderByGroup.set(groupId, displayOrder + 1);
                }
            }
            if (migratedGroups > 0 || migratedLinks > 0) {
                console.log(`[DB] Migrated legacy groups: ${migratedGroups} service group(s), ${migratedLinks} monitor link(s).`);
            }
        }
    }
    catch (err) {
        console.error('[DB] Legacy group migration error:', err?.message || err);
    }
    console.log('[DB] Schema ready.');
}
// ─── AES-256-GCM Secret Encryption Helpers ────────────────────────────────────
const rawEncSecret = process.env.ENCRYPTION_SECRET?.trim();
const encSalt = process.env.ENCRYPTION_SALT?.trim() || 'pingsnest_enc_salt_v1';
if (!rawEncSecret) {
    if (process.env.NODE_ENV === 'production') {
        throw new Error('[Security] ENCRYPTION_SECRET environment variable must be set in production.');
    }
    console.warn('[Security] ENCRYPTION_SECRET is not set — generating an ephemeral key for this dev session. Set ENCRYPTION_SECRET in .env to persist encrypted secrets across restarts.');
}
const ENCRYPTION_KEY = rawEncSecret
    ? crypto.scryptSync(rawEncSecret, encSalt, 32)
    : crypto.randomBytes(32);
export function encryptSecret(text) {
    if (!text)
        return '';
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
    let encrypted = cipher.update(text, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');
    return `${iv.toString('hex')}:${authTag}:${encrypted}`;
}
export function decryptSecret(cipherText) {
    if (!cipherText)
        return '';
    try {
        const parts = cipherText.split(':');
        if (parts.length !== 3)
            return cipherText; // Fallback if plain
        const iv = Buffer.from(parts[0], 'hex');
        const authTag = Buffer.from(parts[1], 'hex');
        const encryptedText = parts[2];
        const decipher = crypto.createDecipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
        decipher.setAuthTag(authTag);
        let decrypted = decipher.update(encryptedText, 'hex', 'utf8');
        decrypted += decipher.final('utf8');
        return decrypted;
    }
    catch {
        return cipherText;
    }
}
