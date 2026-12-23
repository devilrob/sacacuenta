/** Author: Roberto Martin — www.getconnection.us */
import type { ConfigIssue, EnvSource } from './load-config';

/**
 * Rate age and refresh-interval configuration (`RATES_FRESH_MAX_AGE_SECONDS`,
 * `RATES_STALE_MAX_AGE_SECONDS`, `RATES_REFRESH_MIN_INTERVAL_SECONDS`; cross rule CFG-X6). Design A:
 * `loadConfig` validates these variables at startup through `parseRatesConfig`, and server code reads the
 * already-validated values through `readRatesConfig`, exactly like `readTrustProxy`. The general `Config` and
 * `RuntimeConfig` shapes are unchanged. Pure: the env object is passed in; issues name a variable and a rule, never a value.
 */
export interface RatesConfig {
  /** Age at or below which a resolved rate is FRESH (ARC-RATE-9). */
  readonly freshMaxAgeSeconds: number;
  /** Age at or below which a resolved rate is STALE; older is EXPIRED (ARC-RATE-9). */
  readonly staleMaxAgeSeconds: number;
  /** Minimum time between two provider refresh attempts. */
  readonly refreshMinIntervalSeconds: number;
}

interface RateVariableRow {
  readonly variable: string;
  readonly key: keyof RatesConfig;
  readonly defaultValue: number;
  readonly min: number;
  readonly max: number;
}

/** Registry rows: name, default and digits-only range. */
export const RATES_CONFIG_ROWS: readonly RateVariableRow[] = Object.freeze([
  { variable: 'RATES_FRESH_MAX_AGE_SECONDS', key: 'freshMaxAgeSeconds', defaultValue: 21600, min: 60, max: 86400 },
  { variable: 'RATES_STALE_MAX_AGE_SECONDS', key: 'staleMaxAgeSeconds', defaultValue: 172800, min: 60, max: 2592000 },
  { variable: 'RATES_REFRESH_MIN_INTERVAL_SECONDS', key: 'refreshMinIntervalSeconds', defaultValue: 300, min: 10, max: 3600 },
]);

export interface ParsedRatesConfig {
  readonly value: RatesConfig;
  /** Per-variable issues (ARC-CFG-6: unset takes the default; an EMPTY string is invalid). */
  readonly issues: readonly ConfigIssue[];
  /** CFG-X6 (fresh < stale), evaluated only when every per-variable rule passed; `null` when it holds. */
  readonly crossIssue: ConfigIssue | null;
}

export function parseRatesConfig(env: EnvSource): ParsedRatesConfig {
  const issues: ConfigIssue[] = [];
  const values: Record<keyof RatesConfig, number> = { freshMaxAgeSeconds: 0, staleMaxAgeSeconds: 0, refreshMinIntervalSeconds: 0 };
  for (const row of RATES_CONFIG_ROWS) {
    values[row.key] = row.defaultValue;
    const raw = env[row.variable];
    if (raw === undefined) continue;
    if (!/^[0-9]+$/.test(raw)) {
      issues.push({ variable: row.variable, rule: `${row.variable}_DIGITS` });
      continue;
    }
    const parsed = Number(raw);
    if (parsed < row.min || parsed > row.max) issues.push({ variable: row.variable, rule: `${row.variable}_RANGE` });
    else values[row.key] = parsed;
  }
  const value: RatesConfig = Object.freeze({ ...values });
  const crossIssue = issues.length === 0 && !(value.freshMaxAgeSeconds < value.staleMaxAgeSeconds)
    ? { variable: 'RATES_STALE_MAX_AGE_SECONDS', rule: 'CFG-X6' }
    : null;
  return { value, issues, crossIssue };
}

/**
 * The already-validated rate configuration that server code consumes after startup (ARC-CFG-1). It reads, it does not
 * validate: the start commands run the preflight (`loadConfig`) first. Defaults and parsing come from `parseRatesConfig`,
 * so no rule or default is duplicated.
 */
export function readRatesConfig(env: EnvSource = process.env): RatesConfig {
  return parseRatesConfig(env).value;
}
