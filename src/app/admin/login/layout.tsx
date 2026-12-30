/** Author: Roberto Martin — www.getconnection.us */
import type { ReactNode } from 'react';
import { redirectSignedInAdmin } from '../../../server/admin/page-session';
import { mainContentId } from '../../../ui/navigation';
import { AdminHeader } from '../AdminFrame';

export default async function AdminLoginLayout({ children }: { children: ReactNode }) {
  await redirectSignedInAdmin();
  return (
    <>
      <AdminHeader />
      <main id={mainContentId} className="app-main">
        {children}
      </main>
    </>
  );
}
