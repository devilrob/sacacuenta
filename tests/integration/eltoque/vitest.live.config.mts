/** Author: Roberto Martin — www.getconnection.us */
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * The configuration of `npm run test:live:eltoque` ONLY. It includes the opt-in live file and nothing else, and has no
 * coverage gate. The default configuration (`vitest.config.mts`, used by `npm test`) includes `tests/**\/*.test.ts` and so can
 * never load `*.live.ts`.
 */
export default defineConfig({
  root: fileURLToPath(new URL('../../..', import.meta.url)),
  test: {
    environment: 'node',
    include: ['tests/integration/eltoque/live/**/*.live.ts'],
    passWithNoTests: true,
    coverage: { enabled: false },
  },
});
