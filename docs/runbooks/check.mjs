// docs/runbooks/check.mjs: checks the runbooks against plan 13 (items 1-6) and plan 4.13 (ban playbook).
// Plain text checks, no dependencies. Run: node docs/runbooks/check.mjs
import { readFileSync } from 'node:fs';

const dir = new URL('./', import.meta.url);
const read = (p) => readFileSync(new URL(p, dir), 'utf8').replace(/\r\n/g, '\n');
let failed = 0;
const ok = (cond, msg) => { if (cond) console.log('ok   ' + msg); else { failed++; console.log('FAIL ' + msg); } };
const has = (text, ...words) => words.every((w) => text.toLowerCase().includes(w.toLowerCase()));

// Required steps and tells per plan section. Each entry: [label, words that must all appear].
const required = {
  '1-baileys-broken.md': [
    ['kill switch to view and draft only', ['kill switch', 'view and draft only']],
    ['WAHA fallback', ['WAHA']],
  ],
  '2-ban-wave.md': [
    ['stop all sends', ['stop all sends']],
    ['assess', ['Assess']],
    ['tell agents', ['Tell the agents']],
  ],
  '3-login-leak.md': [
    ['log every session out', ['sock.logout()', 'needs_relink']],
    ['rotate keys', ['Rotate keys', 'dek_version']],
    ['tell the agents', ['Tell the agents']],
    ['UAE Data Office immediately', ['UAE Data Office', 'immediately']],
  ],
  '4-redis-postgres-outage.md': [
    ['Redis', ['Redis']],
    ['Postgres', ['Postgres']],
    ['shared Docker services untouched', ['shared Docker services']],
  ],
  '5-data-breach.md': [
    ['personal data', ['personal data']],
    ['UAE Data Office immediately', ['UAE Data Office', 'immediately']],
    ['lawyer decides notice', ['lawyer']],
  ],
  '6-offboarding.md': [
    ['log the session out', ['sock.logout()']],
    ['delete the login keys', ['login keys', 'delete']],
    ['export or delete per retention policy', ['export', 'retention policy']],
    ['confirm in writing', ['confirm', 'in writing']],
  ],
  'ban-playbook.md': [
    ['detect it', ['Detect']],
    ['stop everything for that number', ['Stop everything for that number']],
    ['Request a review', ['Request a review']],
    ['record what happened', ['Record']],
    ['never restart, log out or re-link', ['Never restart, log out or re-link']],
  ],
};

const rules = read('../../ops/prometheus/rules.yml');
const alertNames = [...rules.matchAll(/- alert: (\w+)/g)].map((m) => m[1]);
const files = ['README.md', 'ban-playbook.md', ...Object.keys(required)];
const runbooks = files.filter((f) => f !== 'README.md');
const bodies = Object.fromEntries(files.map((f) => [f, read(f)]));

// Every listed file exists, has the four sections, numbered steps, alert names that really exist,
// no phone-number-like sequences, and no quoted legal deadline.
for (const f of runbooks) {
  const t = bodies[f];
  ok(has(t, '## When to use') && has(t, '## Steps') && has(t, '## Done when') && has(t, '## Tell'),
    f + ' has When to use / Steps / Done when / Tell');
  const steps = (t.split('## Steps')[1] || '').split('## Done')[0];
  ok(/^1\. /m.test(steps) && /^2\. /m.test(steps), f + ' has numbered steps starting at 1');
  const named = [...t.matchAll(/`([A-Z][A-Za-z]+)`/g)].map((m) => m[1]).filter((n) => /^(System|Agent|Inbox)/.test(n));
  const missing = [...new Set(named)].filter((n) => !alertNames.includes(n));
  ok(missing.length === 0, f + ' alert names exist in ops/prometheus/rules.yml' + (missing.length ? ': ' + missing.join(', ') : ''));
  ok(!/(?:\+?971|\b0?5\d)[\s-]?\d{3}[\s-]?\d{4}\b/.test(t), f + ' holds no phone-number-like text');
  ok(!/\b72 hours\b|\b\d+ (days|hours)\b[^.]*\b(deadline|legal|by law)\b/i.test(t),
    f + ' does not quote a legal deadline (unknown ones say confirm with lawyer)');
  ok(!/(cancel|dismiss|silence) the alert/i.test(t), f + ' does not tell anyone to silence alerts');
}
ok(alertNames.includes('SystemBanSurge') && alertNames.includes('SystemRestrictionSurge') &&
  alertNames.includes('AgentWhatsAppDisconnected'), 'the ban-wave and disconnect alerts exist');

// The directives each named plan section requires, in the right runbook.
for (const [f, checks] of Object.entries(required)) {
  for (const [label, words] of checks) ok(has(bodies[f], ...words), f + ': ' + label);
}

// README indexes every runbook and states the house rules.
for (const f of runbooks) ok(bodies['README.md'].includes('](' + f + ')'), 'README links ' + f);
ok(has(bodies['README.md'], '## What every runbook has') && has(bodies['README.md'], '**When to use**', '**Steps**',
  '**Done when**', '**Tell**'), 'README explains the four sections every runbook has');
ok(has(bodies['README.md'], 'never log message text', 'phone numbers') && has(bodies['README.md'], 'incident record'),
  'README house rules: no text, phone numbers or keys in logs; write the incident record');
ok(has(bodies['3-login-leak.md'], 'confirm with lawyer') && has(bodies['5-data-breach.md'], 'confirm with lawyer') &&
  has(bodies['6-offboarding.md'], 'confirm with lawyer'), 'unknown legal deadlines say confirm with lawyer');

console.log(failed ? `\n${failed} check(s) failed` : '\nall runbook checks passed');
process.exit(failed ? 1 : 0);
