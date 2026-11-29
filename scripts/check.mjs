#!/usr/bin/env node
// Runs one or more test files plus the type checks, from any copy of the repo.
// Worker copies (git worktrees) have no node_modules, so this links the main checkout's
// installed packages into the copy first. Override the source with MR_AGENT_DEPS.
//
// Usage: node scripts/check.mjs packages/core/test/send-guard.test.ts [more test files]
import { existsSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const deps = process.env.MR_AGENT_DEPS || 'C:/Users/USER/Desktop/Mr Agent/node_modules';
const local = resolve(root, 'node_modules');

if (!existsSync(resolve(local, 'vitest'))) {
  if (existsSync(local)) {
    console.error(`node_modules exists but has no vitest: ${local}`);
    process.exit(2);
  }
  symlinkSync(deps, local, 'junction');
}

const run = (args) => spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' }).status ?? 1;
const tests = process.argv.slice(2);
let code = run([resolve(local, 'vitest/vitest.mjs'), 'run', ...tests]);
for (const project of ['packages/core', 'packages/db', 'packages/shared'].filter(p => existsSync(resolve(root, p, 'tsconfig.json')))) {
  if (code === 0) code = run([resolve(local, 'typescript/bin/tsc'), '-p', project]);
}
process.exit(code);
