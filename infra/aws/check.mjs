#!/usr/bin/env node
// Dependency-free check for infra/aws/*.tf (plan 8.5, S7 item 3). Reads the .tf text,
// asserts each requirement, checks brace balance, then runs terraform fmt/validate.
import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const files = readdirSync(dir).filter((f) => f.endsWith('.tf')).sort();
const tf = files.map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');

// BUCKETS from packages/shared/src/config.ts, read as text (no TS import at runtime).
const config = readFileSync(join(dir, '../../packages/shared/src/config.ts'), 'utf8');
const bucketLine = /BUCKETS\s*=\s*\{([^}]*)\}/.exec(config);
const buckets = bucketLine ? [...bucketLine[1].matchAll(/:\s*'([^']+)'/g)].map((m) => m[1]) : [];

const checks = [];
const need = (name, ok) => checks.push({ name, ok: !!ok });
const count = (re) => (tf.match(re) || []).length;

need('region me-central-1', /region\s*=\s*"me-central-1"/.test(tf) || /default\s*=\s*"me-central-1"/.test(tf));
need('two zones', /"me-central-1a"/.test(tf) && /"me-central-1b"/.test(tf));
need('VPC', /resource "aws_vpc"/.test(tf));
need('public subnets', /resource "aws_subnet" "public"/.test(tf));
need('private subnets', /resource "aws_subnet" "private"/.test(tf));
need('RDS Postgres 17', /resource "aws_db_instance"/.test(tf) && /engine\s*=\s*"postgres"/.test(tf) && /engine_version\s*=\s*"17/.test(tf));
need('RDS Multi-AZ', /multi_az\s*=\s*true/.test(tf));
need('pgvector', /pgvector/i.test(tf));
need('ElastiCache Redis', /resource "aws_elasticache_replication_group"/.test(tf));
need('Redis replica', /num_cache_clusters\s*=\s*([2-9]|\d{2,})/.test(tf));
need('Redis auth token', /auth_token\s*=\s*random_password\./.test(tf));
need('Redis TLS', /transit_encryption_enabled\s*=\s*true/.test(tf));
need('ElastiCache subnet group private', /aws_elasticache_subnet_group[\s\S]*?subnet_ids\s*=\s*aws_subnet\.private\[/.test(tf));
for (const b of buckets) {
  need(`S3 bucket ${b}`, new RegExp(`"${b}"`).test(tf));
}
need('S3 private', /block_public_acls\s*=\s*true/.test(tf) && /restrict_public_buckets\s*=\s*true/.test(tf));
need('S3 encrypted', /aws_s3_bucket_server_side_encryption_configuration/.test(tf) && /sse_algorithm\s*=\s*"aws:kms"/.test(tf));
need('KMS keys', count(/resource "aws_kms_key"/g) >= 2);
need('EC2 session hosts', /resource "aws_instance" "session_host"/.test(tf));
need('hosts in both zones', /aws_subnet\.private\[each\.value\.zone\]/.test(tf));
need('extra private IP per session', /resource "aws_network_interface" "host"/.test(tf) && /private_ip\s*=\s*cidrhost/.test(tf));
need('one Elastic IP per session', /resource "aws_eip" "session"[\s\S]*?for_each\s*=\s*\{ for ip in local\.session_ips/.test(tf));
need('EIP bound to session private IP', /associate_with_private_ip\s*=\s*each\.value\.private_ip\b/.test(tf));
const hostSg = files.map((f) => readFileSync(join(dir, f), 'utf8')).map((t) => {
  const i = t.indexOf('resource "aws_security_group" "hosts"');
  return i < 0 ? '' : t.slice(i, t.indexOf('\n}\n', i));
}).join('');
need('no public inbound on hosts', hostSg && /security_groups\s*=\s*\[aws_security_group\.alb/.test(hostSg) && !/cidr_blocks\s*=\s*\["0\.0\.0\.0\/0"\]/.test(hostSg.split('egress')[0]));
need('ALB', /resource "aws_lb"/.test(tf) && /resource "aws_lb_target_group"/.test(tf));
need('ALB TLS', /protocol\s*=\s*"HTTPS"/.test(tf) && /certificate_arn\s*=\s*aws_acm_certificate/.test(tf));
need('Secrets Manager', count(/resource "aws_secretsmanager_secret"/g) >= 2);
const noSecret = !/(SECRET|TOKEN|KEY|PASSWORD)\w*\s*=\s*"[^"$]{8,}"/.test(tf);
need('no secret values in code', noSecret);

// Brace balance per file and overall.
for (const f of files) {
  const t = readFileSync(join(dir, f), 'utf8');
  const o = (t.match(/\{/g) || []).length;
  const c = (t.match(/\}/g) || []).length;
  need(`balanced braces ${f}`, o === c);
}

let failed = checks.filter((c) => !c.ok);
for (const c of checks) console.log(`${c.ok ? 'ok  ' : 'FAIL'} ${c.name}`);
if (buckets.length === 0) failed.push({ name: 'BUCKETS parsed from config.ts' });

// terraform fmt -check and validate, only if terraform is installed.
const probe = spawnSync('terraform', ['version'], { encoding: 'utf8' });
if (probe.error) {
  console.log('terraform not installed: validate skipped');
} else {
  const fmt = spawnSync('terraform', ['fmt', '-check', '-recursive', dir], { encoding: 'utf8' });
  const fmtOk = fmt.status === 0;
  console.log(`${fmtOk ? 'ok  ' : 'FAIL'} terraform fmt -check`);
  if (!fmtOk) failed.push({ name: 'terraform fmt -check' });
  // init without a backend so validate can resolve providers.
  spawnSync('terraform', ['init', '-backend=false', '-input=false'], { cwd: dir, encoding: 'utf8' });
  const val = spawnSync('terraform', ['validate'], { cwd: dir, encoding: 'utf8' });
  const valOk = val.status === 0;
  console.log(`${valOk ? 'ok  ' : 'FAIL'} terraform validate`);
  if (!valOk) console.log((val.stdout || '') + (val.stderr || ''));
  if (!valOk) failed.push({ name: 'terraform validate' });
}

if (failed.length) {
  console.error(`\n${failed.length} check(s) failed: ${failed.map((f) => f.name).join(', ')}`);
  process.exit(1);
}
console.log(`\nall ${checks.length} checks passed`);
