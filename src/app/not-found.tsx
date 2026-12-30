/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata } from 'next';
import { getDictionary } from '../i18n';
import { EmptyPanel } from '../ui';
import { PanelMain } from '../ui/ShellParts';

const { app, notFound } = getDictionary();

export const metadata: Metadata = { title: `${notFound.title} · ${app.name}` };

/**
 * Without this file Next.js
 * PRERENDERS its default 404 page, whose two inline bootstrap scripts then carry no CSP nonce (and whose inline `<style>` the CSP refuses),
 * so every 404 page broke the ARC-SEC-9 policy. A page that carries the per-response nonce is rendered per request; prerendered HTML cannot.
 * The 404 status is set by Next.js, not by this component.
 */
export const dynamic = 'force-dynamic';

export default function NotFound() {
  return (
    <PanelMain>
      <EmptyPanel icon="products" heading="h1" title={notFound.title} text={notFound.text} href="/" action={notFound.action} />
    </PanelMain>
  );
}
