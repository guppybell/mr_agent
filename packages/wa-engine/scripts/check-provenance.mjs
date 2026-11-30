// Provenance check for the Baileys dependency — BUILD-PLAN.md 4.3, "Version pinning and a
// trusted source": we pin Baileys to an exact version, the lockfile integrity hashes are
// enforced, and the rc14 provenance record must point at the WhiskeySockets/Baileys
// repository (VERIFIED, review F7; docs/research/verify/v1-baileys-source.md).
//
// Exports three pure functions (packages/wa-engine/test/provenance.test.ts is the contract):
//   checkPins(packageJsonTexts)  every package.json depending on baileys pins exactly 7.0.0-rc14
//   checkLock(lockText)          pnpm-lock.yaml resolves baileys@7.0.0-rc14 with a sha512
//                                integrity hash, no other baileys version, no look-alike name
//   checkAttestation(json)       the provenance names the source repository
//                                github.com/WhiskeySockets/Baileys
// Every function returns { ok, problems } — problems carry ids and paths only, never secrets.
//
// IMPORTANT: this checks the CLAIMED source only. It does not verify signatures.
// To verify signatures as well, run: npm audit signatures
//
// Run directly, offline, checking this repo:  node packages/wa-engine/scripts/check-provenance.mjs
// Also fetch the npm attestations (network):  add --online (never in tests; fixtures only).

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PIN = '7.0.0-rc14';
const REPO = 'github.com/whiskeysockets/baileys';   // compared case-insensitively

const ok = () => ({ ok: true, problems: [] });
const fail = (problems) => ({ ok: false, problems });

// ---- checkPins -------------------------------------------------------------
// texts: { [path]: package.json text }. Any baileys entry (dependencies, devDependencies,
// optionalDependencies, peerDependencies) must be the exact pin — no range, no other version.
const DEP_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

export function checkPins(texts) {
  const problems = [];
  for (const [file, text] of Object.entries(texts ?? {})) {
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      problems.push(`${file}: not valid JSON`);
      continue;
    }
    for (const section of DEP_SECTIONS) {
      const spec = json?.[section]?.baileys;
      if (spec === undefined) continue;
      if (spec !== PIN) problems.push(`${file}: ${section}.baileys is "${spec}", expected exact "${PIN}"`);
    }
  }
  return problems.length ? fail(problems) : ok();
}

// ---- checkLock -------------------------------------------------------------
// pnpm-lock.yaml: package keys are lines like `  baileys@7.0.0-rc14:` (quoted when scoped,
// with a (...) peer suffix in the snapshots section). A line scan is enough — we only need
// baileys-shaped names, so no yaml parser and no dependencies.
const KEY_LINE = /^\s*'?(.+?)'?\s*:\s*$/;

function nameAndVersion(key) {
  const at = key.indexOf('@', key.startsWith('@') ? 1 : 0);   // scoped names start with @
  return at === -1 ? [key, null] : [key.slice(0, at), key.slice(at + 1)];
}

export function checkLock(lockText) {
  const text = String(lockText ?? '');
  const problems = [];
  const versions = new Set();
  for (const line of text.split(/\r?\n/)) {
    const m = KEY_LINE.exec(line);
    if (!m) continue;
    const key = m[1].replace(/\(.*\)$/, '');   // drop the peer suffix: (sharp@0.35.5)
    if (!/baileys/i.test(key)) continue;
    const [name, version] = nameAndVersion(key);
    if (name.toLowerCase() !== 'baileys') {
      problems.push(`lockfile: look-alike package "${name}" — only the exact name "baileys" is allowed`);
      continue;
    }
    if (version) versions.add(version);
  }
  if (!versions.has(PIN)) problems.push(`lockfile: baileys@${PIN} is not resolved in the lockfile`);
  for (const version of versions) {
    if (version !== PIN) problems.push(`lockfile: baileys@${version} is not the pinned ${PIN}`);
  }
  // The tarball integrity hash of the pinned package must be sha512 (pnpm enforces it).
  const lines = text.split(/\r?\n/);
  const at = lines.indexOf(`  baileys@${PIN}:`);
  let hash = null;
  let weak = null;
  if (at !== -1) {
    for (let i = at + 1; i < lines.length && (lines[i].trim() === '' || lines[i].startsWith('   ')); i++) {
      const im = /\bintegrity:\s*([^\s}]+)/.exec(lines[i]);
      if (im) {
        if (im[1].startsWith('sha512-')) hash = im[1];
        else weak = im[1];
      }
    }
  }
  if (hash === null) {
    problems.push(weak
      ? `lockfile: baileys@${PIN} integrity is ${weak}, expected a sha512 hash`
      : `lockfile: baileys@${PIN} has no sha512 integrity hash`);
  }
  return problems.length ? fail(problems) : ok();
}

// ---- checkAttestation ------------------------------------------------------
// npm provenance (the registry attestations endpoint / npm audit signatures) is an in-toto
// statement whose predicate names the source repository. We look only at repository-shaped
// fields, so builder ids like https://github.com/actions/runner are not repository claims.
const REPO_KEYS = /^(repository|repo|source|uri|url)$/i;
const GH = /github\.com\/([\w.-]+)\/([\w.-]+)/gi;

function repoClaims(node, out) {
  if (Array.isArray(node)) {
    for (const v of node) repoClaims(v, out);
  } else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (typeof v === 'string' && REPO_KEYS.test(k)) {
        for (const m of v.matchAll(GH)) out.add(`github.com/${m[1]}/${m[2]}`.toLowerCase());
      } else if (v && typeof v === 'object') {
        repoClaims(v, out);
      }
    }
  }
  return out;
}

export function checkAttestation(json) {
  let att = json;
  if (typeof att === 'string') {
    try {
      att = JSON.parse(att);
    } catch {
      return fail(['attestation: payload is not valid JSON']);
    }
  }
  const repos = repoClaims(att, new Set());
  const wrong = [...repos].filter((r) => r !== REPO);
  if (repos.size === 0) return fail([`attestation: no provenance claim for ${REPO}`]);
  if (wrong.length) return fail(wrong.map((r) => `attestation: provenance names repository ${r}, expected ${REPO}`));
  return ok();
}

// ---- the direct run --------------------------------------------------------
// Checks every package.json in this repo plus pnpm-lock.yaml (offline). With --online it also
// fetches the npm attestations for the pinned version; tests never take that path.

function packageJsonFiles(root, out = []) {
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = join(root, e.name);
    if (e.isDirectory()) packageJsonFiles(p, out);
    else if (e.name === 'package.json') out.push(p);
  }
  return out;
}

export async function main(argv = process.argv.slice(2), log = console.log) {
  const online = argv.includes('--online');
  const root = fileURLToPath(new URL('../../..', import.meta.url));
  log(`baileys provenance check: pin ${PIN}, claimed source https://${REPO}`);
  log('This checks the claimed source only; it does not verify signatures. Run `npm audit signatures` for that.');
  const problems = [];
  const pins = {};
  for (const p of packageJsonFiles(root)) {
    const rel = p.slice(root.length + 1).replaceAll('\\', '/');
    pins[rel] = readFileSync(p, 'utf8');
  }
  problems.push(...checkPins(pins).problems);
  log(`pins: ${Object.keys(pins).length} package.json files checked`);
  const lockPath = join(root, 'pnpm-lock.yaml');
  problems.push(...checkLock(existsSync(lockPath) ? readFileSync(lockPath, 'utf8') : '').problems);
  log('lock: pnpm-lock.yaml checked for the pinned baileys resolution and sha512 integrity');
  if (online) {
    const url = `https://registry.npmjs.org/-/npm/v1/attestations/${encodeURIComponent(`baileys@${PIN}`)}`;
    try {
      const res = await fetch(url, { headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(`registry answered ${res.status}`);
      const body = await res.json();
      const payloads = (body?.attestations ?? []).map((a) => Buffer.from(String(a.payload), 'base64').toString('utf8'));
      log(`attestation: fetched ${payloads.length} npm attestation(s) for baileys@${PIN}`);
      for (const payload of payloads) problems.push(...checkAttestation(payload).problems);
    } catch (err) {
      problems.push(`attestation: fetch from the npm registry failed (${err?.message ?? err})`);
    }
  } else {
    log('attestation: skipped (run with --online to fetch npm attestations; tests use fixtures only)');
  }
  if (problems.length) for (const p of problems) log(`FAIL ${p}`);
  log(problems.length ? `provenance check failed with ${problems.length} problem(s)` : 'provenance check passed');
  return problems.length ? 1 : 0;
}

const here = process.argv[1] ? resolve(process.argv[1]).toLowerCase() : '';
if (here === fileURLToPath(import.meta.url).toLowerCase()) {
  process.exitCode = await main();
}