import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The PostgreSQL tests share one throwaway database and server-wide roles.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
