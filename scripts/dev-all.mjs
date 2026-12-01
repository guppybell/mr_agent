#!/usr/bin/env node
// One command that starts the whole local stack (docs/RUNNING.md): checks the Docker services, applies
// the migrations, creates the demo account/user/session (fake engine, 30 days past linking so the send
// guard's warm-up allows sends), then starts every process as a child with windowsHide: true and prints
// one line per service the moment it answers.
//
// Usage: node scripts/dev-all.mjs        (Ctrl+C stops every child; a child that exits stops the rest)
//
// Env for every service = .env.example + generated dev secrets (INTERNAL_TOKEN, JWT_SECRET,
// LOCAL_MASTER_KEY) + the dev defaults below. Nothing here writes a file: no logs, no secrets on disk.
// The secrets and the demo TOTP secret are stored in the local database meta table (demo_session) so
// scripts/smoke.mjs can sign in while this stack runs; they are dev-only values.
//
// Plain Node ESM, no dependencies beyond the workspace (pg) and the installed tsx/next.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';


const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_EMAIL = 'demo@mr-agent.local';
const DEMO_ACCOUNT = 'Demo Brokerage';

/** Prints one line per service when it is ready; everything else goes to stderr. */
const out = (m) => process.stdout.write(m + '\n');
const err = (m) => process.stderr.write(m + '\n');

/** An absolute file path as an ESM specifier (dynamic import on Windows needs file://). */
const toFileUrl = (p) => new URL(`file:///${resolve(p).replace(/\\/g, '/')}`).href;

/**
 * argv of one service: scripts/tsx-register.mjs (preloaded with node --import) registers the installed tsx
 * loader, so the .ts sources and the workspace packages run without a build step. --import takes a module
 * specifier: on Windows an absolute path must be a file:// URL.
 */
const TSX_REGISTER = `file:///${join(ROOT, 'scripts', 'tsx-register.mjs').replace(/\\/g, '/')}`;
function tsxArgs(rel) {
  need('scripts/tsx-register.mjs');
  return ['--import', TSX_REGISTER, resolve(ROOT, rel)];
}

function need(name) {
  const p = join(ROOT, name);
  if (!existsSync(p)) throw new Error(`${name} is missing: run pnpm install (or node scripts/check.mjs --tsc=) in ${ROOT}`);
  return p;
}

/** .env.example as a map (KEY=VALUE lines, # comments). */
export function readEnvExample(root = ROOT) {
  const env = {};
  for (const line of readFileSync(join(root, '.env.example'), 'utf8').split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) env[m[1]] = m[2];
  }
  return env;
}

/** Random dev secrets; generated once per dev-all run (never written to a file). */
export function generatedSecrets() {
  return {
    INTERNAL_TOKEN: randomBytes(24).toString('base64url'),
    JWT_SECRET: randomBytes(48).toString('base64url'),
    LOCAL_MASTER_KEY: randomBytes(32).toString('hex'),
    DEMO_TOTP_SECRET: randomBytes(20).toString('base64url'),
  };
}

/**
 * The environment every service gets: .env.example plus the generated dev secrets and the dev defaults
 * (loopback URLs, fake engines, a doc-parser stub when Docling is not installed).
 */
export function baseEnv(secrets, envExample = readEnvExample()) {
  const docParser = process.env.DOC_PARSER_URL || 'http://127.0.0.1:4599';
  return {
    ...envExample,
    ...secrets,
    KMS_MODE: 'local',
    DIRECT_DATABASE_URL: envExample.APP_DATABASE_URL,
    SESSION_HOST_URL: 'http://127.0.0.1:4300',
    SUPERVISOR_URL: 'http://127.0.0.1:4200',
    WEB_ORIGINS: 'http://localhost:3000',
    BRAIN_URL: 'http://127.0.0.1:4100',
    DOC_PARSER_URL: docParser,
    NEXT_PUBLIC_API_URL: 'http://localhost:4000',
    // Dev placeholders the webhook plugin reads (a real Meta app sets its own).
    META_APP_SECRET: randomBytes(16).toString('hex'),
    META_VERIFY_TOKEN: randomBytes(12).toString('base64url'),
    EMBEDDINGS_URL: 'http://127.0.0.1:4598',
    NODE_ENV: 'development',
  };
}

// ---------------------------------------------------------------- checks

let pgMod = null;
/** pg resolved from the installed packages (scripts/ has no node_modules of its own). */
async function loadPg(root = ROOT) {
  if (pgMod !== null) return pgMod;
  pgMod = await import(toFileUrl(join(root, 'node_modules', 'pg', 'lib', 'index.js')));
  return pgMod;
}

/** This script's own TypeScript imports (packages/db migrate, the auth service) need the same tsx loader. */
let tsxRegistered = null;
async function registerTsx() {
  if (tsxRegistered === null) tsxRegistered = import(TSX_REGISTER).then((reg) => reg.register());
  await tsxRegistered;
}

async function db(env) {
  const pg = await loadPg();
  const Client = pg.default?.Client ?? pg.Client;
  const c = new Client({ connectionString: env.DATABASE_URL });
  await c.connect();
  return c;
}

/** Same checks as scripts/check-services.mjs: pgvector + RLS role, Redis read/write, S3 put/get. */
async function checkServices(env) {
  const c = await db(env);
  try {
    const ext = await c.query(`select extname from pg_extension where extname in ('vector','pg_trgm','citext') order by 1`);
    if (ext.rows.length < 3) throw new Error('postgres extensions missing: run docker compose up -d');
    const role = await c.query(`select rolbypassrls from pg_roles where rolname='app_user'`);
    if (role.rows.length === 0) throw new Error('app_user missing: run docker compose up -d');
  } finally {
    await c.end();
  }
  const { createClient } = await import(toFileUrl(join(ROOT, 'node_modules', 'redis', 'dist', 'index.js')));
  const r = createClient({ url: env.REDIS_URL });
  r.on('error', () => undefined);
  await r.connect();
  try {
    await r.set('healthcheck', 'pong');
    if ((await r.get('healthcheck')) !== 'pong') throw new Error('redis read/write failed');
  } finally {
    await r.quit();
  }
  const s3 = await import(toFileUrl(join(ROOT, 'node_modules', '@aws-sdk', 'client-s3', 'dist-cjs', 'index.js')));
  const client = new s3.S3Client({
    endpoint: env.S3_ENDPOINT, region: 'us-east-1', forcePathStyle: true,
    credentials: { accessKeyId: env.S3_ACCESS_KEY, secretAccessKey: env.S3_SECRET_KEY },
  });
  for (const b of ['media', 'library', 'exports', 'quarantine']) {
    try { await client.send(new s3.CreateBucketCommand({ Bucket: b })); } catch (e) { if (!/BucketAlready/.test(e.name)) throw e; }
  }
  await client.send(new s3.PutObjectCommand({ Bucket: 'media', Key: 'healthcheck.txt', Body: 'hello' }));
  const obj = await client.send(new s3.GetObjectCommand({ Bucket: 'media', Key: 'healthcheck.txt' }));
  if ((await obj.Body.transformToString()) !== 'hello') throw new Error('s3 read/write failed');
}

/** packages/db/migrations on DATABASE_URL (the owner role). */
export async function runMigrations(env) {
  await registerTsx();
  const { migrate } = await import(toFileUrl(join(ROOT, 'packages', 'db', 'src', 'migrate.ts')));
  const c = await db(env);
  try {
    return await migrate(c);
  } finally {
    await c.end();
  }
}

// ---------------------------------------------------------------- demo data

/** A 6-digit TOTP code for a base32 secret at `now` (RFC 6238, SHA-1, 30 s, 6 digits). */
export function totp(secretB32, now = Date.now()) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(secretB32).toUpperCase().replace(/=+$/, '');
  let bits = '';
  for (const ch of clean) bits += alphabet.indexOf(ch).toString(2).padStart(5, '0');
  const key = Buffer.alloc(Math.floor(bits.length / 8));
  for (let i = 0; i < key.length; i++) key[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 1000 / 30)));
  const h = createHash('sha1').update(Buffer.concat([key, counter])).digest();
  const o = h[h.length - 1] & 0x0f;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, '0');
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Creates the demo account, user and wa_session if the user does not exist yet, and remembers the TOTP
 * secret in the local database (meta.demo_session) for scripts/smoke.mjs. The session is marked
 * connected, privacy_done = true and linked 30 days ago, so the send guard's warm-up allows sends.
 * Returns ids only.
 */
export async function ensureDemo(env, secrets, { email = DEMO_EMAIL, accountName = DEMO_ACCOUNT } = {}) {
  const c = await db(env);
  try {
    // A dev-only note table in the local database (not a file in the repo); values are local secrets.
    await c.query(`CREATE TABLE IF NOT EXISTS meta (key text PRIMARY KEY, value jsonb NOT NULL)`);
    const found = await c.query('SELECT value FROM meta WHERE key = $1', ['demo_session']);
    const note = found.rows[0]?.value ?? null;
    const user = note && UUID.test(note.userId ?? '') && UUID.test(note.accountId ?? '') && note.email === email
      ? { user_id: note.userId, account_id: note.accountId }
      // A shared local database may already have the demo user from an earlier run (ids only).
      : (await c.query('SELECT user_id, account_id FROM auth_find_user($1)', [email])).rows[0] ?? null;

    if (user) {
      // The account exists (an earlier run): reuse its TOTP secret, refresh the session facts.
      const saved = note && note.userId === user.user_id ? note : null;
      await c.query(`UPDATE wa_sessions SET state = 'connected', engine = 'fake', privacy_done = true,
                       linked_at = now() - interval '30 days', last_inbound_at = now()
                     WHERE account_id = $1`, [user.account_id]);
      if (!saved) throw new Error('the demo user exists but its TOTP secret is not in meta.demo_session; delete it or use another email');
      return { ...saved, created: false };
    }

    await registerTsx();
    const { createAccountWithUser } = await import(toFileUrl(join(ROOT, 'apps', 'api', 'src', 'auth', 'service.ts')));
    // The master key that seals the TOTP secret (secrets.LOCAL_MASTER_KEY, the API's value this run).
    const master = Buffer.from(secrets.LOCAL_MASTER_KEY, 'hex');
    // createAccountWithUser runs as app_user (RLS) in production; this owner connection acts as that role.
    const asApp = {
      async connect() {
        await c.query('BEGIN');
        await c.query('SET LOCAL ROLE app_user');   // transaction-scoped: ended by withTenant's COMMIT/ROLLBACK
        return { query: (sql, params) => c.query(sql, params), release: () => undefined };
      },
    };
    const made = await createAccountWithUser(asApp, master, { accountName, email, name: 'Demo Agent' });
    await c.query(`INSERT INTO wa_sessions (account_id, phone, state, engine, privacy_done, linked_at, last_inbound_at)
                   VALUES ($1, NULL, 'connected', 'fake', true, now() - interval '30 days', now())`, [made.accountId]);
    const demo = {
      email, accountId: made.accountId, userId: made.userId, sessionId: null,
      totpSecret: made.totpSecret.toString('base64'),
    };
    demo.sessionId = (await c.query('SELECT id FROM wa_sessions WHERE account_id = $1 ORDER BY created_at LIMIT 1', [made.accountId])).rows[0].id;
    await c.query(`INSERT INTO meta (key, value) VALUES ('demo_session', $1)
                   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(demo)]);
    return { ...demo, created: true };
  } finally {
    await c.end();
  }
}

// ---------------------------------------------------------------- readiness

const HTTP = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(2500) });

async function apiReady() {
  try {
    const r = await HTTP('http://127.0.0.1:4000/v1/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: DEMO_EMAIL }),
    });
    return r.ok;
  } catch { return false; }
}

async function brainReady(env) {
  try {
    // Any answer other than "not listening" means the brain is up (401 for an unknown path without the token).
    await HTTP('http://127.0.0.1:4100/internal/drafts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    return true;
  } catch { return false; }
}

async function hostReady(env) {
  try {
    const r = await HTTP('http://127.0.0.1:4300/dev/sent', { headers: { authorization: `Bearer ${env.INTERNAL_TOKEN}` } });
    return r.ok;
  } catch { return false; }
}

/** The web app answers its root page once `next dev` has compiled. */
async function webReady() {
  try {
    const r = await HTTP('http://127.0.0.1:3000/');
    return r.status < 500;
  } catch { return false; }
}

/** The workers process prints this line once the consumers and the claim loop run. */
const WORKERS_READY = /consumers and claim loop started/;

function portFree(port) {
  return new Promise((done) => {
    const s = createServer();
    s.once('error', () => done(false));
    s.once('listening', () => s.close(() => done(true)));
    s.listen(port, '127.0.0.1');
  });
}

/** The doc-parser stub: Docling is not installed for dev, so parsing a document just echoes its text. */
async function startDocStub() {
  const { createServer: http } = await import('node:http');
  const server = http((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, text: '', pages: [], engine: 'stub' }));
  });
  await new Promise((done, fail) => { server.once('error', fail); server.listen(4599, '127.0.0.1', done); });
  return server;
}

/** A free control port for the session host (PORTS.sessionHostBase first). */
async function pickControlPort() {
  for (let p = 4300; p < 4310; p++) if (await portFree(p)) return p;
  throw new Error('no free control port between 4300 and 4309');
}

/**
 * Starts one child process with windowsHide: true and pipes its output to stderr (dev-all prints only its
 * own ready lines on stdout; nothing is written to a file). onLine sees every output line.
 */
function start(name, cmd, args, env, onLine = () => undefined, opts = {}) {
  const child = spawn(cmd, args, { cwd: opts.cwd ?? ROOT, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const tag = (text) => `[${name}] ${text}`;
  // One accumulated tail per stream: a ready line or a stack trace may arrive split across chunks.
  let seen = '';
  const feed = (buf) => {
    const text = buf.toString('utf8');
    seen = (seen + text).slice(-16_384);
    for (const line of text.split(/\r?\n/)) if (line.trim()) err(tag(line));
    onLine(seen);
  };
  child.stdout.on('data', feed);
  child.stderr.on('data', feed);
  return child;
}

/** Polls `ready` until it is true or the deadline passes. */
async function waitFor(ready, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await ready()) return true;
    await new Promise(r => setTimeout(r, 400));
  }
  return false;
}

/** Takes the port down before a restart, so the next child of an acceptance run can bind it again. */
async function freePort(port, label) {
  if (await portFree(port)) return;
  err(`dev-all: ${label} port ${port} is busy; stopping the process that holds it and its process tree`);
  const { execFileSync } = await import('node:child_process');
  const script = `$pids = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | ` +
    `Select-Object -ExpandProperty OwningProcess -Unique; foreach ($p in $pids) { taskkill /PID $p /T /F }`;
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'ignore', windowsHide: true, timeout: 20_000 });
  } catch {
    // Not the TCP listener case (or not Windows): nothing more this script can do; the probe reports it.
  }
  await waitFor(() => portFree(port), 10_000);
}

/** A child's output lines, printed to stderr as [name] line and fed to onLine (ready lines). */
// ---------------------------------------------------------------- main

/**
 * Starts everything and resolves with a stop() that terminates the children. Each service prints one
 * "ready" line (on stdout) as soon as it answers. A child that exits before stop() stops the rest.
 */
async function startStack({ demo } = {}) {
  const secrets = generatedSecrets();
  const base = baseEnv(secrets);
  const node = process.execPath;
  const hostPort = await pickControlPort();
  const hostEnv = { ...base, SESSION_ID: demo.sessionId, ACCOUNT_ID: demo.accountId, CONTROL_PORT: String(hostPort), WA_ENGINE: 'fake' };
  const children = [];
  const ready = new Map();
  let stopping = false;

  const stub = await startDocStub();
  out(`  ok  doc-parser stub on 127.0.0.1:4599 (DOC_PARSER_URL; Docling not started)`);

  // Ports once per run: a previous acceptance run's children may still hold them (they idle), so they are
  // freed first; otherwise the next dev-all (after a rebase, say) could not bind them and the checks would
  // test the OLD code.
  for (const [port, label] of [[4000, 'api'], [4100, 'brain'], [3000, 'web'], [hostPort, 'session-host']]) {
    await freePort(port, label);
  }

  const launch = (name, args, env, readyLine, opts = {}) => {
    ready.set(name, false);
    const startArgs = [process.execPath, ...args];
    const child = start(name, startArgs[0], startArgs.slice(1), env, (line) => {
      if (readyLine(line) && !ready.get(name)) { ready.set(name, true); out(`  ok  ${name} ready`); }
    }, opts);
    child.on('exit', (code) => {
      if (stopping) return;
      err(`[${name}] exited with code ${code}; stopping the stack`);
      void stop(1);
    });
    children.push(child);
    return child;
  };

  // READY lines: 'brain.ready' is the brain server's own log line, the workers print theirs once the
  // consumers and the claim loop run; the API, session host and web answer an HTTP probe below.
  launch('api', tsxArgs('apps/api/src/main.ts'), base, () => false);
  launch('workers', tsxArgs('apps/workers/src/main.ts'), base, l => WORKERS_READY.test(l));
  launch('brain', tsxArgs('apps/brain/src/main.ts'), { ...base, BRAIN_FAKE: '1' }, l => l.includes('brain.ready'));
  launch('session-host', tsxArgs('apps/wa-session-host/src/main.ts'), hostEnv, () => false);

  // The web app runs from apps/web (its own next binary), so it reads that package's config;
  // PORTS.web = 3000 and NEXT_PUBLIC_API_URL = the API from baseEnv.
  need('apps/web/node_modules/next/dist/bin/next');
  launch('web', [join(ROOT, 'apps', 'web', 'node_modules', 'next', 'dist', 'bin', 'next'), 'dev', '-p', '3000'], { ...base, NEXT_PUBLIC_API_URL: 'http://localhost:4000' }, l => /Ready in|started server/i.test(l), {
    cwd: join(ROOT, 'apps', 'web'),
  });

  // One line per service once it answers on its port.
  const probes = [
    ['api :4000', apiReady],
    ['brain :4100', () => brainReady(base)],
    [`session-host :${hostEnv.CONTROL_PORT}`, () => hostReady(hostEnv)],
    ['web :3000', webReady],
  ];
  for (const [label, probe] of probes) {
    if (await waitFor(probe, 120_000)) out(`  ok  ${label}`);
    else err(`dev-all: ${label} did not become ready in 120 s (see its output above)`);
  }
  if (!ready.get('workers')) err('dev-all: workers did not print its ready line (see the [workers] output)');

  async function stop(code = 0) {
    if (stopping) return;
    stopping = true;
    const live = children.filter(c => c.exitCode === null && c.signalCode === null);
    for (const child of live) child.kill('SIGTERM');
    // Windows does not deliver SIGTERM to every child (tsx runs node in-process, so it usually does);
    // after the grace period anything still alive is killed outright.
    await new Promise(r => setTimeout(r, 1500));
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    stub.close();
    process.exitCode = code;
  }
  return { stop, secrets, base, hostEnv };
}

/** The ready lines and the demo ids, for the smoke test's --with-stack mode. */
export const DEMO_EMAIL_EXPORT = DEMO_EMAIL;

async function main() {
  const { demo, created } = await demoAccount();
  out(`  ok  demo account ${demo.email} (${created ? 'created' : 'existing'}), session ${demo.sessionId} connected, privacy done, linked 30 days ago`);
  const stack = await startStack({ demo });
  out('');
  out(`dev-all: api http://localhost:${4000} ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¾ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· web http://localhost:${3000} ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¾ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· brain ${4100} ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¾ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· session host ${stack.hostEnv.CONTROL_PORT}`);
  out('dev-all: press Ctrl+C to stop every service');
  process.once('SIGINT', () => void stack.stop(0));
  process.once('SIGTERM', () => void stack.stop(0));
  await new Promise(() => undefined);   // runs until a signal or a child exit
}

/** Checks, migrations and the demo data; shared by main() and scripts/smoke.mjs --with-stack. */
export async function demoAccount() {
  const env = readEnvExample();
  const secrets = generatedSecrets();
  await checkServices(env);
  out('  ok  services: postgres (pgvector), redis, s3');
  const applied = await runMigrations(env);
  out(`  ok  migrations: ${applied.length === 0 ? 'up to date' : applied.length + ' applied'}`);
  return { demo: await ensureDemo(env, secrets) };
}

const isEntry = process.argv[1] !== undefined
  && fileURLToPath(new URL(import.meta.url)) === resolve(process.argv[1]);
if (isEntry) {
  main().catch((e) => {
    err(`dev-all: ${e.message}`);
    process.exitCode = 1;
  });
}
