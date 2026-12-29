/** Author: Roberto Martin — www.getconnection.us */
import type { Origin } from '../../domain/rates/catalog';

/** The stored mark of an origin: 1 a simulation, 0 the real service, NULL not known. */
export const originOf = (isMock: unknown): Origin => (isMock === 1 ? 'SIMULATION' : isMock === 0 ? 'PROVIDER' : 'UNKNOWN');
export const markOf = (origin: Origin | undefined): 0 | 1 | null => (origin === 'SIMULATION' ? 1 : origin === 'PROVIDER' ? 0 : null);
