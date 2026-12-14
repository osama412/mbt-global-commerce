import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // Tests must never reach real services. Credentials are blanked here.
    env: { ANTHROPIC_API_KEY: "", SHOPIFY_ADMIN_ACCESS_TOKEN: "", MARKETPLACE_LIVE_MODE: "false" },
  },
});
