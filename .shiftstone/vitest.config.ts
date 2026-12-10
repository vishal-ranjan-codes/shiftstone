import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'tests/**/*.test.ts',
      'scripts/**/__tests__/**/*.test.ts',
      'harness/**/__tests__/**/*.test.ts',
      'packs/**/__tests__/**/*.test.ts',
    ],
    environment: 'node',
    // L3 holdout corpus must never run (or be discoverable) inside the default
    // worker-facing suite; it is invoked explicitly by the verifier ladder.
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.{idea,git,cache,output,temp}/**',
      'harness/evals/holdouts/**',
    ],
    // LOCK-A4: the default threads pool drops worker RPC calls on Windows under
    // load, surfacing as `[vitest-worker] Timeout calling "onTaskUpdate"` after
    // every test has already passed. Forked processes are heavier but reliable.
    pool: 'forks',
    minWorkers: 1,
    maxWorkers: 4,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    teardownTimeout: 60_000,
  },
});
