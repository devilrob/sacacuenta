/** Author: Roberto Martin — www.getconnection.us */

/** The screens of the panel, in the order of its menu. */
export const PANEL_HOME = '/admin';
export const PANEL_MENU: readonly (readonly [href: string, label: string])[] = [
  [PANEL_HOME, 'Resumen'],
  ['/admin/rates', 'Tasas'],
  ['/admin/eltoque', 'elTOQUE'],
  ['/admin/metrics', 'Métricas'],
  ['/admin/security', 'Seguridad'],
  ['/admin/system', 'Sistema'],
];
