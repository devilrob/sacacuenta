/** Author: Roberto Martin — www.getconnection.us */
import Link from 'next/link';
import { Icon, type IconName } from './icons';

/** A page or a list with nothing in it: what it is for and the one thing to do next. */
export function EmptyPanel({ icon, title, text, href, action, heading: Heading = 'h2' }: { icon: IconName; title: string; text: string; href: string; action: string; heading?: 'h1' | 'h2' }) {
  return (
    <div className="panel empty-panel">
      <Icon name={icon} />
      <Heading className="empty-panel__title">{title}</Heading>
      <p className="empty-panel__text">{text}</p>
      <Link className="button button--main" href={href} prefetch={false}>
        {action}
      </Link>
    </div>
  );
}
