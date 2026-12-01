// Preload for the TypeScript services (node --import scripts/tsx-run.mjs <file>): registers the tsx loader
// so node runs apps/*/src/main.ts and the .ts modules they import without a build step, then hands over to
// the entry. (Registering and then importing the entry here, rather than `node --import tsx <entry>`, works
// the same on every platform.) The tsx package comes with the installed packages; a copy without its own
// root install finds the one pnpm keeps in .pnpm. dev-all only; nothing is written to disk.
// This file has no imports of its own, so loading it before Node picks its module system is safe.
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The tsx package directory: the root install, else the copy pnpm keeps in .pnpm. */
function tsxPackage() {
  const pkg = join(root, 'node_modules', 'tsx', 'package.json');
  if (existsSync(pkg)) return dirname(pkg);
  const pnpm = join(root, 'node_modules', '.pnpm');
  for (const dir of existsSync(pnpm) ? readdirSync(pnpm).filter(n => n.startsWith('tsx@')) : []) {
    const v = join(pnpm, dir, 'node_modules', 'tsx', 'package.json');
    if (existsSync(v)) return dirname(v);
  }
  throw new Error('tsx is not installed: run pnpm install (or node scripts/check.mjs --tsc=, which links node_modules)');
}

// The package's own ESM API (dist/esm/api/index.mjs) exports register(), which installs its loader.
export const { register } = await import(pathToFileURL(join(tsxPackage(), 'dist', 'esm', 'api', 'index.mjs')).href);
register();
