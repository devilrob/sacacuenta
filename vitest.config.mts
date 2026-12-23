/** Author: Roberto Martin — www.getconnection.us */
import { defineConfig } from 'vitest/config';

/**
 * Coverage gate (ARC-CALC-6, E-TEST-6): 100% statements and branches for `src/domain/calc/**`, enforced by
 * `npm test` (`vitest run`). The gate is on for every unfiltered run; a run filtered to specific test files (for
 * example `npx vitest run tests/web`) loads only part of the calc engine, so the gate is off there unless requested
 * explicitly with `--coverage.enabled`.
 */
const filteredRun = process.argv.slice(2).some((arg) => !arg.startsWith('-') && !['run', 'watch', 'dev', 'related'].includes(arg));

/**
 * Allowed item 8: test-execution scheduling only. The five files that run `next build` or start a
 * production server (directly or through `tests/ops/support/production-server.ts`) form the `production-build` project,
 * which runs one file at a time (`fileParallelism: false`, `sequence.groupOrder: 0`). Every other test file forms the
 * `unit` project (`sequence.groupOrder: 1`, default worker count). Vitest runs the two projects as separate groups, one
 * after the other and never at the same time (with Vitest 5.1.2 a single-worker project at the default group order is
 * scheduled as its own sequential group after the others, so `unit` runs first), so no test with the default 5000 ms
 * timeout shares the CPU with a concurrent production build. Both projects inherit this root configuration
 * (`extends: true`: environment, coverage gate, filtered-run behaviour); no test, timeout or assertion is changed. A new
 * test file that builds or starts the production server belongs in PRODUCTION_BUILD_FILES.
 */
const PRODUCTION_BUILD_FILES = [
  'tests/config/startup-process.test.ts',
  'tests/ops/headers.test.ts',
  'tests/ops/logging.test.ts',
  'tests/ops/preproxy-responses.test.ts',
  'tests/ops/proxy-trust.test.ts',
];

export default defineConfig({
  test: {
    environment: 'node',
    coverage: {
      enabled: !filteredRun,
      provider: 'v8',
      include: ['src/domain/calc/**'],
      reporter: ['text'],
      thresholds: { statements: 100, branches: 100 },
    },
    projects: [
      {
        extends: true,
        test: { name: 'production-build', include: PRODUCTION_BUILD_FILES, fileParallelism: false, sequence: { groupOrder: 0 } },
      },
      {
        extends: true,
        test: { name: 'unit', include: ['tests/**/*.test.ts'], exclude: PRODUCTION_BUILD_FILES, sequence: { groupOrder: 1 } },
      },
    ],
  },
});
