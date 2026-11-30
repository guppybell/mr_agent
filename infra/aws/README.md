# infra/aws: Terraform for me-central-1 (UAE)

Plan 8.5 and S7 item 3. Nothing here has been applied. There is no state backend, and the values are skeleton defaults.

| File | What it builds |
|---|---|
| `versions.tf` | Terraform >= 1.5, AWS provider ~> 5, region `me-central-1`. |
| `variables.tf` | Region, project name, VPC/subnet CIDRs, two AZs (`me-central-1a`, `me-central-1b`), host sizes, domains, internal port. |
| `network.tf` | VPC (DNS on), public and private subnets in both zones, internet gateway, one NAT gateway per zone, security groups. Session hosts accept inbound only from the ALB, never from `0.0.0.0/0`. RDS and ElastiCache accept traffic from the host group only. |
| `data.tf` | RDS Postgres 17, Multi-AZ, encrypted, no pgvector: the extension is created by migrations (`CREATE EXTENSION vector`); RDS supports it natively. ElastiCache Redis with a replica (`num_cache_clusters = 2`), Multi-AZ failover, at-rest and in-transit (TLS) encryption, and an auth token from `random_password`. |
| `storage.tf` | KMS keys (data, S3) and the four buckets from `BUCKETS` in `packages/shared/src/config.ts` (`media`, `library`, `exports`, `quarantine`): private (public-access block), SSE-KMS, versioned, HTTPS-only bucket policy. |
| `hosts.tf` | EC2 session hosts, one per zone by default, in private subnets, with an instance profile (S3, Secrets Manager, KMS). Each session gets an extra private IP on its own network interface and one Elastic IP bound to that IP (`associate_with_private_ip`), so a session keeps its public address when it moves. No public inbound. Also one Elastic IP for the supervisor/admin jump. |
| `alb.tf` | Public ALB in the public subnets, ACM certificate, HTTPS listener (TLS 1.2/1.3 policy) forwarding to the host target group, port 80 redirecting to 443. |
| `secrets.tf` | Secrets Manager: `${project}/host-env` (Redis URL and token, DB host, internal token, JWT secret, KMS mode) and `${project}/app`. Secret values come from variables marked `sensitive` or are generated. No secret value is written in code. |
| `outputs.tf` | VPC and subnet ids, ALB DNS name, endpoints, bucket names, host ids, the Elastic IP per session (the `localAddress` binding target) and secret ARNs. |

## Rules

- Never run `terraform apply` or `terraform plan`. This tree is never applied from a worker.
- Secrets (`internal_token`, `jwt_secret`, `anthropic_api_key`) are required variables. Pass them at apply time from a secret store, never a `.tfvars` in the repo.
- The AWS default limit is 5 Elastic IPs per region. Request a quota increase before raising `sessions_per_host` (plan 8.5, review v5).
- Check `pgvector` on RDS in me-central-1 in Stage 0 (plan 8.5 says it is unverified; the migration and the local `pgvector/pgvector:pg17` image assume it works).

## Check

```sh
node infra/aws/check.mjs
```

The script has no dependencies. It reads the `.tf` text and checks region, two zones, VPC with public and private subnets, RDS Postgres 17 Multi-AZ, pgvector, Redis replica with auth token and TLS, every bucket from `BUCKETS` (private, encrypted), KMS keys, session hosts in both zones with an extra private IP and one Elastic IP per session, no public inbound on hosts, ALB with TLS, and Secrets Manager, plus that no secret value is in the code. It checks that braces balance in every file. If `terraform` is installed it runs `terraform fmt -check -recursive` and `terraform validate` (after `terraform init -backend=false`); otherwise it prints `terraform not installed: validate skipped`.
