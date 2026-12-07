/**
 * Build the wallet into ./dist: one bundle plus the static page and styles.
 * No framework, no dev server magic — the output is plain files you can host anywhere.
 */
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const dist = join(root, 'dist');

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

const result = await Bun.build({
  entrypoints: [join(root, 'src', 'main.ts')],
  outdir: dist,
  target: 'browser',
  minify: true,
  sourcemap: 'none',
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

// The source page loads "./dist/main.js" (handy when opening it from the repository).
// Inside dist/ the bundle sits next to index.html, so rewrite the path: dist must be
// self-contained, because that is exactly what GitHub Pages serves.
const html = await Bun.file(join(root, 'index.html')).text();
const inlined = html.replaceAll('./dist/main.js', './main.js');
if (inlined === html) {
  console.error('build: index.html no longer references ./dist/main.js — update this rewrite');
  process.exit(1);
}
await Bun.write(join(dist, 'index.html'), inlined);
cpSync(join(root, 'assets'), join(dist, 'assets'), { recursive: true });

console.log(`wallet built into ${dist}`);
console.log('serve it with: bun run scripts/serve.ts');
