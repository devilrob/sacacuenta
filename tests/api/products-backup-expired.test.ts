/** Author: Roberto Martin — www.getconnection.us */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bringBackup, openBackup } from '../../src/app/products/backup/model';
import { installMigratedTemplate } from '../identity/support';
import { REPLACE, SAFE, contents, copyOf, history, product, rig, type Any } from './backup-rig';

/**
 * Milestone 3, remediation R4: a large copy that stops half way and goes on after a day. Up to `0c3e99e` only the parts that were a day old were deleted, the
 * others were taken for the whole copy, and the screen said that all was well. These cases use the code of the screen, so they run the same on both.
 */

installMigratedTemplate();
afterEach(() => vi.unstubAllEnvs());
const HOUR = 3_600_000;

/** A visitor with one product; a copy in five parts (requests 0 to 4), its preview (5) and its confirmation (6) that changes it and adds 1,600; and a way to stop before one of the requests. */
async function stage() {
  const r = rig();
  const [me, other] = [r.visitor(), r.visitor()];
  const own = product(1, { purchases: history(5) });
  await me.bring(await me.open(JSON.stringify(copyOf([own]))));
  const copy = JSON.stringify(copyOf([{ ...own, quantityOnHand: 99 }, ...Array.from({ length: 1600 }, (_, n) => product(100 + n, { notes: 'n'.repeat(1900) }))]));
  const elsewhere = JSON.stringify(copyOf(Array.from({ length: 500 }, (_, n) => product(5000 + n, { notes: 'n'.repeat(1900) }))));
  const wait = (hours: number) => r.env.clock.set(new Date(r.env.clock.now()).getTime() + hours * HOUR);
  /** Does everything that the screen does. `before[n]` happens before request n, counting from 0. */
  const restore = async (before: Record<number, () => Promise<unknown> | void> = {}) => {
    let request = 0;
    const call = async (path: string, init?: RequestInit) => {
      await before[request]?.();
      request += 1;
      return me.call(path, init);
    };
    const opened = await openBackup(call, copy);
    if (opened.kind !== 'ok') return { opened: opened.kind };
    const { preview } = opened.opened;
    return { opened: 'ok', shown: preview.new.length + preview.different.length, brought: (await bringBackup(call, opened.opened, REPLACE)).kind };
  };
  return { ...r, me, other, copy, wait, restore, startElsewhere: () => other.open(elsewhere) };
}

describe('a copy that takes more than a day to arrive', () => {
  it.each([
    ['the first part is a day old and the second is not', 2],
    ['the first two are a day old and the third is not', 3],
  ])('%s: it is not a complete copy, and nothing changes', async (_name, late) => {
    const { wait, restore, startElsewhere, rows } = await stage();
    const before = rows();
    const result = await restore({
      [late - 1]: () => wait(2),
      [late]: async () => {
        wait(22.5);
        await startElsewhere(); // another visitor: this is when the old ones are deleted
      },
    });
    expect({ ...result, unchanged: JSON.stringify(rows()) === JSON.stringify(before) }).toEqual({ opened: 'interrupted', unchanged: true });
  });

  it('the same between the last part and the preview', async () => {
    const { wait, restore, startElsewhere, rows } = await stage();
    const before = rows();
    const result = await restore({ 1: () => wait(2), 5: async () => (wait(22.5), void (await startElsewhere())) });
    expect(result).toEqual({ opened: 'interrupted' });
    expect(rows()).toEqual(before);
  });

  it('the same between the preview and the confirmation', async () => {
    const { wait, restore, startElsewhere, rows } = await stage();
    const before = rows();
    const result = await restore({ 1: () => wait(2), 6: async () => (wait(22.5), void (await startElsewhere())) });
    expect(result).toMatchObject({ opened: 'ok', shown: 1601, brought: 'interrupted' });
    expect(rows()).toEqual(before);
  });

  it.each([
    ['the second part', 1, { opened: 'interrupted' }],
    ['the last part', 4, { opened: 'interrupted' }],
    ['the preview', 5, { opened: 'interrupted' }],
    ['the confirmation', 6, { opened: 'ok', shown: 1601, brought: 'interrupted' }],
  ])('nobody else has to come for it to expire before %s', async (_name, request, expected) => {
    const { wait, restore, rows } = await stage();
    const before = rows();
    expect(await restore({ [request]: () => wait(24) })).toEqual(expected);
    expect(rows()).toEqual(before);
  });

  it('chosen again, it comes in whole', async () => {
    const { me, wait, restore, copy } = await stage();
    expect(await restore({ 2: () => wait(30) })).toEqual({ opened: 'interrupted' });
    expect(await restore({ 6: () => wait(23) })).toEqual({ opened: 'ok', shown: 1601, brought: 'ok' }); // a day is a day
    expect(contents(await me.text())).toEqual(contents(copy));
    expect((await me.open(copy)).preview).toMatchObject({ new: [], different: [], sameName: [] });
    expect(((await me.bring(await me.open(copy), SAFE)) as Any).kind).toBe('ok');
  }, 30_000);
});
