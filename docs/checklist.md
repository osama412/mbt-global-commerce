# Development checklist

Legend: ✅ done and tested · 🟡 built, not yet connected to a real service · ⬜ not started · 🔒 needs owner approval/action

## Stage 0: Foundation
- ✅ Project structure, git, TypeScript (strict), Vitest, Node 22 (`.nvmrc`)
- ✅ Environment template (`.env.example`); `.env` ignored
- ✅ README, CLAUDE.md, architecture/database/marketplace docs
- 🔒 Create the private GitHub repo `mbt-global-commerce` and push (GitHub not connected to the build session)
- ✅ CI workflow (`.github/workflows/ci.yml`) runs `npm run check` on every push and pull request

## Stage 1: Brand, domain, tests (this sprint)
- ✅ Brand tokens (charcoal / champagne gold / ivory), contrast-checked; Cormorant Garamond + Jost self-hosted
- ✅ Reusable components (button, card, price, badge, input, eyebrow, divider) shared by theme, prototype and dashboard
- ✅ Product model with all 13 required fields + validation
- ✅ Profit engine (unit economics, fees, min price for margin, P&L)
- ✅ Inventory engine (ATS, reorder point, days of cover, reserve/fulfil/release)
- ✅ Approval workflow (owner-only, payload-bound, single-use, expiring) + hash-chained audit log
- ✅ RBAC (owner, manager, analyst, ai_agent), deny by default
- ✅ PostgreSQL schema, validated against real Postgres in tests
- ✅ Idempotent order sync; Shopify order reader (GraphQL, paginated)
- ✅ 7 AI services with approval gating, prompt-injection fencing and offline mode
- ✅ Owner API + dashboard (overview, orders, inventory, research, profit, marketplaces, AI, approvals)
- ✅ Shopify OS 2.0 theme: home, collections with native filtering, product, search, cart → native checkout, accounts, about, contact, 404, password, gift card. Theme Check: 0 errors/warnings
- ✅ Clickable website prototype (`prototype/`)
- ✅ 133 automated tests: product data, inventory, profit, order sync, access control, approvals, security, AI, schema

## Stage 2: Persistence, authentication and access control
- ✅ PostgreSQL repositories for catalog, stock, orders, approvals, audit log, users, sessions, tokens, rate limits
- ✅ Migration runner (`npm run db:migrate`), transactional and lock-protected; migration 002
- ✅ Contract tests: in-memory and PostgreSQL repositories agree to the cent
- ✅ Email + password sign-in (scrypt), server-side sessions (HttpOnly, Secure, SameSite=Strict), idle and absolute expiry
- ✅ Account lockout, no user enumeration, optional TOTP two-step verification (secrets encrypted at rest)
- ✅ Step-up re-authentication for approvals and user management
- ✅ Owner user management: invite, change role, deactivate, reset password, sign out everywhere, service-account API tokens
- ✅ CSRF protection (same-origin JSON only), dashboard rate limits (per IP, per email, per user, AI, sensitive)
- ⬜ Structured logging without PII; log shipping
- ✅ Password reset by email (Resend; free plan is enough)
- ✅ Hosting prepared: Railway config (`railway.json`), managed PostgreSQL, health check, pre-deploy migrations

## Stage 3: iPhone operations (this stage)
- ✅ One-time owner setup from the browser (setup code in the server log; no terminal)
- ✅ Two-step verification mandatory for owners and managers; tappable authenticator link
- ✅ Password reset and owner alerts by email (Resend), approval-request emails, daily summary
- ✅ Claude usage metering with monthly and daily spending limits, 80 % alert, usage page
- ✅ Shopify: Dev Dashboard client credentials, read-only connection check, order import, signed webhooks
- ✅ Mobile dashboard: bottom tab bar, card tables, Add to Home Screen (PWA manifest and icons)
- ✅ Production start-up checks (refuses unsafe configuration); deployment guide with costs
- 🔒 Subscribe to Railway Hobby and deploy (**spends money**; makes the sign-in page reachable)
- 🔒 Add Anthropic API credit and set a Console spend limit (**spends money**)
- 🔒 Verify a sending domain in Resend (needs a domain you own)

## Stage 3b: Shopify development store
- 🔒 Create a Shopify **development** store (free, no live checkout)
- 🔒 Create a Dev Dashboard app with read scopes (`read_orders`, `read_products`, `read_inventory`); client ID and secret go in Railway Variables
- ⬜ Upload theme via Shopify CLI (`shopify theme dev --path apps/storefront-theme`)
- ⬜ Configure menus (`main-menu`, `footer`, `customer-care`), collections, Search & Discovery filters
- ⬜ Paste reviewed policy texts into Settings → Policies
- ⬜ Implement approved Shopify writes (`productSet`, `inventorySetQuantities`) behind `LiveModeGuard`
- ✅ Scheduled jobs: order sync (15 min), inventory monitor (daily), financial report (daily)

## Stage 4: Deployment preparation (this stage)
- ✅ Owner setup with an owner-chosen `OWNER_SETUP_TOKEN`; nothing secret printed in production logs; optional `OWNER_EMAIL` binding
- ✅ `MFA_ENCRYPTION_KEY` accepts a long passphrase (no terminal needed to generate it)
- ✅ Scheduler with exactly-once slots, activity log and job history in the dashboard
- ✅ Emergency stop (owner or manager) and resume (owner, with step-up); fails closed; emailed and audited
- ✅ Claude spending limits hardened: worst-case reservation, output cap, single construction path, one replica
- ✅ Supplier evaluation (scored in code, Claude can only lower the verdict) feeding `supplier_onboard` approvals
- ✅ Encrypted nightly backup by email, on-demand download, restore command
- ✅ iPhone deployment guide with every variable; marketplace roadmap with fees; [security review](security-review.md)
- 🔒 Subscribe to Railway Hobby and deploy (**spends money**)
- ⬜ Optional: Railway Pro for platform volume backups (**spends money**)

## Stage 5: Marketplaces
- 🔒 Apply for Amazon / Walmart / eBay seller accounts (and category approvals for watches/jewelry)
- 🔒 Approve installing Shopify Marketplace Connect (an app subscription is a financial action)
- ⬜ Confirm per-category fee schedules; load into `channel_listings`
- ⬜ Direct adapters only where Marketplace Connect falls short

## Stage 6: Launch readiness. Every item needs owner approval
- 🔒 Legal review of policies; business entity, tax registration and sales-tax settings
- 🔒 Choose a Shopify plan and enable Shopify Payments (**spends money / enables live checkout**)
- 🔒 First inventory purchase orders (**spends money**)
- 🔒 Publish first listings (**live listings**)
- ⬜ Accessibility audit (WCAG 2.2 AA), performance budget, analytics with consent
- ⬜ Penetration test of the owner API before exposing it beyond localhost

## Not done in this sprint, on purpose
No money was spent, no inventory bought, no listings published, no checkout deployed, and no marketplace contacted.
