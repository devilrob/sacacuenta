/** Author: Roberto Martin — www.getconnection.us */
import { currentRequestContext } from './context';
import { OMITTED, describeCause, redactString, redactValue, safeErrorName, safeStack, secretValues, stringifyLine } from './redact';
import { isRequestId } from './request-id';

/**
 * The ONE application emitter (ARC-OBS-1 E-LOG-1): one JSON object per line, built as an object and serialized by
 * `stringify`. `error` and `warn` go to stderr, `info` and `debug` to stdout. Fields: `ts` (ISO-8601 UTC), `level`, `msg`, `scope`
 * (`request` | `system`), `requestId` (present iff `scope` is `request`) and ALLOWLISTED fields only: an unknown field is dropped, never printed.
 *
 * Every class F string of a record (message, keys, values, error metadata, stack frames) passes through the one redaction policy of `redact.ts`, which
 * includes the configured-secret protection of ARC-OBS-2 (A) located by the configuration-owned primitive; class P fields are validated here and never
 * rewritten. This module reads no credential.
 * Logging never alters a response, a status, a cookie or a business outcome, and a logger failure is swallowed.
 */
export type LogLevel = 'error' | 'warn' | 'info' | 'debug';
export const LOG_LEVELS: readonly LogLevel[] = ['error', 'warn', 'info', 'debug'];

/** The only fields a record may carry besides the five of the schema. */
export const ALLOWED_FIELDS: ReadonlySet<string> = new Set([
  'code', 'route', 'lockoutScope', 'method', 'path', 'status', 'durationMs', 'outcome', 'idSource', 'name', 'message', 'stack', 'cause',
  'routerKind', 'routeType', 'renderSource', 'correlated',
]);

export type LogFields = Readonly<Record<string, unknown>>;

export interface EmitOptions {
  /** The id of the request, when the caller knows it and no request context exists (e.g. `src/proxy.ts`, a legacy line). Ignored unless valid. */
  readonly requestId?: string;
  /** Secret values of THIS request (its cookie values and `Authorization` credential) to replace inside the record's strings, when no request context exists. */
  readonly secrets?: readonly string[];
}

const TS_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const LEVEL_SET: ReadonlySet<string> = new Set(LOG_LEVELS);
/** The closed sets of the class P fields that arrive through `fields` (ARC-OBS-2 P1). `outcome` is the set derived from the status actually returned. */
const CLASS_P_SETS: Readonly<Record<string, ReadonlySet<string>>> = {
  method: new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']),
  outcome: new Set(['success', 'redirect', 'client_error', 'server_error']),
  idSource: new Set(['ingress', 'proxy', 'forwarded', 'wrapper']),
};

function isClassP(key: string, value: string): boolean {
  return CLASS_P_SETS[key]?.has(value) === true;
}

const RANK: Readonly<Record<LogLevel, number>> = { error: 0, warn: 1, info: 2, debug: 3 };

/**
 * `LOG_LEVEL` as the existing configuration defines it (`config/load-config.ts`): exactly `debug`, `info`, `warn` or `error`. A missing value
 * is `info` (the configuration default). An invalid value cannot reach a running server (the launcher refuses to start, ARC-CFG); if one does
 * (direct standalone entrypoint, unit tests) the logger also uses `info` rather than guessing.
 */
export function currentLogLevel(env: NodeJS.ProcessEnv = process.env): LogLevel {
  const value = env['LOG_LEVEL'];
  return value === 'error' || value === 'warn' || value === 'info' || value === 'debug' ? value : 'info';
}

export function isLevelEnabled(level: LogLevel, env: NodeJS.ProcessEnv = process.env): boolean {
  return RANK[level] <= RANK[currentLogLevel(env)];
}

/** The record for one event, or `null` when the level is filtered out. Pure apart from the clock and the environment. */
export function buildRecord(level: LogLevel, msg: string, fields: LogFields = {}, options: EmitOptions = {}): Record<string, unknown> | null {
  if (!isLevelEnabled(level)) return null;
  const context = currentRequestContext();
  const secrets = secretValues([...(context?.secrets ?? []), ...(options.secrets ?? [])]);
  const id = context?.requestId ?? options.requestId;
  // CLASS P (ARC-OBS-2): `ts`, `level`, `scope`, `requestId`, `method`, `outcome` and `idSource` are emitted only while their value passes the
  // closed grammar or enumeration checked HERE, are built from the clock, constants and the validated request id, and are never searched, rewritten
  // or suppressed by the secret protections. A value outside its grammar is class F and receives every protection. Every other string is class F.
  const classP = (value: string, valid: boolean): string => (valid ? value : redactString(value, secrets));
  const ts = new Date().toISOString();
  const record: Record<string, unknown> = { ts: classP(ts, TS_PATTERN.test(ts)), level: classP(level, LEVEL_SET.has(level)), msg: redactString(String(msg), secrets) };
  if (id !== undefined && isRequestId(id)) {
    record['scope'] = 'request';
    record['requestId'] = id;
  } else {
    record['scope'] = 'system';
  }
  for (const [key, value] of Object.entries(fields)) {
    if (!ALLOWED_FIELDS.has(key)) continue;
    if (typeof value === 'string' && isClassP(key, value)) {
      record[key] = value;
      continue;
    }
    const clean = errorFieldOf(key, value, fields, secrets) ?? redactValue(value, secrets);
    if (clean !== undefined) record[key] = clean;
  }
  return record;
}

/**
 * The three error-carrying fields never carry raw text: `message` is free-form and is omitted (`OMITTED`), `stack` keeps only its
 * strict frame lines, `cause` is described structurally (name, code, frames) when it is an `Error` and omitted otherwise, `name` must be an
 * ordinary identifier. Returns `undefined` for any other field, which `redactValue` handles.
 */
function errorFieldOf(key: string, value: unknown, fields: LogFields, secrets: readonly string[]): unknown {
  switch (key) {
    case 'message':
      return typeof value === 'string' && value === '' ? undefined : OMITTED;
    case 'stack':
      if (typeof value !== 'string') return OMITTED;
      return safeStack(value, typeof fields['message'] === 'string' ? fields['message'] : '', secrets);
    case 'cause':
      return describeCause(value, secrets);
    case 'name':
      return redactString(safeErrorName(value), secrets);
    default:
      return undefined;
  }
}

function write(level: LogLevel, line: string): void {
  if (level === 'error' || level === 'warn') process.stderr.write(`${line}\n`);
  else process.stdout.write(`${line}\n`);
}

export function emit(level: LogLevel, msg: string, fields: LogFields = {}, options: EmitOptions = {}): void {
  try {
    const record = buildRecord(level, msg, fields, options);
    if (record !== null) write(level, stringifyLine(record));
  } catch {
    // a logger failure is swallowed (ARC-OBS-2)
  }
}

export const logger = {
  error: (msg: string, fields?: LogFields, options?: EmitOptions): void => emit('error', msg, fields, options),
  warn: (msg: string, fields?: LogFields, options?: EmitOptions): void => emit('warn', msg, fields, options),
  info: (msg: string, fields?: LogFields, options?: EmitOptions): void => emit('info', msg, fields, options),
  debug: (msg: string, fields?: LogFields, options?: EmitOptions): void => emit('debug', msg, fields, options),
};

/**
 * The seven per-module `defaultLog` writers used to print a raw JSON line to stderr. They now hand that line here: it is PARSED, mapped to the
 * allowlisted schema (`scope` of the old admin lockout line becomes `lockoutScope`), enriched with the request context and redacted, and
 * re-serialized. The raw legacy line is never printed.
 */
export function logLegacyLine(line: string): void {
  try {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      parsed = null;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      emit('error', 'unparseable log line dropped');
      return;
    }
    const legacy = parsed as Record<string, unknown>;
    const level: LogLevel = legacy['level'] === 'warn' || legacy['level'] === 'info' || legacy['level'] === 'debug' ? legacy['level'] : 'error';
    const fields: Record<string, unknown> = {};
    if (legacy['code'] !== undefined) fields['code'] = legacy['code'];
    if (legacy['route'] !== undefined) fields['route'] = legacy['route'];
    if (legacy['scope'] !== undefined) fields['lockoutScope'] = legacy['scope'];
    // The id a legacy line carries is the one its own module generated; it is NOT the authoritative id unless the request context says so. Outside a
    // request context (e.g. a page render calling the rates layer directly) it matches no response header, so it is dropped: the record is `system`,
    // never presented as correlated. Inside a context the context's id is used.
    emit(level, typeof legacy['msg'] === 'string' ? legacy['msg'] : 'log line', fields);
  } catch {
    // swallowed
  }
}
