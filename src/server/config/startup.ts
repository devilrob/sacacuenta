/** Author: Roberto Martin — www.getconnection.us */
import { ConfigError, loadConfig, type Config, type EnvSource } from './load-config';

export interface StartupIo {
  readonly writeError: (line: string) => void;
  readonly exit: (code: number) => never;
}

const processIo: StartupIo = {
  writeError: (line) => {
    process.stderr.write(`${line}\n`);
  },
  exit: (code) => process.exit(code),
};

/**
 * Startup hook (ARC-CFG-1): validates the environment once and, on invalid
 * configuration, writes ONE redacted structured line (variable names and rule
 * IDs only, ARC-CFG-2 / ARC-OBS-2) and exits non-zero before anything is served.
 * The only place the process environment is read by default; `loadConfig` stays pure.
 */
export function loadConfigOrExit(env: EnvSource = process.env, io: StartupIo = processIo): Config {
  try {
    return loadConfig(env);
  } catch (error) {
    const payload =
      error instanceof ConfigError
        ? { level: 'error', msg: 'invalid configuration', issues: error.issues }
        : { level: 'error', msg: 'configuration could not be loaded' };
    io.writeError(JSON.stringify(payload));
    return io.exit(1);
  }
}
