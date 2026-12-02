import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Every suite imports the same SQLite database module. Keep file workers
    // serial so they cannot race while initializing the shared test database.
    fileParallelism: false,
  },
});
