// ops/check.mjs: verifies the ops/ files against plan 13 (monitoring) and 4.12 (who gets told).
// Plain text/regex checks, no dependencies. Run: node ops/check.mjs
import { readFileSync } from 'node:fs';

const dir = new URL('./', import.meta.url);
const read = (p) => readFileSync(new URL(p, dir), 'utf8');
let failed = 0;
const ok = (cond, msg) => { if (cond) console.log('ok   ' + msg); else { failed++; console.log('FAIL ' + msg); } };

const rules = read('prometheus/rules.yml');
const am = read('alertmanager/alertmanager.yml');
const prom = read('prometheus/prometheus.yml');
const metrics = read('metrics.md');
const det = read('detection-test.md');

// --- rules.yml: one block per alert -> { expr, labels }
const blocks = rules.split(/\n\s*- alert: /).slice(1).map((b) => {
  const [head, ...rest] = b.split('\n');
  const body = rest.join('\n');
  const expr = (body.match(/^\s*expr: (.+)$/m) || [, ''])[1];
  const labels = [...body.matchAll(/(\w+): (\w+)/g)].filter((m) => !/expr|for/.test(m[1]))
    .map((m) => m[1] + '=' + m[2]).join(' ');
  return { name: head.trim(), expr, labels };
});
const byName = Object.fromEntries(blocks.map((b) => [b.name, b]));
const routed = (name, route) => !!byName[name] && new RegExp('route=' + route).test(byName[name].labels);
const paged = (name) => !!byName[name] && /severity=page/.test(byName[name].labels) && routed(name, 'system');

// Metrics: mr_<word> names used in rules must be listed in metrics.md.
const recorded = new Set([...rules.matchAll(/^\s*- record: (mr_[a-z_]+)/gm)].map((m) => m[1]));
const used = [...new Set([...rules.matchAll(/\bmr_[a-z_]+/g)].map((m) => m[0]))]
  .map((n) => n.replace(/_(bucket|count|sum)$/, ''))
  .filter((n) => !recorded.has(n));   // rule output series (record:) are not inputs
const unlisted = [...new Set(used)].filter((n) => !metrics.includes('`' + n + '`'));
ok(unlisted.length === 0, 'every rule metric is in metrics.md' + (unlisted.length ? ': missing ' + unlisted.join(', ') : ''));

// One agent's problem -> that agent + morning list, never a page.
for (const n of ['AgentWhatsAppDisconnected', 'AgentSessionNeedsRelink', 'AgentSessionSilent']) {
  ok(routed(n, 'agent') && !/severity=page/.test(byName[n]?.labels || '') && /morning/.test(am),
    n + ' routes to the agent and the morning list, not a page');
}
// System-wide -> page.
ok(paged('SystemSessionsDown') && /1 - avg\(mr_session_connected\) > 0\.1/.test(byName.SystemSessionsDown.expr),
  'page when more than 10% of sessions are down');
ok(paged('SystemPipelineStalled') && /> 300$/.test(byName.SystemPipelineStalled.expr) &&
  byName.SystemPipelineStalled.expr.includes('mr_inbox_oldest_age_seconds'),
  'page when the oldest unprocessed message is older than 5 minutes');
ok(paged('SystemDataErrors') && byName.SystemDataErrors.expr.includes('mr_db_errors_total'),
  'page on data errors');
const surge = rules.replace(/\n\s*for:/g, '');
ok(paged('SystemRestrictionSurge') && paged('SystemBanSurge') &&
  surge.includes('increase(mr_wa_restriction_total[10m]) > 0') && surge.includes('increase(mr_wa_ban_total[10m]) > 0'),
  'page on a surge of restrictions or bans');
// 5-second oldest-row warning: warning, never a page.
ok(!!byName.InboxOldestRowWarning && /mr_inbox_oldest_age_seconds > 5(\.0*)?$/.test(byName.InboxOldestRowWarning.expr) &&
  /severity=warning/.test(byName.InboxOldestRowWarning.labels) && !/severity=page/.test(byName.InboxOldestRowWarning.labels),
  'oldest-row warning fires above 5 seconds and is not a page');
// Timing: 15 s scrape, 45 s rule window, 10 s group wait; disconnect keeps the 60 s promise.
ok(/scrape_interval:\s*15s/.test(prom), 'prometheus scrapes every 15 seconds');
ok(byName.AgentWhatsAppDisconnected?.name && /for: 45s/.test(rules) &&
  new RegExp('alert: AgentWhatsAppDisconnected\\r?\\n\\s*expr: [^\\r\\n]+\\r?\\n\\s*for: 45s').test(rules),
  'disconnect rule uses a 45-second window');
ok(/group_wait:\s*10s/.test(am), 'alertmanager group_wait is 10 seconds');
// Routing shape: page only from the system route.
const pageRoute = /matchers:\s*\['route="system"'\][\s\S]*?receiver:\s*on-call-page/.test(am);
ok(pageRoute && !/route="(agent|morning)"[\s\S]{0,40}receiver:\s*on-call-page/.test(am),
  'only the system route pages a person');
ok(/route="agent"[\s\S]*?receiver:\s*agent-push[\s\S]*?continue:\s*true/.test(am),
  "an agent's problem also goes to the morning list");

// metrics.md: base units, no chat/phone id labels.
const labels = [...metrics.matchAll(/`([a-z_]+)`\s*\|\s*(gauge|counter|histogram)\s*\|([^|]*)\|/g)].map((m) => m[3]);
const badLabels = labels.filter((l) => /chat_?id|phone|jid|msisdn|account_?id|session_?id|user_?id/i.test(l));
ok(badLabels.length === 0, 'metrics.md has no chat or phone id labels');
const names = [...metrics.matchAll(/`(mr_[a-z_]+)`\s*\|/g)].map((m) => m[1]);
ok(names.length > 0 && names.every((n) => /^(mr_[a-z0-9_]*)_total$/.test(n) ||
  /_(seconds|bytes)$/.test(n) || /^mr_(session_connected|wa_capping_status|inbox_oldest_age_seconds|sessions_total)$/.test(n)),
  'metrics are in base units (seconds/bytes, _total counters)');

// detection-test.md: the 60-second design and the timing values.
ok(/60.second/i.test(det) && /15 s scrape|15 s/.test(det) && /for: 45s/.test(det) && /group_wait: 10s/.test(det) &&
  /kill/i.test(det) && /monthly/i.test(det), 'detection test covers the 60-second kill drill and timing');

console.log(failed ? `\n${failed} check(s) failed` : '\nall ops checks passed');
process.exit(failed ? 1 : 0);
