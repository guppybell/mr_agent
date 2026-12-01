#!/usr/bin/env node
// Smoke test of the local stack (docs/RUNNING.md), run while scripts/dev-all.mjs is up:
//   node scripts/smoke.mjs                 (stack already running)
//   node scripts/smoke.mjs --with-stack    starts dev-all itself, runs the steps, stops it, exit 0 on PASS
//
// Steps: inject a client message through the session host's POST /dev/inject, wait (max 60 s) until the
// API lists the message and a draft for that chat, approve the draft with POST /v1/drafts/:id/send,
// wait until GET /dev/sent on the host lists the send and the message status is 'sent', then check the
// echo did not create a duplicate row. With --with-stack a last step also loads the web app's root page
// (200 with an HTML document within 90 s). Prints PASS or FAIL with the failing step. Exit code 0 only on PASS.
//
// The demo account is dev-all's: its TOTP secret is read from the local database (meta.demo_session) and
// the sign-in code is generated from it, so no phone or authenticator app is involved.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const API = 'http://127.0.0.1:4000';
const HOST = 'http://127.0.0.1:4300';
const DEMO_EMAIL = 'demo@mr-agent.local';
const WAIT_MS = 60_000;
// A JID outside the demo number's own range: the smoke test injects from this contact only.
const CHAT_JID = '971500000001@s.whatsapp.net';

const log = (m) => process.stdout.write(m + '\n');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
/** An absolute file path as an ESM specifier (dynamic import on Windows needs file://). */
const fileUrl = (p) => new URL(`file:///${resolve(p).replace(/\\/g, '/')}`).href;

/** The last `n` lines of logs/<service>.log (what dev-all wrote for that service), or null when absent. */
function logTail(service, n) {
  const file = join(ROOT, 'logs', `${service}.log`);
  try {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter(l => l.trim().length > 0);
    return lines.length === 0 ? null : lines.slice(-n);
  } catch { return null; }
}

/** Prints the tail of the API's log on a failure: dev-all writes every service's output to logs/<service>.log. */
function printApiLog() {
  const lines = logTail('api', 40);
  log('--- logs/api.log (last 40 lines) ---');
  if (lines === null) log('(logs/api.log is empty or missing: was the stack started by node scripts/dev-all.mjs?)');
  else for (const line of lines) log(line);
  log('--- end of logs/api.log ---');
}

/** tsx's package directory from the installed packages (.pnpm holds it when the root has no copy). */
function tsxPackage() {
  const pkg = join(ROOT, 'node_modules', 'tsx', 'package.json');
  if (existsSync(pkg)) return dirname(pkg);
  const pnpm = join(ROOT, 'node_modules', '.pnpm');
  for (const dir of existsSync(pnpm) ? readdirSync(pnpm).filter(n => n.startsWith('tsx@')) : []) {
    const v = join(pnpm, dir, 'node_modules', 'tsx', 'package.json');
    if (existsSync(v)) return dirname(v);
  }
  throw new Error('tsx is not installed: run pnpm install (or node scripts/check.mjs --tsc=, which links node_modules)');
}

/** One HTTP call; returns { status, body } with the body parsed when it is JSON. */
async function call(url, init = {}) {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
  const text = await r.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: r.status, body };
}
const json = (method, body, headers = {}) => ({ method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

/** The stack's env: dev-all prints it to stderr as [service] lines; it never writes a file. */
function envFromDevAll(out) {
  const env = {};
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*\[[^\]]+\]\s*([A-Z0-9_]+)=(.*)$/.exec(line);
    if (m) env[m[1]] = m[2];
  }
  return env;
}

/** The demo TOTP secret: from the database meta table dev-all filled, else from the dev-all output. */
async function demoTotp(env) {
  try {
    const pg = await import(fileUrl(join(ROOT, 'node_modules', 'pg', 'lib', 'index.js')));
    const Client = pg.default?.Client ?? pg.Client;
    const c = new Client({ connectionString: 'postgres://mr_agent:mr_agent_dev@localhost:55432/mr_agent' });
    await c.connect();
    try {
      const r = await c.query(`SELECT value FROM meta WHERE key = 'demo_session'`);
      const secret = r.rows[0]?.value?.totpSecret;
      if (typeof secret === 'string' && secret.length > 0) return secret;
    } finally {
      await c.end();
    }
  } catch { /* fall through to the dev-all output */ }
  return env.DEMO_TOTP_SECRET ?? null;
}

/** A 6-digit TOTP code (RFC 6238, SHA-1, 30 s, 6 digits) for the demo secret, generated with the API's own function. */
async function totpCode(secretB64) {
  const secret = Buffer.from(secretB64, 'base64');
  const { register } = await import(fileUrl(join(tsxPackage(), 'dist', 'esm', 'api', 'index.mjs')));
  register();
  const { hotp, stepAt } = await import(fileUrl(join(ROOT, 'apps', 'api', 'src', 'auth', 'totp.ts')));
  return hotp(secret, stepAt(new Date()));
}

/** Polls fn until it returns a truthy value or the deadline passes; returns the last value. */
async function until(fn, ms = WAIT_MS, everyMs = 500) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(everyMs);
  }
  return last;
}

/** Runs the steps; throws { step, detail } at the first failure. Returns the facts it checked. */
async function run(token, env = {}) {
  const auth = { authorization: `Bearer ${token}` };
  // The session host's control API only takes its INTERNAL_TOKEN (service to service). The smoke is run by
  // the person who started dev-all, which prints the dev token on stderr ([service] KEY=VALUE lines).
  const internal = typeof env.INTERNAL_TOKEN === 'string' && env.INTERNAL_TOKEN ? { authorization: `Bearer ${env.INTERNAL_TOKEN}` } : null;
  const hostAuth = internal ?? auth;

  // 1. Inject a client message: the API's signed-in dev route forwards it to the session host, whose
  // FakeEngine emits it as a live message (exactly like a socket message).
  const waId = `SMOKE-${Date.now()}`;
  const injected = await call(`${API}/v1/dev/inject`, json('POST', { chatJid: CHAT_JID, text: 'Hello, is the flat still available?', waId }, auth));
  if (injected.status !== 200 || injected.body?.ok !== true) {
    throw { step: 'inject', detail: `POST /v1/dev/inject answered ${injected.status} ${JSON.stringify(injected.body)}` };
  }

  // 2. The API lists the message (the chat was created by the pipeline) ...
  const stored = await until(async () => {
    const r = await call(`${API}/v1/chats?`, { headers: auth });
    if (r.status !== 200) return null;
    return (r.body?.items ?? []).find(c => c.id && c.lastMessagePreview && c.lastMessagePreview.includes('still available')) ?? null;
  });
  if (!stored) throw { step: 'api-message', detail: `the API did not show the injected message within ${WAIT_MS / 1000} s` };

  const history = await call(`${API}/v1/chats/${stored.id}/messages`, { headers: auth });
  const message = (history.body?.items ?? []).find(m => m.fromMe === false && typeof m.text === 'string' && m.text.includes('still available'));
  if (!message) throw { step: 'api-message', detail: 'the chat history does not contain the injected message' };

  // 3. ... and a draft for that chat, once the workers and the brain (fake) answered.
  const draft = await until(async () => {
    const r = await call(`${API}/v1/chats/${stored.id}/drafts`, { headers: auth });
    return r.status === 200 && Array.isArray(r.body) && r.body.length > 0 ? r.body[0] : null;
  });
  if (!draft) throw { step: 'api-draft', detail: `no draft for the chat within ${WAIT_MS / 1000} s (workers up? brain up?)` };

  // 4. Approve it: the API queues the send for the session host.
  const key = `smoke-${Date.now()}`;
  const approved = await call(`${API}/v1/drafts/${draft.id}/send`, json('POST', { idempotencyKey: key }, auth));
  if (approved.status !== 200 || typeof approved.body?.messageId !== 'string') {
    throw { step: 'approve', detail: `POST /v1/drafts/:id/send answered ${approved.status} ${JSON.stringify(approved.body)}` };
  }
  const sentMessageId = approved.body.messageId;

  // 5. The host was asked to send it (dev /dev/sent, service to service) and the message row is 'sent'.
  // The last answer is kept so a failure reports the HTTP status (a 401 here means the smoke lacked the
  // stack's INTERNAL_TOKEN, not that the send never reached the host).
  let lastSentStatus = null;
  const sent = await until(async () => {
    const r = await call(`${HOST}/dev/sent`, { headers: hostAuth });
    lastSentStatus = r.status;
    if (r.status !== 200) return null;
    return (r.body?.sent ?? []).find(s => s.chatJid === CHAT_JID && typeof s.text === 'string' && s.text.length > 0) ?? null;
  });
  if (!sent) {
    throw {
      step: 'host-sent',
      detail: `GET /dev/sent does not list the send within ${WAIT_MS / 1000} s (last answer: ${lastSentStatus === null ? 'no response' : `HTTP ${lastSentStatus}`}${internal ? '' : '; no INTERNAL_TOKEN for the session host'})`,
    };
  }

  const status = await until(async () => {
    const r = await call(`${API}/v1/chats/${stored.id}/messages`, { headers: auth });
    const m = (r.body?.items ?? []).find(x => x.id === sentMessageId);
    return m && m.status === 'sent' ? m : null;
  });
  if (!status) throw { step: 'sent-status', detail: 'the sent message did not reach status "sent" within 60 s' };

  // 6. The fake engine echoes our send (fromMe, same wa id): it must not create a second row.
  let rows = [];
  const noDuplicate = await (async () => {
    await sleep(1500);   // the echo is delivered right after the send; give the pipeline a moment
    const r = await call(`${API}/v1/chats/${stored.id}/messages`, { headers: auth });
    rows = r.body?.items ?? [];
    const fromMe = rows.filter(m => m.fromMe === true);
    return fromMe.length === 1 && fromMe[0].id === sentMessageId;
  })();
  if (!noDuplicate) {
    throw { step: 'no-duplicate', detail: `the chat shows ${rows.filter(m => m.fromMe === true).length} rows from us for one send (echo duplicated?)` };
  }

  // The chat must still show exactly one inbound message too (the injected one), not two copies of it.
  const inbound = rows.filter(m => m.fromMe === false && typeof m.text === 'string' && m.text.includes('still available'));
  if (inbound.length !== 1) throw { step: 'no-duplicate', detail: `the injected message appears ${inbound.length} times` };

  // 7. And the whole list is stable on a second read: the same two messages.
  const again = await call(`${API}/v1/chats/${stored.id}/messages`, { headers: auth });
  if ((again.body?.items ?? []).length !== rows.length) throw { step: 'no-duplicate', detail: 'the message list changed between two reads (duplicate echo)' };

  return { chatId: stored.id, messageId: message.id, draftId: draft.id, sentMessageId, waMessageId: sent.waMessageId };
}

/**
 * The session host's dev routes (POST /dev/inject, GET /dev/sent) are behind the control API, which only
 * accepts `Authorization: Bearer <INTERNAL_TOKEN>` (service to service; the smoke process is not a service
 * and must not hold that token). The API mounts signed-in dev proxies at POST /dev/inject and GET /dev/sent
 * (plan 8.4, dev only) that forward the call to that account's session host with the token, so the smoke
 * calls them through the API with its normal access token.
 */
const HOST_DEV = 'http://127.0.0.1:4300';

/** Sign-in with the demo user's authenticator-app code (generated from its stored secret). */
async function signIn(totpSecret) {
  const started = await call(`${API}/v1/auth/login`, json('POST', { email: DEMO_EMAIL }));
  if (started.status !== 200) throw { step: 'sign-in', detail: `POST /v1/auth/login answered ${started.status}` };
  const code = await totpCode(totpSecret);
  const verified = await call(`${API}/v1/auth/verify`, json('POST', { email: DEMO_EMAIL, code }));
  if (verified.status !== 200 || typeof verified.body?.accessToken !== 'string') {
    throw { step: 'sign-in', detail: `POST /v1/auth/verify answered ${verified.status} ${JSON.stringify(verified.body)}` };
  }
  return verified.body.accessToken;
}

/** Waits for the stack to answer, so --with-stack does not race the services. */
async function waitForApi(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await call(`${API}/v1/auth/login`, json('POST', { email: DEMO_EMAIL })); if (r.status < 500) return true; } catch { /* not up yet */ }
    await sleep(500);
  }
  return false;
}

/**
 * Starts dev-all in the background, runs the steps against it and stops it. The steps run here, in this
 * process, so there is one exit code (0 only on PASS).
 */
async function withStack() {
  let output = '';
  // dev-all keeps an INTERNAL_TOKEN already in its environment (scripts/dev-all.mjs generatedSecrets), so
  // the smoke generates it here and hands the same value to the stack and to run(). dev-all never prints
  // secrets, so this is the only way to know the token the session host's dev routes accept. Never printed.
  const internalToken = randomBytes(24).toString('base64url');
  const devAll = spawn(process.execPath, [join(ROOT, 'scripts', 'dev-all.mjs')],
    { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, INTERNAL_TOKEN: internalToken } });
  const collect = (buf) => {
    const text = buf.toString('utf8');
    output += text;
    for (const line of text.split(/\r?\n/)) if (line.trim()) process.stderr.write('[dev-all] ' + line + '\n');
  };
  devAll.stdout.on('data', collect);
  devAll.stderr.on('data', collect);
  const exited = new Promise(r => devAll.once('exit', code => r(code)));
  let stopCode = null;

  try {
    if (!await waitForApi(150_000)) throw { step: 'start-stack', detail: 'dev-all did not bring the API up within 150 s' };
    const totpSecret = await demoTotp(envFromDevAll(output));
    if (!totpSecret) throw { step: 'sign-in', detail: 'the demo TOTP secret is missing (dev-all has not created the demo account?)' };
    const token = await signIn(totpSecret);
    const facts = await run(token, { INTERNAL_TOKEN: internalToken });
    // Last step, web-home (only with the stack: the web app is dev-all's): the root page must answer 200
    // with an HTML document. Poll every 2 s for 90 s; the first pages load while Turbopack compiles.
    let lastHomeStatus = null;
    const home = await until(async () => {
      try {
        const r = await call('http://localhost:3000/');
        lastHomeStatus = r.status;
        return r.status === 200 && typeof r.body === 'string' && r.body.includes('<html') ? true : null;
      } catch { return null; }
    }, 90_000, 2_000);
    if (!home) throw { step: 'web-home', detail: `GET http://localhost:3000/ did not answer 200 with an HTML page within 90 s (last status: ${lastHomeStatus === null ? 'no response' : `HTTP ${lastHomeStatus}`})` };
    stopCode = 0;
    return facts;
  } finally {
    devAll.kill('SIGTERM');
    const done = await Promise.race([exited, sleep(20_000).then(() => 'timeout')]);
    if (done === 'timeout') { devAll.kill('SIGKILL'); await Promise.race([exited, sleep(5000)]); }
    if (stopCode === null) process.exitCode = 1;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const withStackFlag = args.includes('--with-stack');
  const unknown = args.filter(a => a !== '--with-stack');
  if (unknown.length > 0) {
    log(`usage: node scripts/smoke.mjs [--with-stack] (unknown: ${unknown.join(' ')})`);
    process.exitCode = 2;
    return;
  }
  try {
    let facts;
    if (withStackFlag) {
      facts = await withStack();
    } else {
      const totpSecret = await demoTotp({});
      if (!totpSecret) throw { step: 'sign-in', detail: 'the demo TOTP secret is missing: run node scripts/dev-all.mjs first' };
      const token = await signIn(totpSecret);
      // A stack started elsewhere: its dev-all output (the INTERNAL_TOKEN line) is not available here, and
      // the session host's /dev/sent is behind that token. DEV_INTERNAL_TOKEN lets the operator supply it.
      facts = await run(token, { INTERNAL_TOKEN: process.env.DEV_INTERNAL_TOKEN ?? '' });
    }
    log(`PASS: injected, drafted, approved and sent one message (chat ${facts.chatId}, message ${facts.sentMessageId})`);
    process.exitCode = 0;
  } catch (e) {
    const step = e && typeof e === 'object' && 'step' in e ? e.step : 'unknown';
    const detail = e && typeof e === 'object' && 'detail' in e ? e.detail : (e instanceof Error ? e.message : String(e));
    log(`FAIL at step "${step}": ${detail}`);
    printApiLog();
    process.exitCode = 1;
  }
}

await main();
