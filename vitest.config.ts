import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // The in-process PostgreSQL (PGlite) is slow on shared CI machines; 5 s was too tight.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Tests must never reach real services. Credentials are blanked here.
    env: { ANTHROPIC_API_KEY: "", SHOPIFY_ADMIN_ACCESS_TOKEN: "", MARKETPLACE_LIVE_MODE: "false" },
  },
});
