// Startup configuration (plan 8.4, docs/sessions/S2-pipeline-api.md). loadConfig(env) reads every variable
// the API process needs, once, and refuses to start on anything wrong.
// Rules:
//  - one error lists every bad variable BY NAME; a value is never echoed (CONTRACTS rule 1.7);
//  - JWT_SECRET at least 32 bytes, INTERNAL_TOKEN at least 16 characters, LOCAL_MASTER_KEY via parseMasterKey;
//  - KMS_MODE is 'local' today; any other mode is refused with a clear message instead of starting with a
//    half-configured key chain (the 'aws' path lands with S1's envelope code);
//  - API_PORT defaults to PORTS.api (shared/config.ts).
import { PORTS } from '@mr-agent/shared';
import { parseMasterKey } from './auth/crypto';

export interface ApiEnv {
  APP_DATABASE_URL: string;
  DIRECT_DATABASE_URL: string;
  REDIS_URL: string;
  S3_ENDPOINT: string;
  S3_ACCESS_KEY: string;
  S3_SECRET_KEY: string;
  S3_REGION: string;
  KMS_MODE: 'local';
  LOCAL_MASTER_KEY: string;
  MASTER_KEY: Buffer;        // parsed LOCAL_MASTER_KEY (32 bytes); never logged
  JWT_SECRET: string;
  INTERNAL_TOKEN: string;
  SESSION_HOST_URL: string;
  SUPERVISOR_URL: string;
  WEB_ORIGINS: string[];
  WEBAUTHN_RP_ID: string;
  WEBAUTHN_RP_NAME: string;
  API_PORT: number;
}

type Env = Record<string, string | undefined>;

/** Variables that must be present and non-empty, in the order they are reported. */
const REQUIRED = [
  'APP_DATABASE_URL', 'DIRECT_DATABASE_URL', 'REDIS_URL',
  'S3_ENDPOINT', 'S3_ACCESS_KEY', 'S3_SECRET_KEY',
  'LOCAL_MASTER_KEY', 'JWT_SECRET', 'INTERNAL_TOKEN', 'SESSION_HOST_URL', 'SUPERVISOR_URL',
] as const;

/** Trimmed value or ''. */
const val = (env: Env, name: string): string => (typeof env[name] === 'string' ? env[name]!.trim() : '');

function urlProblem(name: string, v: string, protocols: readonly string[]): string | null {
  let u: URL;
  try { u = new URL(v); } catch { return `${name} is not a valid URL`; }
  if (!protocols.includes(u.protocol)) return `${name} must use ${protocols.join(' or ')}`;
  return null;
}

/** Reads and validates the environment. Throws one Error naming every bad variable (never its value). */
export function loadConfig(env: Env = process.env): ApiEnv {
  const errors: string[] = [];

  for (const name of REQUIRED) if (!val(env, name)) errors.push(`${name} is required`);

  // KMS_MODE: only 'local' is implemented; refuse anything else clearly (the default is local).
  const kmsMode = val(env, 'KMS_MODE') || 'local';
  if (kmsMode !== 'local') errors.push(`KMS_MODE '${kmsMode.replace(/[^\w.-]/g, '').slice(0, 20)}' is not supported by this version; use KMS_MODE=local`);

  const dbUrl = val(env, 'APP_DATABASE_URL');
  const dbProblem = dbUrl ? urlProblem('APP_DATABASE_URL', dbUrl, ['postgres:', 'postgresql:']) : null;
  if (dbProblem) errors.push(dbProblem);

  const directUrl = val(env, 'DIRECT_DATABASE_URL');
  const directProblem = directUrl ? urlProblem('DIRECT_DATABASE_URL', directUrl, ['postgres:', 'postgresql:']) : null;
  if (directProblem) errors.push(directProblem);

  const redisUrl = val(env, 'REDIS_URL');
  const redisProblem = redisUrl ? urlProblem('REDIS_URL', redisUrl, ['redis:', 'rediss:']) : null;
  if (redisProblem) errors.push(redisProblem);

  for (const name of ['S3_ENDPOINT', 'SESSION_HOST_URL', 'SUPERVISOR_URL'] as const) {
    const v = val(env, name);
    const p = v ? urlProblem(name, v, ['http:', 'https:']) : null;
    if (p) errors.push(p);
  }

  // Lengths count bytes: a multi-byte character must never make a key look longer than it is.
  const jwt = val(env, 'JWT_SECRET');
  if (jwt && Buffer.byteLength(jwt, 'utf8') < 32) errors.push('JWT_SECRET must be at least 32 bytes');

  const internal = val(env, 'INTERNAL_TOKEN');
  if (internal && internal.length < 16) errors.push('INTERNAL_TOKEN must be at least 16 characters');

  // parseMasterKey throws without the value in its message; it only states the rule.
  let masterKey: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  const keyHex = val(env, 'LOCAL_MASTER_KEY');
  if (keyHex) {
    try { masterKey = parseMasterKey(keyHex); } catch (err) { errors.push((err as Error).message); }
  }

  let port: number = PORTS.api;
  const rawPort = val(env, 'API_PORT');
  if (rawPort) {
    const n = Number(rawPort);
    if (!Number.isInteger(n) || n < 1 || n > 65535) errors.push('API_PORT must be an integer between 1 and 65535');
    else port = n;
  }

  const origins = (val(env, 'WEB_ORIGINS') || 'http://localhost:3000')
    .split(',').map(o => o.trim()).filter(Boolean);
  for (const o of origins) {
    const p = urlProblem('WEB_ORIGINS', o, ['http:', 'https:']);
    if (p) { errors.push(p); break; }
  }

  if (errors.length) throw new Error(`invalid configuration: ${errors.join('; ')}`);

  return {
    APP_DATABASE_URL: dbUrl,
    DIRECT_DATABASE_URL: directUrl,
    REDIS_URL: redisUrl,
    S3_ENDPOINT: val(env, 'S3_ENDPOINT'),
    S3_ACCESS_KEY: val(env, 'S3_ACCESS_KEY'),
    S3_SECRET_KEY: val(env, 'S3_SECRET_KEY'),
    S3_REGION: val(env, 'S3_REGION') || 'auto',
    KMS_MODE: 'local',
    LOCAL_MASTER_KEY: keyHex,
    MASTER_KEY: masterKey,
    JWT_SECRET: jwt,
    INTERNAL_TOKEN: internal,
    SESSION_HOST_URL: val(env, 'SESSION_HOST_URL').replace(/\/+$/, ''),
    SUPERVISOR_URL: val(env, 'SUPERVISOR_URL').replace(/\/+$/, ''),
    WEB_ORIGINS: origins,
    WEBAUTHN_RP_ID: val(env, 'WEBAUTHN_RP_ID') || 'localhost',
    WEBAUTHN_RP_NAME: val(env, 'WEBAUTHN_RP_NAME') || 'Mr. Agent',
    API_PORT: port,
  };
}
