/** Author: Roberto Martin — www.getconnection.us */

/** Words the administration pages share: amounts, times, and the names of the sources and errors the API reports as codes. Pure. */

export function duration(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min`;
  if (seconds < 129_600) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86_400)} días`;
}

/** The published number with a decimal comma and nothing else changed. */
export const value = (cupPerUnit: string | null): string => (cupPerUnit === null ? '—' : cupPerUnit.replace('.', ','));

export const ERROR: Readonly<Record<string, string>> = {
  ProviderUnavailable: 'elTOQUE no respondió.',
  ProviderTimeout: 'elTOQUE tardó demasiado en responder.',
  ProviderAuthFailed: 'Clave rechazada. Se pararon las peticiones automáticas.',
  ProviderRateLimited: 'Límite de peticiones alcanzado.',
  ProviderInvalidResponse: 'La respuesta no era válida.',
};

/** Names the source in a text of the administration: a simulated elTOQUE is never called just elTOQUE. */
export const named = (text: string, simulated: boolean): string => (simulated ? text.replaceAll('elTOQUE', 'elTOQUE simulado') : text);

/** Where a rate comes from, by its `source`. */
export const SOURCE: Readonly<Record<string, string>> = { manual: 'Manual', eltoque: 'elTOQUE', unknown: 'Sin confirmar' };
/** The configured provider, by its `kind`. */
export const PROVIDER: Readonly<Record<string, string>> = { eltoque: 'elTOQUE', mock: 'datos de prueba' };
