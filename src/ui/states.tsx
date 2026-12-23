/** Author: Roberto Martin — www.getconnection.us */
import { getDictionary, type Dictionary } from '../i18n';

/**
 * Shared Loading / Empty / Error states. Presentation only. The default copy comes from the dictionary; a
 * feature may pass its own `message`, which must itself come from src/i18n. None of them accepts or renders an
 * exception, so no raw error detail can reach the page.
 */
export type StateProps = {
  message?: string;
  dictionary?: Dictionary;
};

export function Loading({ message, dictionary = getDictionary() }: StateProps) {
  return (
    <div className="ui-state ui-state--loading" role="status">
      <p className="ui-state__message">{message ?? dictionary.states.loading}</p>
    </div>
  );
}

export function Empty({ message, dictionary = getDictionary() }: StateProps) {
  return (
    <div className="ui-state ui-state--empty">
      <p className="ui-state__message">{message ?? dictionary.states.empty}</p>
    </div>
  );
}

export function ErrorState({ message, dictionary = getDictionary() }: StateProps) {
  return (
    <div className="ui-state ui-state--error" role="alert">
      <p className="ui-state__message">{message ?? dictionary.states.error}</p>
    </div>
  );
}
