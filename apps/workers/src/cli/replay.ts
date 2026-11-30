// Dead-letter replay command (plan 8.2 step 8; S2 notes "dead-letter replay CLI").
// Usage: tsx src/cli/replay.ts --account <uuid> [--message <uuid>] [--list]
// Without --list every dead letter of the account (or the one message) goes back in the queue.
// Prints ids and attempt-only counts; never message text, phones or endpoints.
import pg from 'pg';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { listDeadLetters, replayAll } from '../replay';
import { isUuid } from '../queues';

export interface ReplayArgs {
  account: string;
  message?: string;
  list: boolean;
}

/** Parses and validates the command line; throws a plain message for usage errors. */
export function parseReplayArgs(argv: string[]): ReplayArgs {
  const { values } = parseArgs({
    args: argv,
    options: {
      account: { type: 'string' },
      message: { type: 'string' },
      list: { type: 'boolean', default: false },
    },
    strict: true,
  });
  if (!isUuid(values.account)) throw new Error('usage: replay --account <uuid> [--message <uuid>] [--list]');
  if (values.message !== undefined && !isUuid(values.message)) throw new Error('--message must be a uuid');
  return { account: values.account, list: values.list === true, ...(values.message ? { message: values.message } : {}) };
}

export async function runReplay(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const args = parseReplayArgs(argv);
  const url = env.APP_DATABASE_URL;
  if (!url) throw new Error('APP_DATABASE_URL is not set');
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  try {
    if (args.list) {
      const rows = await listDeadLetters(pool, args.account);
      if (rows.length === 0) return 'no dead letters';
      return rows.map(r => `${r.messageId} chat=${r.chatId} attempts=${r.attempts} deadAt=${r.deadAt}`).join('\n')
        + `\n${rows.length} dead letter(s)`;
    }
    const summary = await replayAll(pool, args.account, args.message);
    return `replayed ${summary.replayed.length} of ${summary.listed}`
      + (summary.skipped.length ? ` (skipped ${summary.skipped.length})` : '');
  } finally {
    await pool.end();
  }
}

// Entry point when run as a script (tsx src/cli/replay.ts ...).
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runReplay(process.argv.slice(2))
    .then(out => { process.stdout.write(out + '\n'); })
    .catch((err: Error) => {
      process.stderr.write(`${err.message}\n`);
      process.exitCode = 1;
    });
}
