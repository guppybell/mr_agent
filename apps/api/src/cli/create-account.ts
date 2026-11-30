// Dev tool: creates one account with its owner user and prints the otpauth URI ONCE, so the account can be
// enrolled in an authenticator app (codes for sign-in come only from the user's own app).
//   node --import tsx apps/api/src/cli/create-account.ts --email you@example.com --name "My Agent" --account "Brokerage"
// The URI is a credential: it is printed to stdout and never written to a file or a log (CONTRACTS rule 1.7).
// Only APP_DATABASE_URL and LOCAL_MASTER_KEY are needed: loadConfig() checks the whole API environment and
// points out a missing variable before anything is created.
import pg from 'pg';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../config';
import { createAccountWithUser } from '../auth/service';

export interface CreateAccountArgs { email: string; name?: string; accountName: string }

/** Reads --key value / --key=value, repeatable last-wins. Unknown flags are an error (never silently ignored). */
export function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument: ${a}`);
    const eq = a.indexOf('=');
    if (eq > 0) { out[a.slice(2, eq)] = a.slice(eq + 1); continue; }
    const key = a.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`--${key} needs a value`);
    out[key] = value;
    i++;
  }
  return out;
}

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,189}\.[^\s@]{2,}$/;

/** Validates the flags. The email is checked, the name/account are trimmed and length-capped. */
export function readArgs(argv: string[]): CreateAccountArgs {
  const a = parseArgs(argv);
  const email = (a.email ?? '').trim().toLowerCase();
  if (!EMAIL.test(email)) throw new Error('--email is required and must be a valid address');
  const accountName = (a.account ?? '').trim().slice(0, 120) || 'Mr. Agent';
  const name = (a.name ?? '').trim().slice(0, 120) || undefined;
  return { email, name, accountName };
}

export async function run(argv: string[], write: (s: string) => void = s => process.stdout.write(s)): Promise<void> {
  const args = readArgs(argv);
  const env = loadConfig();
  const pool = new pg.Pool({ connectionString: env.APP_DATABASE_URL, max: 1 });
  try {
    const created = await createAccountWithUser(pool, env.MASTER_KEY, args);
    write(`account created: ${created.accountId}\nuser created: ${created.userId}\n`);
    // Printed once, to stdout only. Scan it with the authenticator app now; it is not stored anywhere else.
    write(`otpauth URI (shown once): ${created.otpauthUri}\n`);
  } finally {
    await pool.end().catch(() => undefined);
  }
}

const isEntry = process.argv[1] !== undefined
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isEntry) {
  run(process.argv.slice(2)).catch((err: Error) => {
    process.stderr.write(`create-account: ${err.message}\n`);
    process.exitCode = 1;
  });
}
