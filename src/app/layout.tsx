/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { defaultLocale, getDictionary } from '../i18n';
import { AppShell } from '../ui';
import { SimulationNotice } from './SimulationNotice';
import './globals.css';

const dictionary = getDictionary();

export const metadata: Metadata = {
  title: dictionary.app.name,
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  colorScheme: 'light dark',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang={defaultLocale}>
      <body>
        <AppShell dictionary={dictionary} notice={<SimulationNotice />}>{children}</AppShell>
      </body>
    </html>
  );
}
