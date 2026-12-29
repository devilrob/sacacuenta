/** Author: Roberto Martin — www.getconnection.us */
import type { Figure } from '../../ui/calculator';

/** On a phone the answer stays in sight while the reader types. It goes away when the written-out sum is on the screen, and tapping it goes there. */
export function AnswerBar({ label, figure, unit, visible, onShow }: { label: string; figure: Figure; unit: string; visible: boolean; onShow: () => void }) {
  return (
    <button type="button" className="calc-bar" hidden={!visible} onClick={onShow}>
      <span>{label}</span>
      <strong className="number">
        {figure.text} {unit}
      </strong>
    </button>
  );
}
