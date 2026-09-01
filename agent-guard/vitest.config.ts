import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const pkg = (name: string) => fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@agent-guard/core': pkg('core'),
      '@agent-guard/simulator': pkg('simulator'),
      '@agent-guard/sdk': pkg('sdk'),
    },
  },
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    environment: 'node',
    // API tests share one Postgres database and reset its schema, so files must
    // not run against it concurrently.
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
