/** Author: Roberto Martin — www.getconnection.us */

/**
 * Child-process runner for the concurrency evidence: one whole process, its own managed connection, the real
 * startup gate. Usage: `node migrate-process.mts <dataDir> <migrationsDir> <goAtEpochMs>`. Both children of a test
 * wait for the same `goAt` instant so their `BEGIN IMMEDIATE` attempts genuinely overlap. It prints one JSON line
 * (`{ status, applied }`) and exits 0, or prints `{ error, code }` and exits 1.
 *
 * Relative imports in the sources are extensionless (bundler resolution); Node's native TypeScript support needs
 * the extension and an explicit format, so it is supplied for relative specifiers only (same hook as preflight.mts).
 */
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!/^\.{1,2}\//.test(specifier) || /\.[cm]?[jt]s$/.test(specifier)) return nextResolve(specifier, context);
    return { ...nextResolve(`${specifier}.ts`, context), format: 'module-typescript' };
  },
});

const [dataDir, migrationsDir, goAt] = process.argv.slice(2);
const { migrateOnStartup } = await import('../../../src/server/db/migrate');

const until = Number(goAt);
while (Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);

try {
  const result = await migrateOnStartup({ dataDir: dataDir as string, migrationsDir: migrationsDir as string });
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  const code = error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'UNKNOWN';
  process.stdout.write(`${JSON.stringify({ error: error instanceof Error ? error.message : String(error), code })}\n`);
  process.exitCode = 1;
}
