/// <reference types="vitest/config" />
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// During `vite dev`, calls to brokk-core are passed to a locally running
// core. In production brokk-core serves the built files itself.
const core = process.env.BROKK_CORE_URL ?? "http://localhost:8080";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // One bundle of about 890 kB (React, Radix, the pages and, from Phase 6,
    // the A2UI renderer with Lit; about 260 kB gzipped), served by
    // brokk-core on the internal network. Not split.
    chunkSizeWarningLimit: 1000,
  },
  server: {
    proxy: {
      "/api": core,
      "/auth": core,
      "/healthz": core,
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
  },
});
