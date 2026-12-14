# Marketplace integration plan

| Phase | Channel route | Preconditions | Status |
|---|---|---|---|
| 1 | **Shopify** direct (Admin GraphQL): order reads now, listing/inventory writes later | Development store + custom-app token | Order sync built; writes dry-run |
| 1 | **Amazon, Walmart, eBay via Shopify Marketplace Connect** (Shopify's app syncs catalog, inventory and orders) | Approved seller account on each marketplace, owner approval of `marketplace_connect` + app subscription | Not connected |
| 4 | Direct adapters (Amazon SP-API, Walmart Marketplace API, eBay Sell APIs) for things Marketplace Connect can't do | Approved seller account, API credentials in a secrets manager, owner approval | Stubs only (`src/marketplaces/adapters/stubs.ts`) |

## Why Marketplace Connect first
Shopify stays the single catalog. Marketplace orders flow back into Shopify, so the platform reads every channel
through one integration, and fewer credentials exist. Direct adapters come later only where a real gap is found.

## Live-mode safety
A live write needs **all** of the following, and in this build adapters refuse any live request before an approval is consumed:
1. `MARKETPLACE_LIVE_MODE=true`
2. The channel is in the approved set (seller account approved + credentials present)
3. The call carries an approval id
4. `ApprovalService.consume()` succeeds for that exact payload (owner-approved, unexpired, unused)

Before any of these are switched on:
- [ ] Seller accounts approved on each marketplace (owner)
- [ ] Category/brand approvals where required (e.g. watches and jewelry on Amazon can be gated)
- [ ] Fee schedules confirmed per category and entered in `channel_listings`
- [ ] Marketplace Connect installed on the development store first, then production, each with owner approval
