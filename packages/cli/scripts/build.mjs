import esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '..');
const distDir = path.join(pkgRoot, 'dist');

fs.mkdirSync(distDir, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(pkgRoot, 'src', 'index.ts')],
  outfile: path.join(distDir, 'zmt.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: ['node20'],
  banner: {
    js: '#!/usr/bin/env node',
  },
  logLevel: 'info',
});

console.log(`Built ${path.join(distDir, 'zmt.mjs')}`);
