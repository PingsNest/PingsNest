<div align="center">

# PingsNest

### **Self-Hosted URL Monitoring, Service Groups, SLA/SLI Budgets & Status Portal**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![React](https://img.shields.io/badge/React-19-61dafb.svg?logo=react)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-6-blue.svg?logo=typescript)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-20+-green.svg?logo=node.js)](https://nodejs.org/)
[![Vite](https://img.shields.io/badge/Vite-8-646cff.svg?logo=vite)](https://vitejs.dev/)
[![Docker](https://img.shields.io/badge/Docker-Ready-2496ed.svg?logo=docker)](https://www.docker.com/)

**PingsNest** is an open-source, self-hosted HTTP/HTTPS uptime and service observability platform built with React 19, Express, PostgreSQL 16, Redis 7, and WebSockets.

</div>

---

## Key Features

### URL & Endpoint Monitoring
- **HTTP/HTTPS Uptime & Multi-Step Synthetics**: Probe single endpoints or chained multi-step scenarios with variable extraction (`{{token}}`), custom methods/headers/bodies, retries, timeouts, and ignored status codes.
- **Synthetic Assertions**: Validate HTTP status codes, response headers, JSON paths (prototype-safe), and guarded regex body matches (`node:vm` timeout + safe-regex checks).
- **SSL/TLS Certificate Inspection**: Metadata-only `tls.connect()` checks tracking expiry dates and issuers with 24-hour caching.
- **Incidents, Maintenance Windows & RCA**: Automatic outage/recovery lifecycle tracking, one-time & recurring UTC maintenance windows, and generated root-cause analysis summaries.

### Service Groups
- **Consolidated Service Health**: Group multiple independently monitored endpoints (Frontend, Backend, API Gateway, Database, Custom) under logical products with N:M membership and zero duplicate monitoring.
- **Configurable Health Policies**: `STRICT`, `CRITICAL_ONLY`, and `DEGRADED_OK` policies computing `OPERATIONAL`, `DEGRADED`, `MAJOR_OUTAGE`, `PAUSED`, and `NO_DATA` deterministically (never treating paused or unknown monitors as healthy).
- **Weighted Group Metrics**: Check-count weighted SLA (`SUM(up)/SUM(total)`), 30-day SLO error budgets using merged non-overlapping downtime intervals, aggregated latency trends, and component incident timelines.
- **Legacy Group Migration**: Automatically and idempotently migrates existing `targets."groupName"` labels into normalized `service_groups` on startup without deleting history.

### SLA & SLI Budgets
- **Custom Targets & Scan Start Date**: Configure global SLA and SLI objectives with an optional `scanStartDate` filter in `SLA & SLI`.
- **Multi-Period Breakdowns**: Weighted availability, downtime, SLA/SLI compliance, and error budgets across **Monthly**, **Quarterly**, **6-Month**, and **Yearly** windows (scoped globally, per Service Group, or per URL monitor).
- **3-Tier Rollups & PDF Reports**: Nightly/monthly PostgreSQL rollup pipeline (`pings` → `sla_daily_rollups` → `sla_monthly_rollups`) plus SHA-256-signed single-target and weighted portfolio PDF exports.

### Public Status Portal
- **Branded Status Page**: Customize title, notice, logo, support email, and visible targets (`/public-status`, `/status`, or `?public=true`), including consolidated Service Group cards.
- **Real-Time Public Stream**: Read-only, sanitized `/ws/public` WebSocket stream (only public targets, no private headers/bodies/configs) with automatic HTTP polling fallback.
- **Scoped SVG Badges & RSS Feed**: Dynamic SVG badges (`/api/status/badge/:id.svg`, `/api/status/badge/all.svg`) and RSS 2.0 incident feed (`/public-status/rss.xml`) strictly enforce `showOnPublicStatus` and `visibleTargetIds`.

### Multi-Channel Alerting
- **Notification Channels**: Route outage and recovery alerts (enriched with Service Group context) via **SMTP** (using `nodemailer@11.4.1`; works with Gmail, Office365, SendGrid, Resend, or any SMTP server), **Slack**, **Microsoft Teams** (Adaptive Card v1.4), **PagerDuty** (Events API v2), and **Custom HTTP webhooks**.
- **Delivery History**: Admin-restricted delivery log (`Alert management → Dispatch history`) with masked webhook URLs and failure details.

### Security & Administration
- **Authentication & RBAC**: Per-user salted `scrypt` password hashing, server-side sessions, mandatory first-login password change, session revocation on password change/reset/deletion, and roles (`admin`, `operator`, `viewer`).
- **Secret Protection**: AES-256-GCM encryption at rest for stored SMTP passwords; masked (`••••••••`) in API responses and preserved when unchanged.
- **Outbound & Runtime Hardening**: SSRF-safe `safeFetch()` (blocks non-HTTP(S), embedded credentials, localhost/internal hosts, private/loopback/link-local IPs, validates redirect hops manually, 1 MB read cap), login brute-force protection, authenticated internal `/ws`, sanitized `/ws/public`, CORS allowlist, CSP headers, Prometheus `/metrics`, and GitHub Actions security scanning (`npm audit`, Gitleaks, CodeQL, Trivy).

---

## Architecture Overview

```text
Synthetic Scheduler (10s tick, jittered, max 10 concurrent)
            │
            ▼
┌──────────────────────────────────────────┐
│  PingsNest Express Server (Port 3001)    │──► PostgreSQL 16
│  server/index.ts + modular engines       │──► Redis 7 (Cache & WS Pub/Sub)
└────────────────────┬─────────────────────┘
                     │ REST / /ws (auth) / /ws/public (sanitized)
                     ▼
┌──────────────────────────────────────────┐
│  PingsNest React 19 Frontend             │
│  (Vite 8 + TypeScript + Lucide Icons)    │
└──────────────────────────────────────────┘
```

### Active UI Modules (`src/components/`)
- `ServiceGroups.tsx` — Service Groups overview, detail dashboard, component management, SLA/SLO & incidents
- `UrlMonitor.tsx` — Endpoint checks, multi-step synthetics, assertions, SSL, incidents, maintenance windows, PDF exports
- `StatusPortal.tsx` & `PublicStatusPage.tsx` — Internal portal management & public real-time status page
- `SlaSettings.tsx` — Custom SLA/SLI targets, scan start date, multi-period breakdowns & error budgets
- `Settings.tsx` — Alert channels (SMTP, Slack, Teams, PagerDuty, Custom Webhook), dispatch history & themes
- `UserManagement.tsx` — Admin user provisioning, RBAC roles & password resets
- `SystemHealth.tsx` — Live PostgreSQL, Redis, WebSocket, memory & uptime diagnostics
- `WelcomePage.tsx` — First-visit overview screen

---

## Quick Start

### Prerequisites
- **Node.js** >= 20.0.0
- **npm** >= 10.0.0
- **PostgreSQL 16** (required)
- *(Optional)* **Redis 7** (caching & multi-pod WebSocket fanout)
- *(Optional)* **Docker & Docker Compose**

### 1. Configure Environment Variables

Copy `.env.example` to `.env` and set strong, unique values:

```bash
cp .env.example .env
```

Generate a 64-hex-char `ENCRYPTION_SECRET`:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

> `.env` is excluded in `.gitignore`. Never commit real secrets.

### 2. Local Development

```bash
npm install
npm run dev
```

*(Ensure environment variables from `.env` are loaded in your shell or pass `--env-file=.env` when starting the server directly with Node 20+.)*

- **Frontend**: `http://localhost:5173`
- **Backend API**: `http://localhost:3001`
- **Health Check**: `http://localhost:3001/health`
- **Initial Admin Login**: Set `INITIAL_ADMIN_USER` (default `admin`) and `INITIAL_ADMIN_PASSWORD` in `.env` before first boot. Startup fails safely if no admin user exists and `INITIAL_ADMIN_PASSWORD` is unset. You will be prompted to change the password on first login.

### 3. Production Build

```bash
npm run build:all
NODE_ENV=production node --env-file=.env dist-server/server/index.js
```

---

## Docker Compose Deployment

Ensure `.env` defines `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `ENCRYPTION_SECRET`, and (on first boot) `INITIAL_ADMIN_PASSWORD`:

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
| `DATABASE_URL` | **Yes** | — | PostgreSQL connection URI |
| `POSTGRES_DB` | Compose | — | Database name for `postgres` container |
| `POSTGRES_USER` | Compose | — | Database username for `postgres` container |
| `POSTGRES_PASSWORD` | Compose | — | Database password for `postgres` container |
| `ENCRYPTION_SECRET` | **Prod** | Ephemeral (dev) | Secret used with `scrypt` to derive the AES-256-GCM key for stored SMTP secrets |
| `ENCRYPTION_SALT` | No | Built-in salt | Optional custom salt for encryption key derivation |
| `INITIAL_ADMIN_USER` | No | `admin` | Bootstrap admin username when no admin exists |
| `INITIAL_ADMIN_PASSWORD` | **First boot** | — | Required when seeding the initial admin user (`mustChangePassword=true`) |
| `REDIS_URL` | No | `redis://localhost:6379` | Redis URL for caching & WebSocket Pub/Sub |
| `CORS_ALLOWED_ORIGINS` | No | Localhost dev origins | Comma-separated allowed CORS origins |
| `PUBLIC_BASE_URL` | No | Request host (sanitized) | Canonical base URL used in RSS feeds & status links |
| `TRUST_PROXY` | No | `false` | Set `true` behind a trusted reverse proxy |
| `ALLOW_PRIVATE_MONITOR_URLS` | No | `false` | Keep `false` to block SSRF to loopback/private/metadata IPs |
| `SMTP_ALLOW_INSECURE_TLS` | No | `false` | Keep `false` to enforce TLS certificate verification on SMTP |

---

## NPM Scripts & Tests

| Script / Command | Description |
| :--- | :--- |
| `npm run dev` | Run Vite dev server and Express backend (`tsx watch`) concurrently |
| `npm run build` | Type-check and build the React frontend (`dist/`) |
| `npm run build:server` | Compile the Express backend (`dist-server/`) |
| `npm run build:all` | Build both frontend and backend |
| `npm start` | Start compiled backend (`dist-server/server/index.js`) |
| `npm run lint` | Run `oxlint` |
| `node tests/serviceGroups.test.mjs` | Run Service Groups unit tests |
| `node tests/slaSettings.test.mjs` | Run SLA/SLI settings & error budget unit tests |
| `node tests/release1.test.mjs` | Run Release 1 privacy, SLA weighting & WS sanitization tests |

---

## Contributing

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/your-feature`)
3. Commit your changes
4. Push to your branch and open a Pull Request

---

## License

Distributed under the **MIT License**. See [`LICENSE`](./LICENSE) for details.
