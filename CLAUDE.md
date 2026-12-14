# CLAUDE.md: MBT Global Commerce

Instructions for Claude Code when working in this repository.

## Non-negotiable business rules
- **Never spend money, buy inventory, publish live listings, enable a live checkout, connect a marketplace, or send
  a customer message** without the owner's explicit approval in the current conversation. In code, these actions
  must go through `ApprovalService` (`src/core/approvals.ts`); add new ones to `ACTION_POLICY`.
- Checkout and payments stay on **Shopify's native checkout**. Never build a custom payment flow or collect card data.
- AI services **propose only**. They may call `approvals.request(...)` as the `AI_AGENT` principal; they must never call
  `approve`, `reject` or `consume`, or perform the action themselves.
- Figures (money, margins, stock) are computed in code. Model output may add commentary, never numbers that get used.
- Third-party text (customers, suppliers, marketplaces) goes to the model wrapped with `untrusted()` from `src/ai/llm.ts`.
- Every model call goes through `MeteredLlm` (`src/ai/usage.ts`), which records cost and enforces the spending limits.
- Anything that spends money or runs unattended must respect the emergency stop (`EmergencyStop` in `src/core/ops.ts`);
  scheduled work goes through `Scheduler` (`src/ops/scheduler.ts`) so it is recorded in `job_runs`.
- Owner emails go through `Notifier` (`src/notify/notifier.ts`); never email customers from code without an approval.
- Marketplace writes must remain dry-run unless the `LiveModeGuard` conditions hold (see `docs/marketplaces.md`).
- Never commit secrets. Credentials come from the environment or a secrets manager; the DB stores only references.

## Engineering conventions
- TypeScript strict, ESM, Node 22. Run `npm run check` before committing; it must be green.
- Money is integer **cents**, rates are **basis points**. Use helpers in `src/core/money.ts`; never floats for money.
- Validate all external input with Zod at the boundary (API bodies/queries, model output, marketplace payloads).
- New API routes: require auth (automatic under `/api/*`) **and** a `guard("<permission>")`. Add an access-control test.
  Approval decisions and account changes also need `recentAuth` (step-up). State-changing requests are JSON only.
- Persistence goes through the repository interfaces in `src/db/repositories.ts`. Implement both the memory and
  Postgres versions and extend `tests/repositories.test.ts`. Never interpolate values into SQL; use parameters.
- People authenticate with sessions; API tokens are for service accounts only. Never log passwords, tokens or cookies.
- Every new behavior gets tests in `tests/`. Tests never touch the network: use `FakeLlm`, `FakeAdapter`, injected `fetch`.
- Schema changes: add a new numbered file in `db/migrations/` (never edit an applied one) and extend `tests/schema.test.ts`.
- Claude API: default model `claude-opus-5-5` via `CLAUDE_MODEL`; structured outputs via `betaZodOutputFormat`;
  keep the server-side refusal fallback; handle `refusal` and `max_tokens` stop reasons.

## Brand and theme
- Edit colours/type/components in `brand/` only, then `npm run sync:brand`. Do not hand-edit `assets/mbt-brand.css`.
- Champagne gold `#C9A96E` fails contrast on ivory; use `--mbt-gold-700` for gold text on light surfaces.
- Theme must pass `npm run lint:theme` with 0 errors. Keep the theme free of remote assets.
- Voice: refined, understated, no exclamation marks, no claims of affiliation with other brands.

## Layout
`src/core` domain, `src/ai` Claude services, `src/marketplaces` integrations, `src/api` HTTP, `src/db` persistence, `src/ops` scheduler/jobs/backups,
`apps/storefront-theme` Shopify theme, `apps/dashboard` owner UI, `prototype/` static mockups, `docs/` documentation.
