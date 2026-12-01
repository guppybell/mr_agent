#!/usr/bin/env node
// Runs test files plus type checks, from any copy of the repo (main checkout, a session worktree,
// or a Cline worker's private copy).
//
// Worker copies have no node_modules. This links them from a "deps root": MR_AGENT_ROOT, or the
// main checkout by default. It links the root node_modules AND each workspace package's own
// node_modules (pnpm keeps package dependencies there), but only where the copy has none.
// A session working in its own worktree sets MR_AGENT_ROOT to that worktree (after `pnpm install`)
// before running `cw`, so its workers see the dependencies that session added.
//
// Usage: node scripts/check.mjs [--tsc=apps/api,packages/db] <test files...>
//   --tsc=  type-check these projects (each needs a tsconfig.json). Default: packages/core, packages/db,
//           packages/shared (those that exist). Use --tsc= (empty) to skip type checks.
import { existsSync, readdirSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const depsRoot = resolve(process.env.MR_AGENT_ROOT || 'C:/Users/USER/Desktop/Mr Agent');

function link(rel) {
  const here = join(root, rel, 'node_modules');
  const there = join(depsRoot, rel, 'node_modules');
  if (existsSync(here) || !existsSync(there) || resolve(here) === resolve(there)) return;
  symlinkSync(there, here, 'junction');
}
link('.');
for (const group of ['apps', 'packages']) {
  const dir = join(root, group);
  if (!existsSync(dir)) continue;
  for (const name of readdirSync(dir)) {
    if (existsSync(join(dir, name, 'package.json'))) link(join(group, name));
  }
}
const nm = join(root, 'node_modules');
if (!existsSync(join(nm, 'vitest'))) {
  console.error(`no vitest in ${nm}; run pnpm install in ${depsRoot}`);
  process.exit(2);
}

const args = process.argv.slice(2);
const tscArg = args.find(a => a.startsWith('--tsc='));
const tests = args.filter(a => !a.startsWith('--tsc='));
const projects = tscArg !== undefined
  ? tscArg.slice(6).split(',').filter(Boolean)
  : ['packages/core', 'packages/db', 'packages/shared'];

// Vitest treats positional paths as filters, so a path matching nothing is silently ignored and
// the run passes without it. Every named test path must exist (file or folder, relative to the
// root) or the check is invalid: report each one and stop before running anything.
const missing = tests.filter((t) => !existsSync(resolve(root, t)));
if (missing.length) {
  for (const t of missing) console.error(`check: test path not found: ${t}`);
  process.exit(1);
}

const run = (a) => spawnSync(process.execPath, a, { cwd: root, stdio: 'inherit', windowsHide: true }).status ?? 1;
let code = tests.length ? run([join(nm, 'vitest/vitest.mjs'), 'run', ...tests]) : 0;
for (const p of projects.filter(p => existsSync(join(root, p, 'tsconfig.json')))) {
  if (code === 0) code = run([join(nm, 'typescript/bin/tsc'), '-p', p]);
}
process.exit(code);
