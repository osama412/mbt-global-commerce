# MBT Global Commerce

*AI-powered e-commerce website.*

The foundation of a luxury multi-category commerce business: a Shopify storefront, a private owner dashboard,
a Claude-powered operations engine with strict owner approvals, and a marketplace layer built around Shopify for
Amazon, Walmart and eBay.

> **Status: Stage 4, ready to deploy for review.** No live checkout, listings, purchases or marketplace
> connections. See [`docs/checklist.md`](docs/checklist.md) and the [security review](docs/security-review.md).

![Storefront prototype](docs/images/storefront-home.png)
![Owner dashboard](docs/images/dashboard-overview.png)

## What's here

| Area | Where | Notes |
|---|---|---|
| Brand system | `brand/`, [`docs/brand.md`](docs/brand.md) | Charcoal / champagne gold / ivory, Cormorant Garamond + Jost, components |
| Shopify theme | `apps/storefront-theme/` | Online Store 2.0, native checkout, native filters, customer accounts |
| Website prototype | `prototype/` | Open `prototype/index.html` in a browser |
| Owner dashboard | `apps/dashboard/` + `src/api/` | Sales, orders, inventory, research, profit, marketplaces, AI, approvals |
| Domain core | `src/core/` | Products, profit, inventory, approvals, RBAC, audit |
| AI engine | `src/ai/` | Claude services incl. supplier evaluation; propose-only, approval-gated, spending-capped |
| Operations | `src/ops/`, `src/core/ops.ts` | Scheduled jobs, emergency stop, encrypted nightly backups |
| Marketplaces | `src/marketplaces/` | Shopify adapter, order sync, live-mode guard, Amazon/Walmart/eBay stubs |
| Database | `db/migrations/`, `src/db/`, [`docs/database.md`](docs/database.md) | PostgreSQL schema, migration runner, repositories |
| Security | `src/auth/`, `src/api/`, [`docs/security.md`](docs/security.md) | Sign-in, sessions, two-step verification, roles, rate limits |
| Architecture | [`docs/architecture.md`](docs/architecture.md) | Diagram and principles |

## Quick start

```bash
nvm use                 # Node 22
npm install
cp .env.example .env    # then set MFA_ENCRYPTION_KEY: openssl rand -hex 32
npm run check           # typecheck + all tests + Shopify Theme Check
npm run dev             # owner dashboard at http://127.0.0.1:8787 (demo data)
```

On first start with no owner, development prints an **OWNER SETUP** code in the log. In production nothing is
printed: you choose a setup token yourself and put it in the `OWNER_SETUP_TOKEN` variable, then enter it in the
dashboard under "Set up owner account". Delete the variable once the owner exists.
`npm run user:create-owner` remains available for local use.

**Deploying from an iPhone:** follow [`docs/deployment-railway.md`](docs/deployment-railway.md). It covers
Railway with managed PostgreSQL, Resend email, Claude spending limits and Shopify, with monthly costs.

Without `DATABASE_URL`, development uses a local PostgreSQL-compatible database (PGlite) in `.data/`,
migrated automatically. With `DATABASE_URL`, run `npm run db:migrate` first; the server refuses to start
with pending migrations. Production requires `DATABASE_URL` and never loads demonstration data.

AI services run **offline** until credentials are present. To enable Claude, either set `ANTHROPIC_API_KEY`
in `.env`, or sign in with `ant auth login` and set `AI_ENABLED=true`.

Theme development (needs a Shopify **development** store and Shopify CLI):

```bash
shopify theme dev --path apps/storefront-theme --store your-dev-store.myshopify.com
```

## Scripts

| Command | Does |
|---|---|
| `npm run dev` / `npm run start:dev` | Owner API + dashboard from source (demo data, localhost only) |
| `npm run build` / `npm start` | Compile to `dist/` / run the compiled server (what Railway runs) |
| `npm run db:migrate:prod` | Apply migrations from the compiled build (Railway pre-deploy step) |
| `npm run notify:daily` | Email yesterday's summary to the owner (Railway cron: `notify:daily:prod`) |
| `npm run db:migrate` | Apply pending migrations in `db/migrations/` |
| `npm run db:restore -- --file F --yes-replace-all-data` | Restore an encrypted backup (needs `BACKUP_PASSPHRASE`; replaces all data) |
| `npm run backup:verify -- --file F` | Check a backup on this computer only: decrypts it, restores it into a temporary in-memory database and reports. Never connects to a database. See `docs/disaster-recovery.md` |
| `npm run email:check` | Ask Resend whether the configured key is valid (prints only its length and last 4 characters; sends no email) |
| `npm run db:seed` | Load demonstration catalog and orders (refused in production) |
| `npm run user:create-owner -- --email … --name …` | Create the first owner account |
| `npm test` | Vitest suite (no network; AI is faked) |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run lint:theme` | Shopify Theme Check on the theme |
| `npm run sync:brand` | Copy `brand/` tokens, components and fonts into the theme |
| `npm run check` | All of the above checks |

## Folder structure

```
mbt-global-commerce/
├── apps/
│   ├── dashboard/            owner dashboard (HTML/CSS/JS, served by the API)
│   └── storefront-theme/     Shopify OS 2.0 theme (layout, sections, snippets, templates, assets, locales)
├── brand/                    tokens.css, components.css, fonts, logo.svg
├── db/migrations/            PostgreSQL schema
├── docs/                     architecture, database, brand, marketplaces, checklist, policies/
├── prototype/                clickable static website prototype
├── scripts/                  sync-brand, theme-check
├── src/
│   ├── core/                 money, product, profit, inventory, rbac, approvals, audit
│   ├── auth/                 passwords (scrypt), sessions, TOTP, secret encryption
│   ├── cli/                  migrate, seed, create-owner, restore-backup
│   ├── ops/                  scheduler, standard jobs, backups
│   ├── db/                   repositories (PostgreSQL + in-memory), migration runner, demo seed
│   ├── ai/                   Claude client + services/
│   ├── marketplaces/         adapters/, order-sync, live-guard
│   └── api/                  Hono app, auth, server
└── tests/                    vitest suites (no network)
```

## Safety guarantees (enforced in code and tests)

- Checkout and payments run on Shopify's native checkout, and this code never handles card data.
- Claude never takes actions. Financial and sensitive actions become approval requests that only the owner can approve.
- An approval covers one exact payload, is single-use and expires after 72 hours. Every decision is in a tamper-evident audit log.
- Marketplace writes are dry-run in this build. A live write needs four separate switches (see `docs/marketplaces.md`).
- Figures in reports are computed in code, never by the model.
- An emergency stop in the dashboard halts Claude, scheduled jobs and execution of approved actions at once.
