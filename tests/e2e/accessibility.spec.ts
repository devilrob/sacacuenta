/** Author: Roberto Martin — www.getconnection.us */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { getDictionary } from '../../src/i18n';
import { TestServer, evidence } from './support/harness';

/**
 * Accessibility and responsive audit in real Chromium (ARC-UX-1/2, WCAG 2.1 AA target): axe on the pages the
 * plan names; the four viewports with no horizontal scroll; a keyboard-only run with visible focus and DOM-order focus
 * progression; `prefers-reduced-motion`; and 200% zoom captures for the manual checklist in docs/operations/UX_AUDIT.md.
 */

const d = getDictionary();
const f = d.productForm;

test.describe.configure({ mode: 'serial' });

let server: TestServer;
let detailPath = '';

test.beforeAll(async ({ browser }) => {
  server = await TestServer.create();
  await server.start();
  // One product (through the existing API, with the browser's same-origin headers) so the list and detail pages have content.
  const context = await browser.newContext();
  const request = context.request;
  await request.get(`${server.baseURL}/api/session`);
  const created = await request.post(`${server.baseURL}/api/products`, {
    headers: { origin: server.baseURL, 'content-type': 'application/json' },
    data: { name: 'Frijoles', quantityOnHand: 3, marginPercent: '25', acquisition: { purchaseAmount: '12.50', purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', quantityPurchased: 3, purchasedAt: '2026-02-01', rateSnapshot: { cupPerUnit: '690.00' } }, additionalCosts: [{ label: 'Transporte', amount: '200', currency: 'CUP', basis: 'PER_LOT' }] },
  });
  expect(created.status()).toBe(201);
  detailPath = `/products/${(await created.json()).data.id}`;
  state = await context.storageState();
  await context.close();
});

let state: Awaited<ReturnType<import('@playwright/test').BrowserContext['storageState']>>;

test.afterAll(async () => {
  await server?.dispose();
});

/** The plan's axe pages, plus the form routes for the viewport check. */
const AXE_PAGES = () => ['/', '/rates', '/privacy', '/products', '/products/new', detailPath];
const ALL_PAGES = () => [...AXE_PAGES(), `${detailPath}/edit`, `${detailPath}/edit/correct`, `${detailPath}/edit/delete`];

/** Waits until client-loaded product content (or the form) is on the page, so audits see the real content. */
async function settle(page: Page, path: string): Promise<void> {
  await page.waitForLoadState('networkidle');
  if (path === detailPath) await expect(page.locator('section.product-block--historical')).toBeVisible();
  if (path === '/products') await expect(page.locator('.product-card')).toHaveCount(1);
  if (path.endsWith('/edit') || path.endsWith('/correct') || path.endsWith('/delete') || path.endsWith('/new')) await expect(page.locator('form')).toBeVisible();
}

test('axe: 0 serious and 0 critical violations on /, /rates, /privacy, /products, /products/new and the product detail (320 and 1024 px)', async ({ browser }) => {
  const results: Record<string, unknown> = {};
  for (const width of [320, 1024]) {
    const context = await browser.newContext({ storageState: state, viewport: { width, height: 800 } });
    const page = await context.newPage();
    for (const path of AXE_PAGES()) {
      await page.goto(`${server.baseURL}${path}`);
      await settle(page, path);
      const scan = await new AxeBuilder({ page }).analyze();
      const byImpact = (impact: string) => scan.violations.filter((v) => v.impact === impact).map((v) => `${v.id} (${v.nodes.length})`);
      const key = `${path === detailPath ? '/products/{id}' : path}@${width}`;
      results[key] = { passes: scan.passes.length, critical: byImpact('critical'), serious: byImpact('serious'), moderate: byImpact('moderate'), minor: byImpact('minor'), incomplete: scan.incomplete.map((v) => v.id) };
      expect(byImpact('critical'), `${key} critical`).toEqual([]);
      expect(byImpact('serious'), `${key} serious`).toEqual([]);
    }
    await context.close();
  }
  evidence('axe', results);
});

test('viewports 320, 375, 768, 1024: no horizontal scroll (document scrollWidth <= innerWidth) on every consumer page', async ({ browser }) => {
  const results: Record<string, string> = {};
  for (const width of [320, 375, 768, 1024]) {
    const context = await browser.newContext({ storageState: state, viewport: { width, height: 800 } });
    const page = await context.newPage();
    for (const path of ALL_PAGES()) {
      await page.goto(`${server.baseURL}${path}`);
      await settle(page, path);
      const m = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
      results[`${path.replace(detailPath, '/products/{id}')}@${width}`] = `${m.scrollWidth}/${m.innerWidth}`;
      expect(m.scrollWidth, `${path}@${width}`).toBeLessThanOrEqual(m.innerWidth);
    }
    await context.close();
  }
  evidence('viewports', results);
});

/** The document-order tabbable elements (one stop per radio group), as a keyboard user should meet them. */
async function tabbables(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const selector = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
    const seenGroups = new Set<string>();
    const out: string[] = [];
    for (const el of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
      // Also what an ancestor hides: the navigation of the other width, and what is folded away.
      if (!el.checkVisibility({ visibilityProperty: true })) continue;
      if (el instanceof HTMLInputElement && el.type === 'radio') {
        const group = document.querySelectorAll<HTMLInputElement>(`input[type="radio"][name="${CSS.escape(el.name)}"]`);
        const checked = Array.from(group).find((r) => r.checked);
        if (seenGroups.has(el.name)) continue;
        seenGroups.add(el.name);
        const stop = checked ?? group[0];
        out.push(stop?.id ? `#${stop.id}` : 'radio');
        continue;
      }
      out.push(el.id ? `#${el.id}` : `${el.tagName.toLowerCase()}:${(el.textContent ?? '').trim().slice(0, 40)}|${el.getAttribute('href') ?? ''}`);
    }
    return out;
  });
}

type Stop = { key: string; visible: boolean; step: number; nativePicker: boolean };

/**
 * Presses Tab `count` times; for each stop records the element key and whether focus is visibly indicated: the
 * project's `:focus-visible` ring (3 px outline). The one exception is Chromium's own calendar-picker button inside a
 * native date input (a last Tab stop of the input whose focus the page cannot style: `activeElement` is the input but
 * it does not match `:focus`). There the browser draws its own indicator around the calendar icon; it is proved drawn
 * by comparing the field's pixels with the same field once focus has moved on (see UX_AUDIT.md, observation O-1).
 */
async function tabWalk(page: Page, count: number): Promise<Stop[]> {
  const stops: Stop[] = [];
  for (let i = 0; i < count; i += 1) {
    await page.keyboard.press('Tab');
    const stop = await page.evaluate((step) => {
      const el = document.activeElement as HTMLElement | null;
      if (el === null || el === document.body) return { key: 'body', visible: false, step, nativePicker: false };
      const style = getComputedStyle(el);
      const nativePicker = el instanceof HTMLInputElement && el.type === 'date' && !el.matches(':focus');
      const visible = el.matches(':focus-visible') && style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 2;
      const key = el.id ? `#${el.id}` : `${el.tagName.toLowerCase()}:${(el.textContent ?? '').trim().slice(0, 40)}|${el.getAttribute('href') ?? ''}`;
      return { key, visible, step, nativePicker };
    }, i);
    if (stop.nativePicker) {
      // The field with the picker button focused versus the same field once focus has moved on to the next control.
      const field = page.locator(`${stop.key}`);
      const focused = await field.screenshot();
      await page.keyboard.press('Tab');
      const unfocused = await field.screenshot();
      await page.keyboard.press('Shift+Tab');
      const back = await page.evaluate(() => {
        const el = document.activeElement;
        return el instanceof HTMLInputElement && el.type === 'date' && !el.matches(':focus');
      });
      stop.visible = back && !focused.equals(unfocused);
    }
    stops.push(stop);
  }
  return stops;
}

test('keyboard focus: tab order equals document order, every stop shows a visible focus ring, focus cycles (no trap)', async ({ browser }) => {
  const context = await browser.newContext({ storageState: state, viewport: { width: 375, height: 800 } });
  const page = await context.newPage();
  const results: Record<string, unknown> = {};
  for (const path of [...AXE_PAGES(), `${detailPath}/edit/correct`]) {
    await page.goto(`${server.baseURL}${path}`);
    await settle(page, path);
    const expected = await tabbables(page);
    const dateInputs = await page.locator('input[type="date"]').count();
    const walk = await tabWalk(page, expected.length + 2 * dateInputs + 3);
    // A native date input exposes its month, day and year segments as consecutive Tab stops of the same element.
    const order = walk.filter((s) => s.key !== 'body').map((s) => s.key).filter((k, i, all) => i === 0 || k !== all[i - 1]);
    const key = path.replace(detailPath, '/products/{id}');
    expect(order.slice(0, expected.length), `${key} order`).toEqual(expected);
    // After the last control focus leaves the page content and comes back to the first one: nothing traps it.
    expect(order.slice(expected.length), `${key} cycle`).toEqual(expected.slice(0, order.length - expected.length));
    expect(walk.filter((s) => s.key !== 'body' && !s.visible), `${key} stops without a visible focus indicator`).toEqual([]);
    results[key] = { stops: expected.length, tabPresses: walk.length, first: expected[0], allVisible: true, nativeDatePickerStops: walk.filter((s) => s.nativePicker).length };
  }
  await context.close();
  evidence('focus', results);
});

test('focused controls are never entirely hidden behind the sticky bottom navigation (320 x 568, 375 x 800, 200% zoom) — UX-D1', async ({ browser }) => {
  const results: Record<string, { stops: number; partlyCovered: number; hidden: number }> = {};
  for (const viewport of [{ width: 320, height: 568 }, { width: 375, height: 800 }, { width: 640, height: 360 }]) {
    const context = await browser.newContext({ storageState: state, viewport, deviceScaleFactor: viewport.width === 640 ? 2 : 1 });
    const page = await context.newPage();
    for (const path of ALL_PAGES()) {
      await page.goto(`${server.baseURL}${path}`);
      await settle(page, path);
      const stops = (await tabbables(page)).length + (await page.locator('input[type="date"]').count()) * 3;
      let partlyCovered = 0;
      const hidden: string[] = [];
      for (let i = 0; i < stops; i += 1) {
        await page.keyboard.press('Tab');
        const m = await page.evaluate(() => {
          const el = document.activeElement as HTMLElement | null;
          const nav = document.querySelector('.bottom-nav');
          if (el === null || el === document.body || nav === null || nav.contains(el)) return null;
          const box = el.getBoundingClientRect();
          const navTop = nav.getBoundingClientRect().top;
          // Pixels of the focused control (with its 3 px ring) left visible above the navigation.
          return { key: el.id || el.tagName, visible: Math.min(box.bottom + 3, navTop) - Math.max(box.top - 3, 0), covered: box.bottom > navTop };
        });
        if (m === null) continue;
        if (m.covered) partlyCovered += 1;
        if (m.visible < 6) hidden.push(m.key);
      }
      const key = `${path.replace(detailPath, '/products/{id}')}@${viewport.width}x${viewport.height}`;
      results[key] = { stops, partlyCovered, hidden: hidden.length };
      expect(hidden, key).toEqual([]);
    }
    await context.close();
  }
  evidence('focusNotObscured', results);
});

test('keyboard-only flow: reach the create form, add a product, open it and delete it without a mouse', async ({ browser }) => {
  const context = await browser.newContext({ storageState: state, viewport: { width: 375, height: 800 }, locale: 'en-US' });
  const page = await context.newPage();
  const log: string[] = [];
  /** Tabs until the focused element satisfies `match` (at most 80 presses); fails if never reached. */
  const tabTo = async (label: string, match: (el: { tag: string; text: string; id: string; type: string; href: string }) => boolean) => {
    for (let i = 0; i < 80; i += 1) {
      await page.keyboard.press('Tab');
      const el = await page.evaluate(() => {
        const a = document.activeElement as HTMLElement;
        return { tag: a.tagName.toLowerCase(), text: (a.textContent ?? '').trim(), id: a.id, type: (a as HTMLInputElement).type ?? '', href: a.getAttribute('href') ?? '', visible: a.matches(':focus-visible') };
      });
      if (match(el)) {
        expect(el.visible, `${label} visibly focused`).toBe(true);
        log.push(`${label} after ${i + 1} Tab`);
        return;
      }
    }
    throw new Error(`keyboard could not reach ${label}`);
  };
  const byId = (suffix: string) => (el: { id: string }) => el.id.endsWith(suffix);

  await page.goto(`${server.baseURL}/`);
  await tabTo('bottom-nav Productos', (el) => el.tag === 'a' && el.href === '/products');
  await page.keyboard.press('Enter');
  await page.waitForURL(`${server.baseURL}/products`);
  await expect(page.locator('.product-card')).toHaveCount(1);
  await tabTo('Añadir producto', (el) => el.tag === 'a' && el.href === '/products/new');
  await page.keyboard.press('Enter');
  await page.waitForURL(`${server.baseURL}/products/new`);
  await expect(page.locator('form')).toBeVisible();

  await tabTo('Nombre', byId('-name'));
  await page.keyboard.type('Azúcar teclado');
  await tabTo('Cantidad que tienes ahora', byId('-quantityOnHand'));
  await page.keyboard.type('4');
  await tabTo('Monto de compra', byId('-acquisition-purchaseAmount'));
  await page.keyboard.type('20');
  await tabTo('Moneda de compra', byId('-acquisition-purchaseCurrency'));
  await page.keyboard.type('EUR');
  await expect(page.getByLabel(f.purchaseCurrencyLabel)).toHaveValue('EUR');
  await tabTo('amount basis radio group', (el) => el.type === 'radio');
  await page.keyboard.press('ArrowDown');
  await expect(page.getByLabel(f.basisPerLot)).toBeChecked();
  await tabTo('Cantidad comprada', byId('-acquisition-quantityPurchased'));
  await page.keyboard.type('4');
  await tabTo('Fecha de compra', byId('-acquisition-purchasedAt'));
  await page.keyboard.type('03012026');
  await expect(page.getByLabel(f.purchasedAtLabel)).toHaveValue('2026-03-01');
  await tabTo('Porcentaje de margen', byId('-marginPercent'));
  await page.keyboard.type('20');
  await tabTo('Guardar producto', (el) => el.tag === 'button' && el.text === f.submitCreate);
  await page.keyboard.press('Enter');
  await page.waitForURL(/\/products\/[0-9a-f-]{36}$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Azúcar teclado' })).toBeVisible();

  await tabTo('Eliminar', (el) => el.tag === 'a' && el.href.endsWith('/edit/delete'));
  await page.keyboard.press('Enter');
  await page.waitForURL(/\/edit\/delete$/);
  await expect(page.locator('form')).toBeVisible();
  await tabTo('Sí, eliminar el producto', (el) => el.tag === 'button' && el.text === f.deleteConfirm);
  await page.keyboard.press('Enter');
  await page.waitForURL(`${server.baseURL}/products`);
  await expect(page.getByRole('link', { name: 'Azúcar teclado' })).toHaveCount(0);
  await expect(page.locator('.product-card')).toHaveCount(1);
  await context.close();
  evidence('keyboardFlow', log);
});

test('headings: exactly one h1 per page and no skipped heading level (manual checklist support)', async ({ browser }) => {
  const context = await browser.newContext({ storageState: state });
  const page = await context.newPage();
  const results: Record<string, string[]> = {};
  for (const path of ALL_PAGES()) {
    await page.goto(`${server.baseURL}${path}`);
    await settle(page, path);
    const outline = await page.evaluate(() => Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, h6')).map((h) => `${h.tagName.toLowerCase()} ${(h.textContent ?? '').trim()}`));
    const key = path.replace(detailPath, '/products/{id}');
    results[key] = outline;
    expect(outline.filter((h) => h.startsWith('h1 ')), `${key} h1`).toHaveLength(1);
    const levels = outline.map((h) => Number(h[1]));
    levels.forEach((level, i) => {
      if (i > 0) expect(level - (levels[i - 1] as number), `${key} heading ${i}`).toBeLessThanOrEqual(1);
    });
  }
  await context.close();
  evidence('headings', results);
});

test('error association: an empty create submission marks the fields aria-invalid and each points to its visible Spanish error text', async ({ browser }) => {
  const context = await browser.newContext({ storageState: state, viewport: { width: 375, height: 800 } });
  const page = await context.newPage();
  await page.goto(`${server.baseURL}/products/new`);
  await settle(page, '/products/new');
  const answered = page.waitForResponse((r) => r.url().endsWith('/api/products') && r.request().method() === 'POST');
  await page.getByRole('button', { name: f.submitCreate }).click();
  expect((await answered).status()).toBe(400);
  await expect(page.getByRole('alert').filter({ hasText: f.invalid })).toBeVisible();
  const fields = await page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>('[aria-invalid="true"]')).map((el) => {
      const ids = (el.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
      const texts = ids.map((id) => document.getElementById(id)).filter((n): n is HTMLElement => n !== null && n.offsetParent !== null).map((n) => (n.textContent ?? '').trim());
      const label = el.id ? (document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent ?? '').trim() : '';
      return { id: el.id, label, describedBy: texts };
    }),
  );
  expect(fields.length).toBeGreaterThanOrEqual(6);
  for (const field of fields) {
    expect(field.describedBy.length, field.id).toBeGreaterThan(0);
    expect(field.describedBy.some((t) => t === d.productFieldError.REQUIRED), field.id).toBe(true);
    expect(field.describedBy.join(' '), field.id).not.toMatch(/This field|The request/);
  }
  // The group-level error of the explicit amount basis (a fieldset, ARC-COST-7) is associated the same way.
  const basisGroup = await page.evaluate(() => {
    const fieldset = Array.from(document.querySelectorAll('fieldset[aria-describedby]')).find((f) => f.querySelector('input[type="radio"]'));
    return (fieldset?.getAttribute('aria-describedby') ?? '').split(/\s+/).map((id) => (document.getElementById(id)?.textContent ?? '').trim());
  });
  expect(basisGroup).toContain(d.productFieldError.REQUIRED);
  const scan = await new AxeBuilder({ page }).analyze();
  const serious = scan.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => v.id);
  expect(serious).toEqual([]);
  await context.close();
  evidence('errorAssociation', { invalidFields: fields.map((x) => `${x.label} → ${x.describedBy.join(' / ')}`), basisGroup, axeSeriousOrCritical: serious.length });
});

test('prefers-reduced-motion: with "reduce" emulated no element animates or transitions (the UI defines no motion)', async ({ browser }) => {
  const context = await browser.newContext({ storageState: state, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const results: Record<string, unknown> = {};
  for (const path of ALL_PAGES()) {
    await page.goto(`${server.baseURL}${path}`);
    await settle(page, path);
    const m = await page.evaluate(() => {
      const moving = Array.from(document.querySelectorAll('*')).filter((el) => {
        const s = getComputedStyle(el);
        return s.animationName !== 'none' || s.transitionDuration.split(',').some((t) => parseFloat(t) > 0) || s.scrollBehavior === 'smooth';
      }).length;
      return { reduce: matchMedia('(prefers-reduced-motion: reduce)').matches, animations: document.getAnimations().length, moving };
    });
    expect(m.reduce).toBe(true);
    expect(m).toEqual({ reduce: true, animations: 0, moving: 0 });
    results[path.replace(detailPath, '/products/{id}')] = m;
  }
  await context.close();
  evidence('reducedMotion', results);
});

test('200% zoom (a 1280 x 720 window at 200% = 640 x 360 CSS px, device scale 2): no horizontal scroll; captures for the manual check', async ({ browser }, testInfo) => {
  const context = await browser.newContext({ storageState: state, viewport: { width: 640, height: 360 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  const results: Record<string, string> = {};
  for (const path of ALL_PAGES()) {
    await page.goto(`${server.baseURL}${path}`);
    await settle(page, path);
    const m = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
    const key = path.replace(detailPath, '/products/{id}');
    results[key] = `${m.scrollWidth}/${m.innerWidth}`;
    expect(m.scrollWidth, key).toBeLessThanOrEqual(m.innerWidth);
    await page.screenshot({ path: testInfo.outputPath(`zoom200${key.replace(/[^a-z0-9]+/gi, '-')}.png`), fullPage: true });
  }
  await context.close();
  evidence('zoom200', results);
});
