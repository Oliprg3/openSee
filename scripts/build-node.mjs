// Bundles the Electron main process, the preload script and the MCP stdio server with esbuild.
import { build } from 'esbuild';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(root, 'dist-electron');
mkdirSync(out, { recursive: true });

const common = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: false,
  logLevel: 'warning',
  absWorkingDir: root,
  define: { 'process.env.NODE_ENV': '"production"' },
};

await build({
  ...common,
  entryPoints: ['src/main/main.ts'],
  outfile: resolve(out, 'main.cjs'),
  external: ['electron'],
});

await build({
  ...common,
  entryPoints: ['src/preload/index.ts'],
  outfile: resolve(out, 'preload.cjs'),
  external: ['electron'],
});

await build({
  ...common,
  entryPoints: ['src/mcp/server.ts'],
  outfile: resolve(out, 'mcp-server.cjs'),
});

console.log('Bundled main.cjs, preload.cjs, mcp-server.cjs → dist-electron');
