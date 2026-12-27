// drizzle-kit settings for `pnpm --filter @brokk/db generate`. Generating
// needs no database: it compares the schema files with the last snapshot.
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema/index.ts",
  out: "./migrations",
});
