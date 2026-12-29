/** Author: Roberto Martin — www.getconnection.us */
import { readEltoqueConfig, readRuntimeConfig } from '../config';

/**
 * Is this server a demonstration, with a simulated elTOQUE as its rate source? Known from the configuration, so it is true before the first rate
 * arrives. The label of each stored value (`isMock`) is separate and outlives this setting.
 */
export function isSimulatedServer(): boolean {
  return readRuntimeConfig().rateProvider === 'eltoque' && readEltoqueConfig().simulated;
}
