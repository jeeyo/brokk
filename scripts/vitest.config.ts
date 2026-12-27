import { defineConfig } from "vitest/config";

// Runs only the dashboards tests, from the repository root
// (`vitest run --config scripts/vitest.config.ts`).
export default defineConfig({
  test: { include: ["scripts/**/*.test.ts"] },
});
