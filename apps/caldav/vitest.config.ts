import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
    // The database tests share one throwaway database.
    fileParallelism: false,
  },
});
