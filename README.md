# VibesRidge

**Discover. Explore. Experience.** Event discovery, free ticket passes, host event management, offline QR ticket wallet, and PIN-protected gate scanner for Lesotho.

> **Stage A Security Status:** Public first-run admin claiming, demo logins, mock payment simulation, and all paid checkout / listing-fee / boost payments are disabled until a verified payment provider adapter is configured in a later stage. Free ticket registration (`M0`) remains active.

## Requirements

- **Node.js:** `22.x` (`>=22.18.0 <23.0.0`, pinned in `.nvmrc` and `package.json`)
- **npm:** `>=10.0.0` (single lockfile: `package-lock.json`)

## Setup & Installation

```bash
npm ci --legacy-peer-deps
```

Copy `.env.example` to `.env` (or export environment variables) and set a strong session signing secret for production:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Required production environment variables:

- `NODE_ENV=production`
- `SESSION_SECRET="<at-least-32-char-random-secret>"`
- `PAID_PAYMENTS_ENABLED="false"`
- `PAYMENT_PROVIDER_MODE="disabled"`
- `ENABLE_DEMO_SEED="false"`
- `ENABLE_MOCK_PAYMENT_SIMULATION="false"`
- `TRUST_PROXY="false"` (set to `1` or your proxy configuration only behind a trusted reverse proxy)

> **Important:** If you previously ran the app locally with demo seed data, delete or archive `data/vibesridge.db*` before provisioning your production database and starting in production.

## Provision a Server-Only Admin Account

Admin accounts cannot be created or claimed from the browser. Create (or rotate/promote) an admin account directly on the server:

```bash
npm run create-admin -- --email admin@yourdomain.ls --password "<min-12-char-password>" --name "Platform Admin"
```

You can also pass `ADMIN_EMAIL`, `ADMIN_PASSWORD`, and `ADMIN_NAME` via environment variables, and `--promote` to upgrade an existing user account.

## Verification Checks

```bash
npm run lint
npm test
npm run build
```

## Run Locally (Development)

```bash
npm run dev
```

For local-only sandbox testing (never allowed when `NODE_ENV=production`), you may explicitly opt into demo seed accounts (`ENABLE_DEMO_SEED="true"`) or mock simulation (`ENABLE_MOCK_PAYMENT_SIMULATION="true"`). Demo login buttons are not rendered in the UI.

## Run in Production

```bash
npm run build
NODE_ENV=production SESSION_SECRET="<32+ char secret>" npm start
```

`server.ts` serves `dist/` if present, or falls back to `compiled/`. The server listens on `PORT` (default `3000`) and initializes SQLite in `data/vibesridge.db` (or `VIBESRIDGE_DB_PATH`).

## Install on Android

1. Host the app over HTTPS with `NODE_ENV=production` and verified environment configuration.
2. Open the deployed HTTPS URL directly in **Chrome on Android**.
3. Tap **Install App** in the top bar (or Chrome's **⋮ → Install app**).
