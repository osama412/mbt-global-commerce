# MBT Global Commerce

*AI-powered e-commerce website.*

The foundation of a luxury multi-category commerce business: a Shopify storefront, a private owner dashboard,
a Claude-powered operations engine with strict owner approvals, and a marketplace layer built around Shopify for
Amazon, Walmart and eBay.

> **Status: Sprint 1, development only.** Demo data. No live checkout, listings, purchases or marketplace
> connections. See [`docs/checklist.md`](docs/checklist.md).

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
| AI engine | `src/ai/` | 7 Claude services; propose-only, approval-gated |
| Marketplaces | `src/marketplaces/` | Shopify adapter, order sync, live-mode guard, Amazon/Walmart/eBay stubs |
| Database | `db/migrations/`, [`docs/database.md`](docs/database.md) | PostgreSQL schema |
| Architecture | [`docs/architecture.md`](docs/architecture.md) | Diagram and principles |

## Quick start

```bash
nvm use                 # Node 22
npm install
cp .env.example .env
# set OWNER_API_TOKEN in .env:  openssl rand -hex 32
npm run check           # typecheck + 133 tests + Shopify Theme Check
npm run dev             # owner dashboard at http://127.0.0.1:8787 (sign in with OWNER_API_TOKEN)
```

AI services run **offline** until credentials are present. To enable Claude, either set `ANTHROPIC_API_KEY`
in `.env`, or sign in with `ant auth login` and set `AI_ENABLED=true`.

Theme development (needs a Shopify **development** store and Shopify CLI):

```bash
shopify theme dev --path apps/storefront-theme --store your-dev-store.myshopify.com
```

## Scripts

| Command | Does |
|---|---|
| `npm run dev` / `npm start` | Owner API + dashboard (demo data, localhost only) |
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
│   ├── db/                   store (Stage 1, in-memory) + demo seed
│   ├── ai/                   Claude client + services/
│   ├── marketplaces/         adapters/, order-sync, live-guard
│   └── api/                  Hono app, auth, server
└── tests/                    133 tests across 9 suites
```

## Safety guarantees (enforced in code and tests)

- Checkout and payments run on Shopify's native checkout, and this code never handles card data.
- Claude never takes actions. Financial and sensitive actions become approval requests that only the owner can approve.
- An approval covers one exact payload, is single-use and expires after 72 hours. Every decision is in a tamper-evident audit log.
- Marketplace writes are dry-run in this build. A live write needs four separate switches (see `docs/marketplaces.md`).
- Figures in reports are computed in code, never by the model.
