# MBT Global Commerce: brand guidelines

## Positioning
Quietly confident luxury across watches, leather goods, fragrance, jewelry and home. The design leaves plenty of
empty space, uses an editorial serif and fine gold hairlines. It never shouts: no exclamation marks, no countdown timers, no "SALE!!!" badges.

## Colour

| Token | Hex | Use |
|---|---|---|
| `--mbt-charcoal-900` | `#1A1A1C` | Primary dark surface, body text on ivory (16.1:1) |
| `--mbt-gold-500` | `#C9A96E` | Champagne gold. Accents, buttons and type **on charcoal** (7.8:1) |
| `--mbt-gold-700` | `#7D6236` | Gold text and links **on ivory** (5.3:1) |
| `--mbt-ivory-100` | `#FAF6EE` | Primary light surface |
| `--mbt-ivory-300` | `#E6DCCB` | Hairlines and dividers on ivory |
| `--mbt-charcoal-500` | `#5C5C61` | Secondary text on ivory (6.2:1) |

**Accessibility rule:** `#C9A96E` on ivory is 2.1:1 and fails WCAG, so on light backgrounds use it only for decoration
(hairlines, the monogram frame). Gold text on ivory always uses `--mbt-gold-700`. Ratios were checked in the build.

Proportion: roughly 60% ivory, 30% charcoal, 10% gold. Gold is the jewellery, not the outfit.

## Typography
- **Display:** Cormorant Garamond 500, for headlines, product titles and prices on product pages. Tight leading (1.05–1.15).
- **Body / UI:** Jost 400/500, for copy, navigation and buttons. Labels and buttons are uppercase with 0.18–0.32em tracking.
- Both are open-source (SIL OFL) Google Fonts. In Shopify, they're loaded from Google Fonts in `layout/theme.liquid`.

## Components
Defined in `brand/components.css` and mirrored as Shopify snippets:

| Component | CSS | Theme snippet |
|---|---|---|
| Button (primary / gold / outline) | `.mbt-btn--*` | inline classes |
| Product card | `.mbt-card` | `snippets/product-card.liquid` |
| Price | `.mbt-price` | `snippets/price.liquid` |
| Badge | `.mbt-badge` | inside `product-card` |
| Eyebrow label + gold divider | `.mbt-eyebrow`, `.mbt-divider` | inside every section |
| Input | `.mbt-input` | forms |

## Voice
Refined, precise and sensory. "Hand-finished full-grain leather" rather than "AMAZING leather bag!". Never claim
authenticity of, or affiliation with, another brand unless it is contractually true and documented.

## Logo
`brand/logo.svg`: a double-framed MBT monogram next to a spaced MBT wordmark and the line GLOBAL COMMERCE. Leave at least the
monogram's width of clear space around it. On ivory, the wordmark is charcoal; on charcoal, it is ivory.
