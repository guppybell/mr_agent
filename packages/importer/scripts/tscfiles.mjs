#!/usr/bin/env node
// Type-checks only the given files (and what they import) with the repo's base compiler options.
// Used by worker checks so a module can be verified before its sibling modules exist.
// Usage: node packages/importer/scripts/tscfiles.mjs <file.ts...>   (run from the repo root)
import { spawnSync } from 'node:child_process';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const files = process.argv.slice(2);
if (!files.length) { console.error('no files'); process.exit(2); }
const opts = ['--noEmit', '--strict', '--target', 'ES2022', '--module', 'ESNext', '--moduleResolution', 'Bundler',
  '--allowImportingTsExtensions', '--skipLibCheck', '--isolatedModules', '--types', 'node'];
const r = spawnSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), ...opts, ...files], { cwd: root, stdio: 'inherit' });
process.exit(r.status ?? 1);
