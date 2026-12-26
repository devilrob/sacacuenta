/** Author: Roberto Martin — www.getconnection.us */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(__dirname, '../..');
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
const files = [join(root, 'src/app/layout.tsx'), ...walk(join(root, 'src/ui')), ...walk(join(root, 'src/i18n'))];
const code = (file: string) => readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('Foundation boundaries (ARC-UX-3 scope)', () => {
  it('is server components only: no "use client", hooks, browser storage or client-side script', () => {
    for (const file of files) {
      const source = code(file);
      expect(source, relative(root, file)).not.toMatch(/['"]use client['"]/);
      expect(source, relative(root, file)).not.toMatch(/\buse(State|Effect|LayoutEffect|Reducer|Router|Pathname)\s*\(/);
      expect(source, relative(root, file)).not.toMatch(/localStorage|sessionStorage|document\.cookie|<script/);
    }
  });

  it('needs no request data, cookies, session, account or business service', () => {
    for (const file of files) {
      const source = code(file);
      expect(source, relative(root, file)).not.toMatch(/next\/headers|\bcookies\s*\(|getOrCreateSession|handleSessionRequest/);
      for (const m of source.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
        expect(m[1], relative(root, file)).toMatch(/^(react|next|next\/link|\.\/[\w.-]+|\.\.\/(i18n|ui)|\.\.\/\.\.\/i18n\/havana-date)$/);
      }
    }
  });

  it('adds no consent, tracking, analytics or advertising behavior', () => {
    for (const file of files.filter((f) => !f.endsWith('/i18n/es.ts'))) {
      expect(code(file), relative(root, file)).not.toMatch(/consent|analytics|gtag|tracking|pixel|advert|onClick|<button|<form/i);
    }
  });
});
