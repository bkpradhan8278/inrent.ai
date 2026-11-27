import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    env: {
      NODE_ENV: "test",
      INRENT_ENV: "test",
      DATABASE_URL: "postgresql://unused:unused@localhost:1/unused",
      API_KEY_PEPPER: "test-pepper-0123456789abcdef0123456789abcdef",
      INTERNAL_SERVICE_SECRET: "test-internal-0123456789abcdef0123456789abcdef",
      INRENT_ENCRYPTION_KEYS: "t1:MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
    },
  },
});
