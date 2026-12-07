/** Serve the explorer on loopback for local development. No build step is involved. */
import { join, normalize, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const port = Number(process.env.PORT ?? 4174);

const server = Bun.serve({
  hostname: '127.0.0.1',
  port,
  async fetch(request) {
    const url = new URL(request.url);
    const requested = url.pathname === '/' ? '/index.html' : url.pathname;
    const filePath = normalize(join(root, requested));
    if (!filePath.startsWith(root)) return new Response('forbidden', { status: 403 });
    const file = Bun.file(filePath);
    if (!(await file.exists())) return new Response('not found', { status: 404 });
    return new Response(file, { headers: { 'cache-control': 'no-store' } });
  },
});

console.log(`QORVEX explorer: http://127.0.0.1:${server.port}`);
console.log('Set the node URL in the header (default http://127.0.0.1:8545).');
