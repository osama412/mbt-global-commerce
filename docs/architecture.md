# Architecture

## System diagram

```mermaid
flowchart LR
  subgraph Customers
    C[Shoppers]
  end

  subgraph Shopify["Shopify (system of record for catalog, customers, checkout)"]
    TH["MBT Maison theme<br/>apps/storefront-theme"]
    CO["Shopify Checkout + Payments<br/>(native, PCI-compliant)"]
    ADM["Shopify Admin API<br/>(GraphQL)"]
    MC["Shopify Marketplace Connect<br/>(Amazon · Walmart · eBay)"]
  end

  subgraph Marketplaces
    AMZ[Amazon]
    WMT[Walmart]
    EBY[eBay]
  end

  subgraph Platform["MBT platform (this repo, private)"]
    API["Owner API · Hono<br/>src/api (auth, RBAC, CSP)"]
    DASH["Owner dashboard<br/>apps/dashboard"]
    CORE["Core domain<br/>src/core: products, profit,<br/>inventory, approvals, RBAC, audit"]
    SYNC["Marketplace layer<br/>src/marketplaces: adapters,<br/>order sync, live-mode guard"]
    AI["AI operations engine<br/>src/ai: 7 Claude services"]
    DB[("PostgreSQL<br/>db/migrations")]
  end

  CL["Claude API<br/>(claude-opus-5-5)"]
  OWN((Owner))

  C --> TH --> CO
  TH -. Storefront data .- ADM
  MC <--> AMZ & WMT & EBY
  ADM <--> MC
  SYNC -- read orders / dry-run writes --> ADM
  SYNC -. Stage 4, after seller approval .-> AMZ & WMT & EBY
  OWN --> DASH --> API
  API --> CORE & AI & SYNC
  CORE --> DB
  SYNC --> CORE
  AI -- drafts & proposals --> CORE
  AI <--> CL
  CORE -- "approval requests" --> DASH
```

## Principles

1. **Shopify owns money movement.** Checkout and payments run on Shopify's native, PCI-compliant checkout. The
   theme never touches card data, and the platform never charges anyone.
2. **AI proposes, the owner disposes.** Claude services only draft and recommend. Any action that is
   financial (purchase orders, price changes, refunds, ad spend, app subscriptions) or sensitive (publishing
   listings, connecting marketplaces, enabling live checkout, messaging customers, changing credentials) becomes an
   `ApprovalRequest`. Only the owner can approve it.
3. **Approvals are bound, single-use and expiring.** An approval covers the SHA-256 hash of the exact payload. The code that
   performs the action calls `ApprovalService.consume()`, which rejects changed payloads, wrong actions, expired
   approvals and reuse. Every step goes into a hash-chained audit log.
4. **Numbers come from code, words from Claude.** Margins, fees, stock levels and P&L are computed
   deterministically in integer cents. Claude writes commentary and copy, and never the figures.
5. **Untrusted text is data.** Customer messages and supplier notes are wrapped in `<untrusted_data>` and the
   model is told to ignore instructions inside them. Its output is also validated against a schema.
6. **Live marketplace writes need four independent switches.** These are `MARKETPLACE_LIVE_MODE=true`, an approved and credentialed
   channel, an approval id, and a consumed matching approval. In this build all writes are dry-run.
7. **Deny by default.** Every API route requires a bearer token and an explicit permission. Cost data is hidden
   from roles without `finance:read`.

## Components

| Path | Responsibility |
|---|---|
| `src/core/product.ts` | Product schema (SKU, costs, price, fees, inventory, fulfilment, status) and status machine |
| `src/core/profit.ts` | Unit economics, marketplace fees, minimum price for target margin, P&L aggregation |
| `src/core/inventory.ts` | Available-to-sell, reorder point, days of cover, reserve/fulfil/release |
| `src/core/approvals.ts` | Approval workflow and action policy |
| `src/core/rbac.ts` | Roles (owner, manager, analyst, ai_agent) and the permission matrix |
| `src/core/audit.ts` | Hash-chained audit log with secret redaction |
| `src/db/` | Repository interfaces with PostgreSQL and in-memory implementations, migration runner, demo seed |
| `src/auth/` | Passwords (scrypt), sessions, TOTP two-step verification, secret encryption, user management |
| `db/migrations/` | PostgreSQL schema (validated in tests with PGlite) |
| `src/ai/` | Claude client (structured outputs, refusal fallback, offline mode) + 7 services |
| `src/marketplaces/` | Adapter interface, Shopify adapter, Amazon/Walmart/eBay stubs, order sync, live-mode guard |
| `src/api/` | HTTP API for the owner dashboard |
| `apps/dashboard/` | Owner dashboard (vanilla JS, strict CSP) |
| `apps/storefront-theme/` | Shopify Online Store 2.0 theme |
| `brand/` | Design tokens, components, fonts, logo |
| `prototype/` | Clickable static website prototype |

## AI services

| Service | Claude does | Code does | Approval raised |
|---|---|---|---|
| Product research | Scores demand, brand fit, risk | Margin math, 30% floor veto | none (advisory) |
| Listing generation | Writes title, copy, SEO | Price/qty from DB, compliance filter | `publish_listing` |
| Inventory monitoring | (none) | Alerts, reorder qty, PO cap | `purchase_order` |
| Order monitoring | (none) | Stuck / high-value / refund / loss flags | none |
| Customer support drafts | Drafts reply, classifies intent | Wraps customer text as untrusted | `customer_message_send` |
| Marketing recommendations | Proposes campaigns | Rejects unknown SKUs and over-cap budgets | `ad_spend` |
| Daily financial report | Writes commentary | Computes every figure | none |

Model: `claude-opus-5-5` (configurable via `CLAUDE_MODEL`) with server-side refusal fallback enabled. Without
`ANTHROPIC_API_KEY` the engine runs offline: the deterministic services still work, and the generative ones report `offline`.
