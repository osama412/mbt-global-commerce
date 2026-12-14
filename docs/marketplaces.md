# Marketplace integration plan (Amazon, Walmart, eBay)

Nothing in this plan is switched on. Each step needs the owner's approval in the dashboard, and marketplace writes
stay in dry-run until the owner decides otherwise.

| Phase | Channel route | Preconditions | Status |
|---|---|---|---|
| 1 | **Shopify** direct (Admin GraphQL): order reads now, listing/inventory writes later | Development store + custom-app token | Order sync built (every 15 min); writes dry-run |
| 2 | **Amazon, Walmart, eBay via Shopify Marketplace Connect** (Shopify's app syncs catalog, inventory and orders) | Approved seller account on each marketplace, owner approval of `marketplace_connect` + `app_subscription` | Not connected |
| 3 | Direct adapters (Amazon SP-API, Walmart Marketplace API, eBay Sell APIs) for things Marketplace Connect can't do | Approved seller account, API credentials in sealed variables, owner approval | Stubs only (`src/marketplaces/adapters/stubs.ts`) |

## Why Marketplace Connect first
Shopify stays the single catalog. Marketplace orders flow back into Shopify, so the platform reads every channel
through one integration, and fewer credentials exist. Direct adapters come later only where a real gap is found.

## Recommended order
1. **Shopify store live** (Basic plan, Shopify checkout). The marketplaces each want a working storefront, return policy and
   order history, and Marketplace Connect runs from Shopify.
2. **eBay** first: no monthly fee needed to start, fast approval, and it suits pre-owned and luxury watches and jewelry.
3. **Walmart**: no monthly fee, but sellers must apply and be approved; approval usually needs marketplace history,
   a US business tax ID and documentation.
4. **Amazon** last: the Professional plan carries a monthly fee, and watches and fine jewelry need category approval.

Each step happens only after the owner approves the `marketplace_connect` request (and `app_subscription` if a paid plan is needed).

## Costs (checked December 2026; confirm on the linked pages before signing up)

| Marketplace | Monthly fee | Sales fee (referral / final value) | Notes | Source |
|---|---|---|---|---|
| Shopify Marketplace Connect | $0 for the first 50 synced marketplace orders a month | then 1% of each synced order, capped at $99 a month | Installed from the Shopify App Store | apps.shopify.com/marketplace-connect |
| eBay | $0 (optional Store subscriptions) | about 13.6% of the total up to $7,500 in most categories (2.35% above), plus $0.30–$0.40 per order; category rates range 2.5%–15.3% | The Jewelry & Watches rate must be confirmed on eBay's fee page before listing | ebay.com/help/selling/fees-credits-invoices/selling-fees?id=4822 |
| Walmart Marketplace | $0 | Jewelry: 20% up to $250, 5% above. Watches: 15% up to $1,500, 3% above | New-seller referral fee discounts (20–40%) apply for a limited period in 2026 | marketplace.walmart.com/pricing, marketplacelearn.walmart.com (referral fee schedule) |
| Amazon | $39.99 (Professional plan) | mostly 8%–15% by category; watches and jewelry have their own tiers | Category approval needed for watches and fine jewelry | sell.amazon.com/pricing |

The profit calculator in the dashboard takes the channel fee in basis points, so each fee above is entered once per
listing in `channel_listings` and every margin figure is computed in code.

## Account requirements (owner tasks)
- [ ] Business details ready: legal name, EIN, bank account, a phone number, a return address
- [ ] eBay business seller account (ebay.com/sl/sell)
- [ ] Walmart Marketplace application (marketplace.walmart.com)
- [ ] Amazon Seller Central Professional account (sell.amazon.com), then category approval for watches and jewelry
- [ ] Category/brand approvals where required (authenticity documents and supplier invoices)
- [ ] Fee schedules confirmed per category and entered in `channel_listings`
- [ ] Marketplace Connect installed on the development store first, then production, each with owner approval

## Live-mode safety
A live write needs **all** of the following, and in this build adapters refuse any live request before an approval is consumed:
1. `MARKETPLACE_LIVE_MODE=true`
2. The channel is in the approved set (seller account approved + credentials present)
3. The call carries an approval id
4. `ApprovalService.consume()` succeeds for that exact payload (owner-approved, unexpired, unused)
5. The emergency stop is off (`consume()` refuses while it is on)
