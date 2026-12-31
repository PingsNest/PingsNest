<div align="center">

# PingsNest

### **Self-Hosted URL Uptime Monitoring, Status Portal & Alerting Platform**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![React](https://img.shields.io/badge/React-19-61dafb.svg?logo=react)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-6-blue.svg?logo=typescript)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-20+-green.svg?logo=node.js)](https://nodejs.org/)
[![Vite](https://img.shields.io/badge/Vite-8-646cff.svg?logo=vite)](https://vitejs.dev/)
[![Docker](https://img.shields.io/badge/Docker-Ready-2496ed.svg?logo=docker)](https://www.docker.com/)

**PingsNest** is an open-source, self-hosted HTTP/HTTPS uptime monitoring platform built with React 19, Express, PostgreSQL, Redis, and WebSockets. It tracks endpoint availability, latency, SSL certificate expiry, synthetic assertions, incidents, SLA rollups, public status pages, and multi-channel alerting in a single dashboard.

</div>

---

## Key Features

### URL & Endpoint Monitoring
- **HTTP/HTTPS Uptime & Multi-Step Synthetics**: Probe single endpoints or chained multi-step scenarios with variable extraction (`{{token}}`), custom methods/headers/bodies, retries, and timeouts.
- **Synthetic Assertions**: Validate HTTP status codes (including ignored codes), response headers, JSON paths (prototype-safe), and guarded regex body matches.
- **SSL/TLS Certificate Tracking**: Inspect certificate expiry dates and issuers with 24-hour caching.
- **Incidents, Maintenance Windows & RCA**: Automatic outage/recovery lifecycle tracking, one-time & recurring UTC maintenance windows, and generated root-cause analysis reports.
- **SLA Rollups & Exports**: Daily/monthly SLA aggregation jobs and compliance reporting.

### Public Status Portal
- **Branded Status Page**: Customize title, notice, logo, support email, and visible targets (`/public-status`, `/status`, or `?public=true`).
- **Dynamic SVG Badges & RSS Feed**: Expose per-target/overall SVG status badges (`/api/status/badge/:id.svg`) and RSS 2.0 incident feeds (`/public-status/rss.xml`), strictly scoped to publicly visible targets.

### Multi-Channel Alerting
- **Notification Channels**: Route outage, recovery, and SSL expiry alerts via **SMTP** (works with AWS SES SMTP, Gmail, Office365, SendGrid, Resend), **Slack**, **Microsoft Teams** (Adaptive Card v1.4), **PagerDuty** (Events API v2), and **Custom HTTP webhooks**.
- **Delivery History**: Inspect live delivery status (`Delivered` / `Failed`) and errors inside `Alert management → Dispatch history`.

### Security & Administration
- **Authentication & RBAC**: Per-user salted `scrypt` password hashing (with optional legacy SHA-256 auto-migration), server-side session tokens, mandatory first-login password change, session revocation on password change/reset/deletion, and role-based access (`admin`, `operator`, `viewer`).
- **Secret Protection**: AES-256-GCM encryption at rest for stored SMTP passwords; masked (`••••••••`) in API responses and preserved when omitted on update.
- **SSRF & Outbound Protections**: `safeFetch()` blocks non-HTTP(S) schemes, embedded credentials, localhost/internal hosts, private/loopback/link-local IPs (including cloud metadata `169.254.169.254`), validates redirect hops manually, sanitizes custom headers, and caps response reads at 1 MB.
- **Hardening Defaults**: Login brute-force rate limiting with timing-safe unknown-user handling, authenticated WebSocket push (`/ws`), restricted CORS (`CORS_ALLOWED_ORIGINS`), tightened CSP & security headers, `2 MB` JSON body limit, and Prometheus metrics (`/metrics`).

---

## Architecture Overview

```text
Synthetic Pings / Alert Rules
            │
            ▼
┌──────────────────────────────────────────┐
│  PingsNest Express Server (Port 3001)    │──► PostgreSQL 16
│  server/index.ts (Node.js + TypeScript)  │──► Redis (Cache & WS Pub/Sub)
└────────────────────┬─────────────────────┘
                     │ REST / Authenticated WebSocket (/ws)
                     ▼
┌──────────────────────────────────────────┐
│  PingsNest React 19 Frontend             │
│  (Vite 8 + TypeScript + Lucide Icons)    │
└──────────────────────────────────────────┘
```

### Active UI Modules (`src/components/`)
- `UrlMonitor.tsx` — Endpoint checks, synthetics, SSL, incidents, history, maintenance windows
- `StatusPortal.tsx` & `PublicStatusPage.tsx` — Internal status portal management & public status view
- `Settings.tsx` — Alert rules, notification channels (AWS SES, SMTP, webhooks), templates, history, and themes
- `UserManagement.tsx` — Admin user provisioning, RBAC roles, and password resets
- `SystemHealth.tsx` — Live PostgreSQL, Redis, WebSocket, memory, and uptime diagnostics
- `WelcomePage.tsx` — First-visit landing screen

---

## Quick Start

### Prerequisites
- **Node.js** >= 20.0.0
- **npm** >= 10.0.0
- **PostgreSQL / TimescaleDB** (required)
- *(Optional)* **Redis** (caching & multi-pod WebSocket fanout)
- *(Optional)* **Docker & Docker Compose**

### 1. Configure Environment Variables

Copy `.env.example` to `.env` and fill in strong, unique values (no credentials are hardcoded in source):

```bash
cp .env.example .env
```

Generate a 64-hex-char `ENCRYPTION_SECRET`:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

> `.env` is already excluded in `.gitignore`. Never commit real secrets.

### 2. Local Development

```bash
npm install
```

Load your environment variables from `.env` (for example via your shell or `node --env-file=.env` in Node 20+), then run:

```bash
npm run dev
```

- **Frontend**: `http://localhost:5173`
- **Backend API**: `http://localhost:3001`
- **Health Check**: `http://localhost:3001/health`
- **Initial Admin Login**: Uses `INITIAL_ADMIN_USER` (default `admin`) and `INITIAL_ADMIN_PASSWORD`. If `INITIAL_ADMIN_PASSWORD` is left blank on first boot, a random one-time password is generated and printed once to stdout (`mustChangePassword=true`).

### 3. Production Build

```bash
npm run build:all
NODE_ENV=production node --env-file=.env dist-server/server/index.js
```

---

## Docker Compose Deployment

Make sure `.env` is populated (Docker Compose requires `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, and `ENCRYPTION_SECRET`):

```bash
docker compose up -d --build
docker compose logs -f
```

- **Control Plane**: `http://localhost:3001` (or your configured `PORT`)
- **Public Status Page**: `http://localhost:3001/public-status`

---

## Environment Variables

See [`.env.example`](./.env.example) for the complete template.

| Variable | Required | Default | Description |
| :--- | :---: | :--- | :--- |
| `NODE_ENV` | No | `development` | Set to `production` to enable HSTS and strict secret checks |
| `PORT` | No | `3001` | Express HTTP server port |
| `DATABASE_URL` | **Yes** | — | PostgreSQL / TimescaleDB connection URI |
| `POSTGRES_DB` | Compose | — | Database name for `postgres` container |
| `POSTGRES_USER` | Compose | — | Database username for `postgres` container |
| `POSTGRES_PASSWORD` | Compose | — | Database password for `postgres` container |
| `ENCRYPTION_SECRET` | **Prod** | Ephemeral (dev) | Secret used with `scrypt` to derive the AES-256-GCM key for stored SES/SMTP secrets |
| `ENCRYPTION_SALT` | No | Built-in salt | Optional custom salt for encryption key derivation |
| `INITIAL_ADMIN_USER` | No | `admin` | Bootstrap admin username when no admin exists |
| `INITIAL_ADMIN_PASSWORD` | No | Random (logged once) | Bootstrap admin password (`mustChangePassword=true`) |
| `LEGACY_AUTH_SALT` | No | `""` | Set only if migrating pre-existing legacy SHA-256 password hashes |
| `REDIS_URL` | No | `redis://localhost:6379` | Redis URL for caching & WebSocket Pub/Sub |
| `CORS_ALLOWED_ORIGINS` | No | Localhost dev origins | Comma-separated allowed CORS origins |
| `PUBLIC_BASE_URL` | No | Request host (sanitized) | Canonical base URL used in RSS feeds & status links |
| `TRUST_PROXY` | No | `false` | Set `true` behind a trusted reverse proxy |
| `ALLOW_PRIVATE_MONITOR_URLS` | No | `false` | Keep `false` to block SSRF to loopback/private/metadata IPs |
| `SMTP_ALLOW_INSECURE_TLS` | No | `false` | Keep `false` to enforce TLS certificate verification on SMTP |

---

## NPM Scripts

| Script | Description |
| :--- | :--- |
| `npm run dev` | Run Vite dev server and Express backend (`tsx watch`) concurrently |
| `npm run build` | Type-check and build the React frontend (`dist/`) |
| `npm run build:server` | Compile the Express backend (`dist-server/`) |
| `npm run build:all` | Build both frontend and backend |
| `npm start` | Start compiled backend (`dist-server/server/index.js`) |
| `npm run lint` | Run `oxlint` |

---

## Contributing

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/your-feature`)
3. Commit your changes
4. Push to your branch and open a Pull Request

---

## License

Distributed under the **MIT License**. See [`LICENSE`](./LICENSE) for details.
