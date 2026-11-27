// Verifies the local dev services actually work: pgvector + RLS role in Postgres,
// Redis read/write, and S3 bucket create/put/get. Run: node scripts/check-services.mjs
import pg from 'pg';
import { createClient } from 'redis';
import { S3Client, CreateBucketCommand, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';

const ok = (m) => console.log('  ok  ' + m);

const db = new pg.Client({ connectionString: process.env.DATABASE_URL ?? 'postgres://mr_agent:mr_agent_dev@localhost:55432/mr_agent' });
await db.connect();
const ext = await db.query(`select extname, extversion from pg_extension where extname in ('vector','pg_trgm','citext') order by 1`);
ok('postgres extensions: ' + ext.rows.map((r) => `${r.extname} ${r.extversion}`).join(', '));
const d = await db.query(`select '[1,2,3]'::vector <-> '[1,2,4]'::vector as dist`);
ok('pgvector distance query = ' + d.rows[0].dist);
const role = await db.query(`select rolbypassrls from pg_roles where rolname='app_user'`);
ok('app_user exists, bypasses RLS: ' + role.rows[0].rolbypassrls);
await db.end();

const r = createClient({ url: process.env.REDIS_URL ?? 'redis://localhost:6379' });
await r.connect();
await r.set('healthcheck', 'pong');
ok('redis get = ' + (await r.get('healthcheck')));
await r.quit();

const s3 = new S3Client({
  endpoint: process.env.S3_ENDPOINT ?? 'http://localhost:9000',
  region: 'us-east-1',
  forcePathStyle: true,
  credentials: { accessKeyId: process.env.S3_ACCESS_KEY ?? 'mr_agent', secretAccessKey: process.env.S3_SECRET_KEY ?? 'mr_agent_dev_secret' },
});
for (const b of ['media', 'library', 'exports']) {
  try { await s3.send(new CreateBucketCommand({ Bucket: b })); } catch (e) { if (!/BucketAlready/.test(e.name)) throw e; }
}
ok('s3 buckets: media, library, exports');
await s3.send(new PutObjectCommand({ Bucket: 'media', Key: 'healthcheck.txt', Body: 'hello' }));
const obj = await s3.send(new GetObjectCommand({ Bucket: 'media', Key: 'healthcheck.txt' }));
ok('s3 put/get = ' + (await obj.Body.transformToString()));
console.log('All services OK');
