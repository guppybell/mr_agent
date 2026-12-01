#!/usr/bin/env node
// Tests how scripts/check.mjs handles test path arguments (plain node, no vitest):
// missing paths must fail the check with a message instead of being silently ignored by
// vitest's filter matching. Run: node scripts/check-selftest.mjs
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check.mjs', import.meta.url));
let failed = 0;
const check = (name, cond) => {
  if (cond) console.log(`ok   ${name}`);
  else { failed++; console.log(`FAIL ${name}`); }
};
const runCheck = (tests) =>
  spawnSync(process.execPath, [script, '--tsc=', ...tests], { encoding: 'utf8', windowsHide: true });
const out = (r) => (r.stdout || '') + (r.stderr || '');

// (a) One missing path: exit 1, print the message, and run nothing.
const a = runCheck(['packages/core/test/does-not-exist.test.ts']);
check('(a) missing path exits 1', a.status === 1);
check('(a) prints "check: test path not found: <path>"',
  out(a).includes('check: test path not found: packages/core/test/does-not-exist.test.ts'));
check('(a) does not run vitest', !out(a).includes('Test Files'));

// (b) One existing plus one missing path: the missing one must still fail the check.
const b = runCheck(['packages/core/test/normalize.test.ts', 'packages/core/test/missing.test.ts']);
check('(b) existing + missing path exits 1', b.status === 1);
check('(b) prints the message for the missing path',
  out(b).includes('check: test path not found: packages/core/test/missing.test.ts'));
check('(b) does not run vitest', !out(b).includes('Test Files'));

// (c) Only an existing path: the check runs and passes.
const c = runCheck(['packages/core/test/normalize.test.ts']);
check('(c) existing path exits 0', c.status === 0);

console.log(failed ? `\n${failed} check(s) failed` : '\nall check.mjs test-path checks passed');
process.exit(failed ? 1 : 0);
