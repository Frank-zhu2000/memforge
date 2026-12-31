import { defineConfig } from "vitest/config";
import path from "node:path";

const packagesDir = path.resolve(__dirname, "packages");

export default defineConfig({
  resolve: {
    alias: {
      "@memforge/contracts": path.join(packagesDir, "contracts/src/index.ts"),
      "@memforge/domain-pack": path.join(packagesDir, "domain-pack/src/index.ts"),
      "@memforge/pii-defense": path.join(packagesDir, "pii-defense/src/index.ts"),
      "@memforge/ledger": path.join(packagesDir, "ledger/src/index.ts"),
      "@memforge/decision": path.join(packagesDir, "decision/src/index.ts"),
      "@memforge/core": path.join(packagesDir, "core/src/index.ts"),
      "@memforge/knowledge": path.join(packagesDir, "knowledge/src/index.ts"),
      "@memforge/panel": path.join(packagesDir, "panel/src/index.ts"),
      "@memforge/proxy": path.join(packagesDir, "proxy/src/index.ts"),
      "@memforge/mcp": path.join(packagesDir, "mcp/src/index.ts"),
      "@memforge/sdk": path.join(packagesDir, "sdk/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["packages/*/test/**/*.test.ts"],
    testTimeout: 15_000,
  },
});
