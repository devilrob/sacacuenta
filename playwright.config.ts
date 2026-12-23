/** Author: Roberto Martin — www.getconnection.us */
import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end audit: Chromium only, one worker, no retries. The specs start
 * their own isolated standalone server (tests/e2e/support/harness.ts) from the build that `npm run test:e2e` makes
 * first, so there is no `webServer` here. Specs are `*.spec.ts` so that Vitest (`tests/**\/*.test.ts`) never loads them.
 */
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: 'test-results',
  use: { trace: 'off', screenshot: 'off', video: 'off' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
