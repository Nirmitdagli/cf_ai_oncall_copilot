import { cloudflareTest } from "@cloudflare/vitest-plugin";
import agents from "agents/vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    agents(), // TC39 decorator transform for @callable()
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Tests never call Workers AI, so they run fully offline (no wrangler login needed).
      remoteBindings: false
    })
  ]
});
