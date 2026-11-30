// Contract for scripts/check-provenance.mjs (BUILD-PLAN.md 4.3, "Version pinning and a trusted
// source"). Pure functions, offline, fixtures only:
//   checkPins(packageJsonTexts) — every package.json depending on baileys pins exactly 7.0.0-rc14
//   checkLock(lockText)         — pnpm-lock.yaml resolves baileys@7.0.0-rc14 with a sha512
//                                 integrity hash, no other baileys version, no look-alike name
//   checkAttestation(json)      — the provenance names github.com/WhiskeySockets/Baileys
// Each returns { ok: boolean; problems: string[] } (ids and paths only, never secrets).
// The npm attestation is fetched only by the script's --online run, never in tests.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkAttestation, checkLock, checkPins } from '../scripts/check-provenance.mjs';

interface CheckResult { ok: boolean; problems: string[] }
const mod = {
  checkPins: checkPins as (texts: Record<string, string>) => CheckResult,
  checkLock: checkLock as (lockText: string) => CheckResult,
  checkAttestation: checkAttestation as (json: unknown) => CheckResult,
};

const pkg = (baileys?: string) =>
  JSON.stringify({ name: 'pkg', dependencies: baileys === undefined ? {} : { baileys } });

const GOOD_LOCK = [
  'lockfileVersion: 9.0', '',
  'importers:', '  packages/wa-engine:', '    dependencies:',
  '      baileys:', '        specifier: 7.0.0-rc14', '        version: 7.0.0-rc14(sharp@0.35.5)', '',
  'packages:', '', '  baileys@7.0.0-rc14:',
  '    resolution: {integrity: sha512-AAAAFAKEHASHAAAA==}', '    engines: {node: \'>=20.0.0\'}', '',
  '  bowser@2.15.1:', '    resolution: {integrity: sha512-BBBBB==}', '',
  'snapshots:', '', '  baileys@7.0.0-rc14(sharp@0.35.5):', '    dependencies:', '      pino: 9.14.0',
].join('\n');

const attestation = (repository: string | null) => ({
  payloadType: 'application/vnd.in-toto+json',
  statement: {
    _type: 'https://in-toto.io/Statement/v1',
    subject: [{ name: 'baileys', digest: { sha512: 'f'.repeat(128) } }],
    predicateType: 'https://slsa.dev/provenance/v1',
    predicate: {
      buildDefinition: { externalParameters: { workflow: { ref: 'refs/tags/v7.0.0-rc14', repository: repository ?? undefined } } },
    },
  },
});

describe('checkPins', () => {
  it('accepts exact pins and files that do not depend on baileys', () => {
    const r = mod.checkPins({ 'packages/wa-engine/package.json': pkg('7.0.0-rc14'), 'apps/api/package.json': pkg() });
    expect(r).toEqual({ ok: true, problems: [] });
  });

  it('rejects ranges, other versions and broken JSON', () => {
    for (const bad of ['^7.0.0-rc14', '~7.0.0-rc14', '>=7.0.0-rc14', '7.0.0-rc13', 'latest']) {
      const r = mod.checkPins({ 'packages/wa-engine/package.json': pkg(bad) });
      expect(r.ok, bad).toBe(false);
      expect(r.problems.join(' ')).toContain(bad);
    }
    expect(mod.checkPins({ 'x/package.json': '{oops' }).ok).toBe(false);
  });
});

describe('checkLock', () => {
  it('accepts the pinned resolution with a sha512 integrity hash', () => {
    expect(mod.checkLock(GOOD_LOCK)).toEqual({ ok: true, problems: [] });
  });

  it('rejects a weak or missing integrity hash, or an empty lockfile', () => {
    expect(mod.checkLock(GOOD_LOCK.replace('sha512-AAAAFAKEHASHAAAA==', 'sha1-AAAA==')).ok).toBe(false);
    expect(mod.checkLock(GOOD_LOCK.replace('    resolution: {integrity: sha512-AAAAFAKEHASHAAAA==}\n', '')).ok).toBe(false);
    expect(mod.checkLock('').ok).toBe(false);
  });

  it('rejects other baileys versions and look-alike package names', () => {
    expect(mod.checkLock(GOOD_LOCK.replace('baileys@7.0.0-rc14:', 'baileys@7.0.0-rc13:')).ok).toBe(false);
    expect(mod.checkLock(`${GOOD_LOCK}\n  baileys-pro@1.0.0:\n    resolution: {integrity: sha512-C==}\n`).ok).toBe(false);
    expect(mod.checkLock(`${GOOD_LOCK}\n  '@baileys/evil@1.0.0':\n    resolution: {integrity: sha512-D==}\n`).ok).toBe(false);
  });
});

describe('checkAttestation', () => {
  it('accepts provenance that names github.com/WhiskeySockets/Baileys', () => {
    const att = attestation('https://github.com/WhiskeySockets/Baileys');
    expect(mod.checkAttestation(att)).toEqual({ ok: true, problems: [] });
    expect(mod.checkAttestation(JSON.stringify(att))).toEqual({ ok: true, problems: [] });
  });

  it('rejects a different repository, or none at all', () => {
    const evil = mod.checkAttestation(attestation('git+https://github.com/Evil/Fake-Baileys@v7'));
    expect(evil.ok).toBe(false);
    expect(evil.problems.join(' ')).toContain('github.com/evil/fake-baileys');
    expect(mod.checkAttestation(attestation(null)).ok).toBe(false);
  });
});

describe('this repo, offline', () => {
  it('the real package.json pins and pnpm-lock.yaml pass the same checks', () => {
    const pins: Record<string, string> = {};
    for (const f of ['packages/wa-engine/package.json', 'apps/wa-connector/package.json']) {
      pins[f] = readFileSync(new URL(`../../../${f}`, import.meta.url), 'utf8');
    }
    expect(mod.checkPins(pins)).toEqual({ ok: true, problems: [] });
    const lock = readFileSync(new URL('../../../pnpm-lock.yaml', import.meta.url), 'utf8');
    expect(mod.checkLock(lock)).toEqual({ ok: true, problems: [] });
  });
});