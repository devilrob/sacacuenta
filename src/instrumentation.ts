/** Author: Roberto Martin — www.getconnection.us */

/**
 * The startup migration gate (ARC-DB-2: migrations are applied at startup, before serving).
 *
 * Next awaits `register()` while it prepares the server, so no HTTP request is answered until the migrations have
 * completed, and a rejection here stops the start instead of letting an unmigrated server come up. The hook only
 * orchestrates: the SQL and every migration rule live in `src/server/db/migrate.ts`.
 *
 * It deliberately does NOT validate configuration. The earlier `instrumentation.ts` was removed in
 * Because it ran `loadConfigOrExit` on an environment Next had already normalised (`PORT=3216x` became
 * 3216) and validated the configuration a second time; configuration is validated exactly once, by the pre-Next
 * launcher (`src/server/config/preflight.mts`). This hook only READS the already-validated `DATA_DIR` through the
 * existing runtime reader, never touches `PORT` or any other variable, and reads `NEXT_RUNTIME` only for the
 * framework's own runtime guard.
 *
 * Node runtime only: the branch below is removed from the Edge bundle at build time, so the SQLite driver is never
 * loaded there. The modules are imported lazily for the same reason.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    try {
      // Fix the already-checked ADS_ENABLED for this process before any other startup step or request.
      const { captureAdsFlagAtStartup } = await import('./server/ads/flag');
      captureAdsFlagAtStartup();
      const { readRuntimeConfig } = await import('./server/config');
      const { migrateOnStartup } = await import('./server/db/migrate');
      const result = await migrateOnStartup({ dataDir: readRuntimeConfig().dataDir });
      if (result.status === 'database_unavailable') {
        // Not fatal by design (see migrateOnStartup): `/ready` reports the failing checks with 503. One redacted line, no path.
        // Through the one application logger (a `system` record: no request exists at startup).
        const { logger } = await import('./server/log');
        logger.error('startup migrations skipped: database unavailable', { code: result.code });
      }
      // The sessions of the Owner end with the process that opened them. Not fatal: without this the first request of the panel does it, and nobody passes before.
      const { announceAdminProtection, closeEarlierAdminSessions } = await import('./server/admin/startup');
      announceAdminProtection();
      if (result.status !== 'database_unavailable') closeEarlierAdminSessions();
      // Only with RATE_PROVIDER=eltoque: keeps the rates up to date in the background, so no visitor waits for the provider.
      const { startProviderSync } = await import('./server/rates/http');
      startProviderSync();
    } catch (error) {
      // Refusal to start. The rejection propagates to Next, which logs it ("Failed to prepare server" with
      // the cause) but, as of Next 16.3.5, keeps the process up answering HTTP 500 to every request. An unmigrated
      // server must not stay up, so end the process non-zero once Next has had time to log the error.
      process.exitCode = 1;
      setTimeout(() => process.exit(1), 100);
      throw error;
    }
  }
}

/**
 * Framework request errors (ARC-OBS-1; Next.js 16 `onRequestError`). Logged through the one application logger with the request id
 * `src/proxy.ts` established and forwarded, when the hook can observe exactly one valid one (U-1); otherwise as an uncorrelated `system` record,
 * never with an invented id. The hook only observes: it never changes the framework's response, and a logging failure is swallowed.
 */
export async function onRequestError(
  error: unknown,
  request: { readonly path?: string; readonly method?: string; readonly headers?: Readonly<Record<string, string | string[] | undefined>> },
  context: { readonly routerKind?: string; readonly routePath?: string; readonly routeType?: string; readonly renderSource?: string },
): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  try {
    const { logFrameworkRequestError } = await import('./server/log');
    logFrameworkRequestError(error, request, context);
  } catch {
    // swallowed: observing an error must never become another one
  }
}
