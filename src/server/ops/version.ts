/** Author: Roberto Martin — www.getconnection.us */
import { readRuntimeConfig, type RuntimeConfig } from '../config';
import { jsonResponse } from './http';

export interface VersionInfo {
  readonly name: 'sacacuenta';
  readonly version: string;
  readonly commit: string;
  readonly buildTime: string;
}

/** Build metadata only (APP_VERSION / BUILD_SHA / BUILD_TIME; `unknown` when absent). No paths, no environment dump. */
export function getVersion(config: RuntimeConfig = readRuntimeConfig()): VersionInfo {
  return { name: 'sacacuenta', version: config.appVersion, commit: config.buildSha, buildTime: config.buildTime };
}

export function version(): Response {
  return jsonResponse(getVersion());
}
