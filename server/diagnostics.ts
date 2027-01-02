import http from 'http';
import https from 'https';
import type { TLSSocket } from 'tls';
import { validateOutboundUrl, sanitizeCustomHeaders } from './security.js';

export const SSL_ALERT_THRESHOLDS = [30, 14, 7, 1] as const;

export interface SslThresholdDecision {
  shouldAlert: boolean;
  threshold: number | null;
  resetLastAlertDays: boolean;
}

/**
 * Determines whether an SSL expiry warning should fire for a target.
 * Fires once per threshold crossing (30d -> 14d -> 7d -> 1d) and resets when renewed > 30d.
 */
export function checkSslAlertThreshold(
  certExpDays: number | null | undefined,
  lastAlertDays: number | null | undefined,
  thresholds: readonly number[] = SSL_ALERT_THRESHOLDS
): SslThresholdDecision {
  if (typeof certExpDays !== 'number' || !Number.isFinite(certExpDays)) {
    return { shouldAlert: false, threshold: lastAlertDays ?? null, resetLastAlertDays: false };
  }

  const sortedAsc = [...thresholds].sort((a, b) => a - b);
  const maxThreshold = sortedAsc[sortedAsc.length - 1] ?? 30;

  // Certificate is healthy or renewed beyond highest threshold
  if (certExpDays > maxThreshold) {
    return {
      shouldAlert: false,
      threshold: null,
      resetLastAlertDays: typeof lastAlertDays === 'number',
    };
  }

  // Find lowest matching threshold >= certExpDays (expired certs match lowest threshold)
  const matched = sortedAsc.find(t => certExpDays <= t) ?? sortedAsc[0];
  if (typeof lastAlertDays === 'number' && matched >= lastAlertDays) {
    return { shouldAlert: false, threshold: lastAlertDays, resetLastAlertDays: false };
  }

  return { shouldAlert: true, threshold: matched, resetLastAlertDays: false };
}

/** Parses X.509 Subject Alternative Name string (e.g. "DNS:a.com, IP Address:1.2.3.4"). */
export function parseSanDomains(subjectAltName: unknown, maxEntries = 25): string[] {
  if (typeof subjectAltName !== 'string' || !subjectAltName.trim()) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of subjectAltName.split(',')) {
    const trimmed = part.trim();
    const match = /^(?:DNS|IP Address):\s*(.+)$/i.exec(trimmed);
    const value = match ? match[1].trim() : '';
    if (!value || seen.has(value.toLowerCase())) continue;
    seen.add(value.toLowerCase());
    result.push(value);
    if (result.length >= maxEntries) break;
  }
  return result;
}

export interface TimingMarks {
  startNs: bigint;
  lookupNs?: bigint;
  connectNs?: bigint;
  secureConnectNs?: bigint;
  firstByteNs?: bigint;
  isHttps: boolean;
}

export interface PhaseTimings {
  dnsLatency: number | null;
  tcpLatency: number | null;
  tlsLatency: number | null;
  ttfbLatency: number | null;
  totalLatency: number;
}

function nsToMs(delta: bigint): number {
  return Math.max(0, Math.round(Number(delta) / 1e6));
}

/** Pure delta calculation from monotonic hrtime marks. */
export function extractPhaseTimings(marks: TimingMarks): PhaseTimings {
  const dnsLatency = marks.lookupNs !== undefined ? nsToMs(marks.lookupNs - marks.startNs) : null;

  let tcpLatency: number | null = null;
  if (marks.connectNs !== undefined) {
    const tcpStart = marks.lookupNs ?? marks.startNs;
    tcpLatency = nsToMs(marks.connectNs - tcpStart);
  }

  let tlsLatency: number | null = null;
  if (marks.isHttps && marks.secureConnectNs !== undefined) {
    const tlsStart = marks.connectNs ?? marks.lookupNs ?? marks.startNs;
    tlsLatency = nsToMs(marks.secureConnectNs - tlsStart);
  }

  let ttfbLatency: number | null = null;
  if (marks.firstByteNs !== undefined) {
    const ttfbStart = marks.isHttps
      ? marks.secureConnectNs ?? marks.connectNs ?? marks.lookupNs ?? marks.startNs
      : marks.connectNs ?? marks.lookupNs ?? marks.startNs;
    ttfbLatency = nsToMs(marks.firstByteNs - ttfbStart);
  }

  const endNs = marks.firstByteNs ?? marks.secureConnectNs ?? marks.connectNs ?? marks.lookupNs ?? marks.startNs;
  return {
    dnsLatency,
    tcpLatency,
    tlsLatency,
    ttfbLatency,
    totalLatency: nsToMs(endNs - marks.startNs),
  };
}

export interface TimedProbeResult {
  statusCode: number;
  statusText: string;
  ok: boolean;
  headers: Record<string, string>;
  body: string;
  timings: PhaseTimings;
  tlsVersion: string | null;
  cipherSuite: string | null;
}

/**
 * SSRF-safe HTTP/HTTPS probe using Node http/https modules to capture real
 * DNS, TCP, TLS, and TTFB timings plus TLS version & cipher suite.
 */
export async function timedHttpProbe(
  rawUrl: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    maxBytes?: number;
    maxRedirects?: number;
  } = {}
): Promise<TimedProbeResult> {
  const maxRedirects = options.maxRedirects ?? 5;
  const maxBytes = options.maxBytes ?? 1024 * 1024;
  const timeoutMs = options.timeoutMs ?? 48_000;
  let currentUrl = rawUrl;
  let method = (options.method || 'GET').toUpperCase();
  let body = options.body;
  let reqHeaders = sanitizeCustomHeaders(options.headers || {});

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const check = await validateOutboundUrl(currentUrl);
    if (!check.ok || !check.parsed) {
      throw new Error(`Blocked outbound URL: ${check.error || 'Invalid URL'}`);
    }

    const parsed = check.parsed;
    const isHttps = parsed.protocol === 'https:';
    const mod = isHttps ? https : http;

    const single = await new Promise<TimedProbeResult & { location?: string }>((resolve, reject) => {
      const marks: TimingMarks = { startNs: process.hrtime.bigint(), isHttps };
      let tlsVersion: string | null = null;
      let cipherSuite: string | null = null;
      let settled = false;

      const finish = (err?: Error, value?: TimedProbeResult & { location?: string }) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve(value!);
      };

      const req = mod.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
          path: `${parsed.pathname}${parsed.search}`,
          method,
          headers: reqHeaders,
          agent: false, // fresh connection for accurate DNS/TCP/TLS timing
          timeout: timeoutMs,
        },
        (res) => {
          marks.firstByteNs = process.hrtime.bigint();
          if (isHttps) {
            const sock = res.socket as TLSSocket;
            if (sock && typeof sock.getProtocol === 'function') {
              tlsVersion = sock.getProtocol() || null;
              const cipher = typeof sock.getCipher === 'function' ? sock.getCipher() : null;
              cipherSuite = cipher?.name || null;
            }
          }

          const flatHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) flatHeaders[k.toLowerCase()] = v.join(', ');
            else if (v !== undefined) flatHeaders[k.toLowerCase()] = String(v);
          }

          const statusCode = res.statusCode || 0;
          const statusText = res.statusMessage || '';
          const location = typeof res.headers.location === 'string' ? res.headers.location : undefined;

          // On redirect hops, skip reading the body
          if (statusCode >= 300 && statusCode < 400 && location) {
            res.resume();
            finish(undefined, {
              statusCode,
              statusText,
              ok: false,
              headers: flatHeaders,
              body: '',
              timings: extractPhaseTimings(marks),
              tlsVersion,
              cipherSuite,
              location,
            });
            return;
          }

          let received = 0;
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => {
            if (received >= maxBytes) return;
            const remaining = maxBytes - received;
            const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
            chunks.push(slice);
            received += slice.byteLength;
            if (received >= maxBytes) {
              res.destroy();
            }
          });
          res.on('end', () => {
            finish(undefined, {
              statusCode,
              statusText,
              ok: statusCode >= 200 && statusCode < 300,
              headers: flatHeaders,
              body: Buffer.concat(chunks).toString('utf8'),
              timings: extractPhaseTimings(marks),
              tlsVersion,
              cipherSuite,
            });
          });
          res.on('close', () => {
            finish(undefined, {
              statusCode,
              statusText,
              ok: statusCode >= 200 && statusCode < 300,
              headers: flatHeaders,
              body: Buffer.concat(chunks).toString('utf8'),
              timings: extractPhaseTimings(marks),
              tlsVersion,
              cipherSuite,
            });
          });
          res.on('error', (err) => finish(err));
        }
      );

      req.on('socket', (socket) => {
        socket.once('lookup', () => {
          marks.lookupNs = process.hrtime.bigint();
        });
        socket.once('connect', () => {
          marks.connectNs = process.hrtime.bigint();
        });
        if (isHttps) {
          socket.once('secureConnect', () => {
            marks.secureConnectNs = process.hrtime.bigint();
          });
        }
      });

      req.on('timeout', () => {
        const err = new Error('Request timed out');
        (err as any).name = 'AbortError';
        req.destroy(err);
      });

      req.on('error', (err) => finish(err));

      if (body && method !== 'GET' && method !== 'HEAD') {
        req.write(body);
      }
      req.end();
    });

    if (single.statusCode >= 300 && single.statusCode < 400 && single.location) {
      currentUrl = new URL(single.location, parsed.toString()).toString();
      if (single.statusCode === 303 || hop > 0) {
        method = 'GET';
        body = undefined;
      }
      continue;
    }

    return {
      statusCode: single.statusCode,
      statusText: single.statusText,
      ok: single.ok,
      headers: single.headers,
      body: single.body,
      timings: single.timings,
      tlsVersion: single.tlsVersion,
      cipherSuite: single.cipherSuite,
    };
  }

  throw new Error(`Too many redirects (>${maxRedirects}).`);
}
