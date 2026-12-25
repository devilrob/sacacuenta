/** Author: Roberto Martin — www.getconnection.us */
import type { ReactNode } from 'react';
import { redirectSignedInAdmin } from '../../../server/admin/page-session';

export default async function AdminLoginLayout({ children }: { children: ReactNode }) {
  await redirectSignedInAdmin();
  return children;
}
