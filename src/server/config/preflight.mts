/** Author: Roberto Martin — www.getconnection.us */

/**
 * Pre-Next startup validation (ARC-CFG-1). The repository start commands (`npm start`, `npm run dev`)
 * run this file BEFORE `next`, so the process environment is validated exactly as supplied: Next's
 * CLI parses `PORT` leniently (`3216x` becomes 3216) before any application code runs, which made
 * every hook inside the server too late for the original value.
 *
 * This is the single startup validation. It only calls the existing authoritative `loadConfigOrExit`
 * (the parser, defaults and redaction live in `src/server/config`); on invalid configuration it writes one
 * redacted line and exits non-zero, and the `&&` in the npm script means Next is never launched.
 *
 * Optional argument: the NODE_ENV that the following `next` command applies when NODE_ENV is unset
 * (`production` for `next start`, `development` for `next dev`), so the server is validated under the
 * mode it will actually run in. A NODE_ENV that is set — including an empty one — is validated as supplied.
 */
import { registerHooks } from 'node:module';

// Source modules use extensionless relative imports (bundler resolution) and the package declares no
// module type. Node's native TypeScript support needs the extension and an explicit format (otherwise
// it warns about the missing "type" on every start), so supply both for relative specifiers only.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!/^\.{1,2}\//.test(specifier) || /\.[cm]?[jt]s$/.test(specifier)) return nextResolve(specifier, context);
    return { ...nextResolve(`${specifier}.ts`, context), format: 'module-typescript' };
  },
});

const { loadConfigOrExit } = await import('./index');

const defaultNodeEnv = process.argv[2];
loadConfigOrExit(
  defaultNodeEnv === undefined ? process.env : { ...process.env, NODE_ENV: process.env.NODE_ENV ?? defaultNodeEnv },
);
