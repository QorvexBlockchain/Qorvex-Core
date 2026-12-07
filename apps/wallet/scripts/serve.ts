/**
 * Minimal static server for local wallet development, on loopback only.
 * `bun run dev` builds and then serves this.
 */
import { join, normalize, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..', 'dist');
const port = Number(process.env.PORT ?? 4173);

const server = Bun.serve({
  hostname: '127.0.0.1',
  port,
  async fetch(request) {
    const url = new URL(request.url);
    const requested = url.pathname === '/' ? '/index.html' : url.pathname;
    // Resolve inside dist only: no path traversal.
    const filePath = normalize(join(root, requested));
    if (!filePath.startsWith(root)) return new Response('forbidden', { status: 403 });
    const file = Bun.file(filePath);
    if (!(await file.exists())) return new Response('not found', { status: 404 });
    return new Response(file);
  },
});

console.log(`QORVEX wallet on http://127.0.0.1:${server.port}`);
console.log('The node must allow CORS from this origin (the QORVEX RPC does).');
