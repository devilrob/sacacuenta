/** Author: Roberto Martin — www.getconnection.us */
export const SCENARIOS: readonly string[];
export function simulatedAnswer(scenario?: string, now?: Date): Record<string, unknown> & { tasas: Array<Record<string, unknown>> };
export function createCertificate(dir: string): { key: string; cert: string };
export interface Simulator {
  readonly url: string;
  readonly cert: string;
  readonly state: { scenario: string; requests: number };
  close(): Promise<void>;
}
export function startSimulator(options: { port?: number; dir: string; key: string }): Promise<Simulator>;
