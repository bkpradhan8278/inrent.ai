import path from "node:path";
import { defineConfig } from "vitest/config";

const TEST_DB = process.env.TEST_DATABASE_URL ?? "postgresql://inrent:inrent@localhost:5432/inrent_test";

/**
 * Integration tests against the test database (same database and migrations as packages/services:
 * don't run the suites at the same time). `pnpm test:integration`.
 */
export default defineConfig({
  // Next keeps JSX as-is (tsconfig "preserve"); the page render tests need it compiled.
  oxc: { jsx: { runtime: "automatic" } },
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname),
      "server-only": path.resolve(import.meta.dirname, "test/stubs/empty.ts"),
    },
  },
  test: {
    include: ["test/integration/**/*.test.ts"],
    environment: "node",
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    globalSetup: ["../../packages/services/test/globalSetup.ts"],
    env: {
      NODE_ENV: "test",
      INRENT_ENV: "test",
      DATABASE_URL: TEST_DB,
      REDIS_URL: process.env.TEST_REDIS_URL ?? "redis://localhost:6379/15",
      API_KEY_PEPPER: "test-pepper-0123456789abcdef0123456789abcdef",
      INTERNAL_SERVICE_SECRET: "test-internal-0123456789abcdef0123456789abcdef",
      INRENT_ENCRYPTION_KEYS: "t1:MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
      // Single-host mode: hrefFor returns internal paths unchanged.
      NEXT_PUBLIC_ROOT_DOMAIN: "",
    },
  },
});
