import { defineConfig } from "vitest/config";

// These are integration tests: each one boots an in-process Postgres (PGlite),
// runs every migration and hashes passwords with argon2. That takes a few
// seconds per test on CI runners, past Vitest's 5 second default.
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
