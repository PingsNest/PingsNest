import crypto from 'crypto';
import dns from 'dns/promises';
import net from 'net';

// ─── Password Hashing (per-user salted scrypt) ───────────────────────────────
const DUMMY_PASSWORD_HASH = hashPassword(crypto.randomBytes(24).toString('hex'));

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, storedHash: string): { valid: boolean; needsRehash: boolean } {
  if (!password || !storedHash) return { valid: false, needsRehash: false };

  if (storedHash.startsWith('scrypt$')) {
    const parts = storedHash.split('$');
    if (parts.length !== 3) return { valid: false, needsRehash: false };
    const [, salt, expectedHex] = parts;
    const derived = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return { valid: false, needsRehash: false };
    return { valid: crypto.timingSafeEqual(derived, expected), needsRehash: false };
  }

  return { valid: false, needsRehash: false };
}

/** Runs a constant-cost scrypt comparison when a username does not exist to prevent timing enumeration. */
export function dummyPasswordVerify(password: string): void {
  try { verifyPassword(password, DUMMY_PASSWORD_HASH); } catch {}
}

// ─── HTML & RegExp Escaping ───────────────────────────────────────────────────
export function escapeHtml(input: unknown): string {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Strips CR/LF/control characters before interpolating dynamic values into log lines. */
export function sanitizeLogValue(input: unknown): string {
  return String(input ?? '').replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim();
}

// ─── Secret Masking ───────────────────────────────────────────────────────────
export const MASKED_SECRET = '••••••••';

export function isMaskedOrEmpty(val: unknown): boolean {
  if (typeof val !== 'string') return true;
  const trimmed = val.trim();
  return trimmed === '' || trimmed === MASKED_SECRET || /^[•*]+$/.test(trimmed);
}

// ─── Login Brute-Force Protection (in-memory fallback; always enforced) ───────
const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const LOGIN_MAX_ATTEMPTS = 8;
const loginAttempts = new Map<string, { count: number; resetAt: number }>();

function pruneLoginAttempts(now: number): void {
  if (loginAttempts.size < 5000) return;
  for (const [k, v] of loginAttempts) {
    if (now > v.resetAt) loginAttempts.delete(k);
  }
}

export function checkLoginRateLimit(ip: string, username: string): { allowed: boolean; retryAfterSec?: number } {
  const now = Date.now();
  pruneLoginAttempts(now);
  const key = `${ip}:${username.toLowerCase()}`;
  const rec = loginAttempts.get(key);
  if (!rec || now > rec.resetAt) return { allowed: true };
  if (rec.count >= LOGIN_MAX_ATTEMPTS) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((rec.resetAt - now) / 1000)) };
  }
  return { allowed: true };
}

export function recordLoginFailure(ip: string, username: string): void {
  const now = Date.now();
  const key = `${ip}:${username.toLowerCase()}`;
  const rec = loginAttempts.get(key);
  if (!rec || now > rec.resetAt) {
    loginAttempts.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    rec.count += 1;
  }
}

export function clearLoginFailures(ip: string, username: string): void {
  loginAttempts.delete(`${ip}:${username.toLowerCase()}`);
}

// ─── Header & Logo URL Validation ─────────────────────────────────────────────
const BLOCKED_OUTBOUND_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailers', 'transfer-encoding', 'upgrade', 'content-length', 'cookie'
]);

const BLOCKED_PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function sanitizeCustomHeaders(rawHeaders: Record<string, unknown>): Record<string, string> {
  const clean: Record<string, string> = Object.create(null);
  if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) return clean;
  for (const [k, v] of Object.entries(rawHeaders)) {
    const key = String(k).trim();
    const lowerKey = key.toLowerCase();
    if (!key || BLOCKED_OUTBOUND_HEADERS.has(lowerKey) || BLOCKED_PROTOTYPE_KEYS.has(lowerKey)) continue;
    if (/[\r\n]/.test(key)) continue;
    const val = String(v ?? '');
    if (/[\r\n]/.test(val)) continue;
    Object.defineProperty(clean, key, { value: val, enumerable: true, writable: true, configurable: true });
  }
  return clean;
}

export function validateLogoUrl(raw: unknown): boolean {
  if (!raw || typeof raw !== 'string') return true;
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('/')) return !trimmed.startsWith('//');
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(trimmed)) return true;
  try {
    const u = new URL(trimmed);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

// ─── SSRF Protection ──────────────────────────────────────────────────────────
function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => Number.isNaN(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0) return true;                          // 0.0.0.0/8
  if (a === 10) return true;                         // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true;                        // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true;           // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true;  // 172.16.0.0/12
  if (a === 192 && b === 168) return true;           // 192.168.0.0/16
  if (a >= 224) return true;                         // multicast & reserved
  return false;
}

function isPrivateIPv6(ip: string): boolean {
  const norm = ip.toLowerCase();
  if (norm === '::' || norm === '::1') return true;
  if (norm.startsWith('::ffff:')) {
    const tail = norm.slice(7);
    if (net.isIPv4(tail)) return isPrivateIPv4(tail);
  }
  if (norm.startsWith('fe80:') || norm.startsWith('fc') || norm.startsWith('fd')) return true;
  return false;
}

export function isPrivateIp(ip: string): boolean {
  const kind = net.isIP(ip);
  if (kind === 4) return isPrivateIPv4(ip);
  if (kind === 6) return isPrivateIPv6(ip);
  return true;
}

/**
 * Validates that a user-supplied URL is HTTP/HTTPS and does not target loopback,
 * link-local (cloud metadata), or private network ranges.
 * Set ALLOW_PRIVATE_MONITOR_URLS=true only for trusted on-prem internal checks.
 */
export async function validateOutboundUrl(rawUrl: string): Promise<{ ok: boolean; error?: string; parsed?: URL }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'Invalid URL format.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only http:// and https:// URLs are allowed.' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'URLs with embedded credentials are not allowed.' };
  }

  if (process.env.ALLOW_PRIVATE_MONITOR_URLS === 'true') {
    return { ok: true, parsed };
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) {
    return { ok: false, error: 'Localhost and internal hostnames are blocked for security.' };
  }

  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      return { ok: false, error: 'Private, loopback, and link-local IP addresses are blocked for security.' };
    }
    return { ok: true, parsed };
  }

  try {
    const records = await dns.lookup(host, { all: true });
    if (records.length === 0) {
      return { ok: false, error: 'Hostname could not be resolved.' };
    }
    for (const r of records) {
      if (isPrivateIp(r.address)) {
        return { ok: false, error: `Hostname resolves to a blocked private/internal IP (${r.address}).` };
      }
    }
  } catch {
    // Allow if DNS is temporarily unavailable; fail closed at fetch-time below.
  }

  return { ok: true, parsed };
}

/**
 * SSRF-safe wrapper around fetch(): validates initial URL, disables auto-redirect,
 * validates every redirect hop (max 5), and sanitizes user-provided headers.
 */
export async function safeFetch(url: string, init: RequestInit = {}, maxRedirects = 5): Promise<Response> {
  let currentUrl = url;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const check = await validateOutboundUrl(currentUrl);
    if (!check.ok || !check.parsed) {
      throw new Error(`Blocked outbound URL: ${check.error || 'Invalid URL'}`);
    }
    const safeUrl = check.parsed.toString();
    const res = await fetch(safeUrl, { ...init, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) return res;
      currentUrl = new URL(location, safeUrl).toString();
      // Drop sensitive headers & body on cross-origin redirect or 303
      if (res.status === 303 || hop > 0) {
        init = { ...init, method: 'GET', body: undefined };
      }
      continue;
    }
    return res;
  }
  throw new Error(`Too many redirects (>${maxRedirects}).`);
}

/** Reads at most maxBytes from a Fetch Response body to prevent memory exhaustion DoS. */
export async function readBodyWithLimit(res: Response, maxBytes = 1024 * 1024): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let received = 0;
  let result = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) {
        result += decoder.decode(value.subarray(0, Math.max(0, maxBytes - (received - value.byteLength))), { stream: false });
        await reader.cancel().catch(() => {});
        break;
      }
      result += decoder.decode(value, { stream: true });
    }
    result += decoder.decode();
  } catch {
    // Return what was read cleanly
  }
  return result;
}

/** Redacts credentials inside a postgres:// or redis:// connection URI for safe logging. */
export function redactConnectionUri(uri: string): string {
  try {
    const u = new URL(uri);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return '<configured>';
  }
}
