# S7 Ops + Hardening (plan stage 4; sections 4.15, 8.5, 13)

1. `packages/waha-adapter`: `WahaEngine implements ChannelAdapter` against WAHA's HTTP API (GOWS engine), tested with a mock WAHA server (4.15 fallback).
2. Test harnesses against the local stack:
   - `scripts/soak/`: the 7-day soak harness (plan 13). It counts missed, duplicated and out-of-order messages, reconnects, and memory per session. It drives fake traffic now, and a real spare number later.
   - `scripts/chaos/`: chaos drills as runnable scripts: kill a host, drop Redis, Postgres failover, network cut.
3. `infra/aws/`: Terraform for me-central-1. It covers a VPC across two zones, RDS Postgres 17 with pgvector, ElastiCache, the S3 buckets from `BUCKETS`, KMS keys, EC2 session hosts with one Elastic IP each, an ALB, and secrets. The check is `terraform validate`; nothing is applied.
4. `ops/` and `docs/runbooks/`:
   - alert routing rules (plan 13), the metrics list, and the 60-second detection test design;
   - runbooks 1-6 from plan 13 in `docs/runbooks/`, plus the ban playbook.

Migrations 700-799.

**Done when:** the WAHA adapter tests pass, the soak and chaos scripts run against the local stack, and Terraform validates.
