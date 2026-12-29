/** Author: Roberto Martin — www.getconnection.us */
import { getDictionary } from '../i18n';
import { isSimulatedServer } from '../server/rates/simulation';
import { Notice } from '../ui';

/** On every page of a demonstration, with or without rates. Every page is rendered per request, so this reads the settings of the running server. */
export function SimulationNotice() {
  if (!isSimulatedServer()) return null;
  const { simulation } = getDictionary();
  return (
    <Notice id="simulacion" label={simulation.label}>
      {simulation.notice}
    </Notice>
  );
}
