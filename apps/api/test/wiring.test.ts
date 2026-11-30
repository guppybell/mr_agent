// Wiring tests for apps/api (job: api real wiring). Offline: no Redis, no S3, no WhatsApp, no network.
//   - loadConfig: every rule, errors name variables and never echo a secret;
//   - HttpInternal against a local fake HTTP server: header, paths, bodies, non-2xx, timeout;
//   - S3Blobs and BullQueue with injected fakes;
//   - the package surface from index.ts.
// CONTRACTS rule 1.7: nothing here prints message text, phone numbers or tokens.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { JOB_DEFAULTS } from '@mr-agent/shared';
import { loadConfig } from '../src/config';
import { BullQueue, HttpInternal, normalizePhone, S3Blobs, INTERNAL_TIMEOUT_MS } from '../src/adapters';
import type { S3Like } from '../src/adapters';

const SESSION_ID = '11111111-2222-4333-8444-555555555555';

/** A complete, valid environment; each test breaks exactly one thing. */
function validEnv(): Record<string, string> {
  return {
    APP_DATABASE_URL: 'postgres://app_user:pw@localhost:55432/mr_agent',
    DIRECT_DATABASE_URL: 'postgres://app_user:pw@localhost:55432/mr_agent',
    REDIS_URL: 'redis://localhost:6379',
    S3_ENDPOINT: 'http://localhost:9000',
    S3_ACCESS_KEY: 'access-key-value',
    S3_SECRET_KEY: 'secret-key-value',
    LOCAL_MASTER_KEY: randomBytes(32).toString('hex'),
    JWT_SECRET: 'jwt-secret-that-is-at-least-32-bytes-long!!',
    INTERNAL_TOKEN: 'internal-token-16+',
    SESSION_HOST_URL: 'http://127.0.0.1:4301',
    SUPERVISOR_URL: 'http://127.0.0.1:4200',
  };
}

describe('loadConfig', () => {
  it('accepts a complete environment and applies the defaults', () => {
    const cfg = loadConfig(validEnv());
    expect(cfg.API_PORT).toBe(4000);                      // PORTS.api
    expect(cfg.KMS_MODE).toBe('local');
    expect(cfg.MASTER_KEY.length).toBe(32);               // parsed from LOCAL_MASTER_KEY
    expect(cfg.WEB_ORIGINS).toEqual(['http://localhost:3000']);
    expect(cfg.WEBAUTHN_RP_ID).toBe('localhost');
    expect(cfg.S3_REGION).toBe('auto');
    expect(cfg.SUPERVISOR_URL).toBe('http://127.0.0.1:4200');
  });

  it('reads the optional variables when given', () => {
    const cfg = loadConfig({ ...validEnv(), API_PORT: '4100', WEB_ORIGINS: 'https://a.example, https://b.example ', WEBAUTHN_RP_ID: 'app.example' });
    expect(cfg.API_PORT).toBe(4100);
    expect(cfg.WEB_ORIGINS).toEqual(['https://a.example', 'https://b.example']);
    expect(cfg.WEBAUTHN_RP_ID).toBe('app.example');
  });

  it('names every missing required variable in one error', () => {
    const env = validEnv();
    delete env.REDIS_URL;
    delete env.INTERNAL_TOKEN;
    delete env.SUPERVISOR_URL;
    const err = (() => { try { loadConfig(env); } catch (e) { return e as Error; } return null; })();
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain('REDIS_URL');
    expect(err!.message).toContain('INTERNAL_TOKEN');
    expect(err!.message).toContain('SUPERVISOR_URL');
    expect(err!.message).not.toContain(env.S3_SECRET_KEY);
  });

  it('treats empty strings as missing', () => {
    expect(() => loadConfig({ ...validEnv(), JWT_SECRET: '   ' })).toThrow(/JWT_SECRET/);
  });

  it('requires JWT_SECRET of at least 32 bytes', () => {
    expect(() => loadConfig({ ...validEnv(), JWT_SECRET: 'short-secret' })).toThrow(/JWT_SECRET must be at least 32 bytes/);
    // 31 ASCII characters, and 8 emoji: 32 UTF-16 code units but exactly 32 UTF-8 bytes (the weak edge case).
    expect(() => loadConfig({ ...validEnv(), JWT_SECRET: 'x'.repeat(31) })).toThrow(/JWT_SECRET/);
    expect(() => loadConfig({ ...validEnv(), JWT_SECRET: '😀'.repeat(7) })).toThrow(/JWT_SECRET/);   // 28 bytes
    expect(loadConfig({ ...validEnv(), JWT_SECRET: '😀'.repeat(8) }).JWT_SECRET).toBe('😀'.repeat(8));
    expect(loadConfig({ ...validEnv(), JWT_SECRET: 'y'.repeat(32) }).JWT_SECRET).toBe('y'.repeat(32));
  });

  it('requires INTERNAL_TOKEN of at least 16 characters', () => {
    expect(() => loadConfig({ ...validEnv(), INTERNAL_TOKEN: 'fifteen-chars!!' })).toThrow(/INTERNAL_TOKEN must be at least 16 characters/);
    expect(loadConfig({ ...validEnv(), INTERNAL_TOKEN: '1234567890abcdef' }).INTERNAL_TOKEN).toBe('1234567890abcdef');
  });

  it('validates LOCAL_MASTER_KEY with parseMasterKey', () => {
    expect(() => loadConfig({ ...validEnv(), LOCAL_MASTER_KEY: 'abcd' })).toThrow(/LOCAL_MASTER_KEY/);
    expect(() => loadConfig({ ...validEnv(), LOCAL_MASTER_KEY: 'zz'.repeat(32) })).toThrow(/LOCAL_MASTER_KEY/);
  });

  it('refuses a KMS_MODE other than local, clearly', () => {
    const err = (() => { try { loadConfig({ ...validEnv(), KMS_MODE: 'aws' }); } catch (e) { return e as Error; } return null; })();
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toMatch(/KMS_MODE/);
    expect(err!.message).toMatch(/KMS_MODE=local/);
    expect(loadConfig({ ...validEnv(), KMS_MODE: 'local' }).KMS_MODE).toBe('local');
  });

  it('validates URLs without echoing them', () => {
    const bad = 'not-a-url-with-a-secret-pw';
    const err = (() => { try { loadConfig({ ...validEnv(), APP_DATABASE_URL: bad }); } catch (e) { return e as Error; } return null; })();
    expect(err!.message).toContain('APP_DATABASE_URL');
    expect(err!.message).not.toContain(bad);

    expect(() => loadConfig({ ...validEnv(), REDIS_URL: 'http://localhost:6379' })).toThrow(/REDIS_URL must use/);
    expect(() => loadConfig({ ...validEnv(), DIRECT_DATABASE_URL: 'redis://x' })).toThrow(/DIRECT_DATABASE_URL/);
    expect(() => loadConfig({ ...validEnv(), S3_ENDPOINT: 'ftp://minio' })).toThrow(/S3_ENDPOINT/);
    expect(loadConfig({ ...validEnv(), REDIS_URL: 'rediss://cache.example:6379' }).REDIS_URL).toBe('rediss://cache.example:6379');
  });

  it('validates API_PORT and WEB_ORIGINS', () => {
    expect(() => loadConfig({ ...validEnv(), API_PORT: '0' })).toThrow(/API_PORT/);
    expect(() => loadConfig({ ...validEnv(), API_PORT: 'http' })).toThrow(/API_PORT/);
    expect(() => loadConfig({ ...validEnv(), WEB_ORIGINS: 'http://a.example,nonsense' })).toThrow(/WEB_ORIGINS/);
  });

  it('never includes a secret value in an error', () => {
    const env = validEnv();
    env.JWT_SECRET = 'too-short-secret-value';
    env.INTERNAL_TOKEN = 'tiny-token';
    env.LOCAL_MASTER_KEY = 'not-hex-at-all';
    env.KMS_MODE = 'aws';
    const err = (() => { try { loadConfig(env); } catch (e) { return e as Error; } return null; })();
    expect(err).toBeInstanceOf(Error);
    for (const secret of [env.JWT_SECRET, env.INTERNAL_TOKEN, env.LOCAL_MASTER_KEY, env.S3_SECRET_KEY, env.S3_ACCESS_KEY]) {
      expect(err!.message).not.toContain(secret);
    }
  });
});

// -----------------------------------------------------------------------------------------------------

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

/** A local HTTP server that records requests and answers with scripted statuses. */
async function fakeServer(statuses: number[] = [200]): Promise<{ url: string; seen: Seen[]; server: Server; close(): Promise<void> }> {
  const seen: Seen[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      const status = statuses.length > 1 ? statuses.shift()! : statuses[0];
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: status < 300 }));
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    server,
    close: () => new Promise<void>((r, j) => server.close(err => (err ? j(err) : r()))),
  };
}

/** Runs p and returns the error it threw (assumed to throw). */
async function failure(p: Promise<unknown>): Promise<Error> {
  try { await p; } catch (e) { return e as Error; }
  throw new Error('expected the promise to reject');
}

describe('HttpInternal', () => {
  it('POSTs delete-for-everyone to the session host with the internal token', async () => {
    const host = await fakeServer([204]);
    try {
      const client = new HttpInternal({ sessionHostUrl: host.url, supervisorUrl: host.url, token: 'internal-token-16+' });
      await client.deleteForEveryone(SESSION_ID, '971500000000@s.whatsapp.net', '3EB0ABCDEF');
      expect(host.seen).toHaveLength(1);
      expect(host.seen[0].method).toBe('POST');
      expect(host.seen[0].url).toBe('/internal/delete-for-everyone');
      expect(host.seen[0].headers['x-internal-token']).toBe('internal-token-16+');
      expect(host.seen[0].headers['content-type']).toContain('application/json');
      expect(JSON.parse(host.seen[0].body)).toEqual({
        sessionId: SESSION_ID, chatJid: '971500000000@s.whatsapp.net', waMessageId: '3EB0ABCDEF',
      });
    } finally { await host.close(); }
  });

  it('POSTs start-link to the supervisor with a digits-only phone', async () => {
    const sv = await fakeServer([200]);
    try {
      const client = new HttpInternal({ sessionHostUrl: sv.url, supervisorUrl: `${sv.url}/`, token: 'internal-token-16+' });
      await client.startLink(SESSION_ID, '+971 50 123 4567', 'code');
      expect(sv.seen[0].url).toBe(`/internal/sessions/${SESSION_ID}/link`);
      expect(JSON.parse(sv.seen[0].body)).toEqual({ phone: '971501234567', method: 'code' });
      expect(sv.seen[0].headers['x-internal-token']).toBe('internal-token-16+');
    } finally { await sv.close(); }
  });

  it('throws on every non-2xx answer, without the body or the URL', async () => {
    const sv = await fakeServer([500, 404, 302]);
    try {
      const client = new HttpInternal({ sessionHostUrl: sv.url, supervisorUrl: sv.url, token: 'internal-token-16+' });
      await expect(client.deleteForEveryone(SESSION_ID, 'a@s.whatsapp.net', 'm1')).rejects.toThrow(/status 500/);
      await expect(client.startLink(SESSION_ID, '971501234567', 'qr')).rejects.toThrow(/status 404/);
      await expect(client.startLink(SESSION_ID, '971501234567', 'qr')).rejects.toThrow(/status 302/);
      const err = await failure(client.deleteForEveryone(SESSION_ID, 'a@s.whatsapp.net', 'm1'));
      expect(err.message).not.toContain('ok');            // the answer body never leaks
    } finally { await sv.close(); }
  });

  it('rejects invalid input before any request', async () => {
    const sv = await fakeServer([200]);
    try {
      const client = new HttpInternal({ sessionHostUrl: sv.url, supervisorUrl: sv.url, token: 'internal-token-16+' });
      await expect(client.deleteForEveryone('not-a-uuid', 'a@s.whatsapp.net', 'm1')).rejects.toThrow(/invalid/);
      await expect(client.deleteForEveryone(SESSION_ID, '', 'm1')).rejects.toThrow(/invalid/);
      await expect(client.startLink('not-a-uuid', '971501234567', 'code')).rejects.toThrow(/invalid/);
      await expect(client.startLink(SESSION_ID, '12345', 'code')).rejects.toThrow(/phone/);
      expect(sv.seen).toHaveLength(0);
    } finally { await sv.close(); }
  });

  it('gives up after the timeout (10 s by default) and says timeout', async () => {
    const server = createServer((_req, _res) => { /* never answers */ });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
    const { port } = server.address() as AddressInfo;
    try {
      const client = new HttpInternal({ sessionHostUrl: `http://127.0.0.1:${port}`, supervisorUrl: `http://127.0.0.1:${port}`, token: 'internal-token-16+', timeoutMs: 100 });
      await expect(client.deleteForEveryone(SESSION_ID, 'a@s.whatsapp.net', 'm1')).rejects.toThrow(/timeout/);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(r => server.close(() => r()));
    }
    expect(INTERNAL_TIMEOUT_MS).toBe(10_000);
  });

  it('reports a closed port as a network error (no URL echoed)', async () => {
    const sv = await fakeServer([200]);
    const url = sv.url;
    await sv.close();
    const client = new HttpInternal({ sessionHostUrl: url, supervisorUrl: url, token: 'internal-token-16+' });
    const err = await failure(client.startLink(SESSION_ID, '971501234567', 'code'));
    expect(err.message).toMatch(/network error/);
    expect(err.message).not.toContain('971501234567');
  });

  it('normalises phones and refuses anything that is not 8-15 digits', () => {
    expect(normalizePhone('+971 (50) 123-4567')).toBe('971501234567');
    expect(() => normalizePhone('0123456')).toThrow();
    expect(() => normalizePhone('1234567890123456')).toThrow();
  });
});

// -----------------------------------------------------------------------------------------------------

describe('S3Blobs', () => {
  interface Sent { input: Record<string, unknown>; options: unknown }

  function fakeS3(sent: Sent[], fail?: Error): S3Like {
    return {
      async send(command: unknown, options?: unknown) {
        if (fail) throw fail;
        sent.push({ input: (command as { input: Record<string, unknown> }).input, options });
        return {};
      },
    };
  }

  it('puts with the bucket, key, body and content type, path-style for MinIO', async () => {
    const sent: Sent[] = [];
    const blobs = new S3Blobs({ endpoint: 'http://localhost:9000', accessKey: 'k', secretKey: 's' }, fakeS3(sent));
    const body = Buffer.from('hello');
    await blobs.put('library', '11111111-2222-4333-8444-555555555555/doc', body, 'application/pdf');
    expect(sent).toHaveLength(1);
    expect(sent[0].input).toMatchObject({
      Bucket: 'library', Key: '11111111-2222-4333-8444-555555555555/doc', Body: body, ContentType: 'application/pdf',
    });
    // MinIO rejects the SDK's default CRC32 checksum: no checksum is sent unless required.
    expect(sent[0].input.ChecksumAlgorithm).toBeUndefined();
    expect(sent[0].options).toEqual({ requestChecksumCalculation: 'WHEN_REQUIRED' });
  });

  it('builds a forcePathStyle client from the options', () => {
    const blobs = new S3Blobs({ endpoint: 'http://localhost:9000', accessKey: 'k', secretKey: 's' });
    // The real client is private; the config it was built with is what the README documents. The
    // forcePathStyle flag is asserted through the S3Client instance itself.
    const client = (blobs as unknown as { client: { config: { forcePathStyle?: boolean; endpoint?: unknown } } }).client;
    expect(client.config.forcePathStyle).toBe(true);
    let destroyed = false;
    (client as unknown as { destroy(): void }).destroy = () => { destroyed = true; };
    blobs.destroy();
    expect(destroyed).toBe(true);
  });

  it('refuses bad buckets, keys and bodies before calling S3', async () => {
    const sent: Sent[] = [];
    const blobs = new S3Blobs({ endpoint: 'http://localhost:9000', accessKey: 'k', secretKey: 's' }, fakeS3(sent));
    await expect(blobs.put('Bad Bucket', 'k', Buffer.from('x'), 'text/plain')).rejects.toThrow(/bucket/);
    await expect(blobs.put('library', '../escape', Buffer.from('x'), 'text/plain')).rejects.toThrow(/key/);
    await expect(blobs.put('library', '/abs', Buffer.from('x'), 'text/plain')).rejects.toThrow(/key/);
    await expect(blobs.put('library', '', Buffer.from('x'), 'text/plain')).rejects.toThrow(/key/);
    await expect(blobs.put('library', 'k', 'not a buffer' as unknown as Buffer, 'text/plain')).rejects.toThrow(/Buffer/);
    expect(sent).toHaveLength(0);
  });

  it('passes an S3 failure through', async () => {
    const blobs = new S3Blobs({ endpoint: 'http://localhost:9000', accessKey: 'k', secretKey: 's' }, fakeS3([], new Error('AccessDenied')));
    await expect(blobs.put('exports', 'a/b', Buffer.from('x'), 'application/zip')).rejects.toThrow(/AccessDenied/);
  });
});

// -----------------------------------------------------------------------------------------------------

describe('BullQueue', () => {
  interface Added { name: string; data: object; opts: Record<string, unknown> }

  function fakeQueue(sink: Added[], fail?: Error) {
    const closed: string[] = [];
    return {
      closed,
      factory: (name: string) => ({
        async add(n: string, data: object, opts: Record<string, unknown>) {
          if (fail) throw fail;
          sink.push({ name: n, data, opts });
          return { id: opts.jobId };
        },
        async close() { closed.push(name); },
      }),
    };
  }

  it('adds the job with the given id and JOB_DEFAULTS, on the producer connection', async () => {
    const added: Added[] = [];
    const seen: { name: string; opts: { connection: unknown } }[] = [];
    const f = fakeQueue(added);
    const queue = new BullQueue({ url: 'redis://localhost:6379', enableOfflineQueue: false },
      (name, opts) => { seen.push({ name, opts }); return f.factory(name); });
    await queue.add('draft', { accountId: SESSION_ID, chatId: SESSION_ID, messageId: SESSION_ID }, 'draft-' + SESSION_ID);
    expect(added).toEqual([{
      name: 'draft',
      data: { accountId: SESSION_ID, chatId: SESSION_ID, messageId: SESSION_ID },
      opts: { ...JOB_DEFAULTS, jobId: 'draft-' + SESSION_ID },
    }]);
    expect(added[0].opts.attempts).toBe(5);
    expect((added[0].opts.backoff as { type: string }).type).toBe('exponential');
    expect(seen[0].opts.connection).toEqual({ url: 'redis://localhost:6379', enableOfflineQueue: false });
  });

  it('creates one queue per name and closes them all', async () => {
    const added: Added[] = [];
    const f = fakeQueue(added);
    const queue = new BullQueue({ url: 'redis://localhost:6379', enableOfflineQueue: false }, (name) => f.factory(name));
    await queue.add('library-parse', { accountId: SESSION_ID, docId: SESSION_ID }, 'doc-1');
    await queue.add('library-parse', { accountId: SESSION_ID, docId: SESSION_ID }, 'doc-2');
    await queue.add('export-import', { accountId: SESSION_ID, exportId: SESSION_ID }, 'export-1');
    expect(queue.size).toBe(2);
    await queue.close();
    expect(f.closed.sort()).toEqual(['export-import', 'library-parse']);
    expect(queue.size).toBe(0);
  });

  it('fails fast when Redis is down (enableOfflineQueue: false) instead of buffering', async () => {
    const f = fakeQueue([], new Error('Stream isn\'t writeable and enableOfflineQueue options is false'));
    const queue = new BullQueue({ url: 'redis://localhost:6379', enableOfflineQueue: false }, (name) => f.factory(name));
    await expect(queue.add('notify', { accountId: SESSION_ID }, 'notify-draft-x')).rejects.toThrow(/enableOfflineQueue/);
  });

  it('refuses an empty job id before touching Redis', async () => {
    const added: Added[] = [];
    const f = fakeQueue(added);
    const queue = new BullQueue({ url: 'redis://localhost:6379', enableOfflineQueue: false }, (name) => f.factory(name));
    await expect(queue.add('draft', {}, '')).rejects.toThrow(/job id/);
    expect(queue.size).toBe(0);
  });

  it('defaults to BullMQ on a non-buffering connection', async () => {
    const queue = new BullQueue();
    expect(queue.connectionOptions()).toEqual({ url: 'redis://localhost:6379', enableOfflineQueue: false });
  });
});

// -----------------------------------------------------------------------------------------------------

describe('package surface', () => {
  it('exports buildApp, attachSocket and createAccountWithUser from index.ts', async () => {
    const api = await import('../src/index');
    expect(typeof api.buildApp).toBe('function');
    expect(typeof api.attachSocket).toBe('function');
    expect(typeof api.createAccountWithUser).toBe('function');
    expect(typeof api.loadConfig).toBe('function');
    expect(typeof api.BullQueue).toBe('function');
    expect(typeof api.S3Blobs).toBe('function');
    expect(typeof api.HttpInternal).toBe('function');
  });

  it('parses and validates the dev CLI flags without creating anything', async () => {
    const cli = await import('../src/cli/create-account');
    expect(cli.parseArgs(['--email=a@example.com', '--name', 'Ann'])).toEqual({ email: 'a@example.com', name: 'Ann' });
    expect(cli.readArgs(['--email', ' Owner@Example.com '])).toEqual({ email: 'owner@example.com', name: undefined, accountName: 'Mr. Agent' });
    expect(() => cli.readArgs([])).toThrow(/--email/);
    expect(() => cli.readArgs(['--email', 'nope'])).toThrow(/--email/);
  });
});
