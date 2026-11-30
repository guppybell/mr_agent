# RDS Postgres 17 with pgvector (plan 8.5). Multi-AZ standby in the second zone.
resource "aws_db_subnet_group" "main" {
  name       = "${local.name}-db"
  subnet_ids = aws_subnet.private[*].id
  tags       = local.tags
}

resource "aws_db_parameter_group" "pg17" {
  name   = "${local.name}-pg17"
  family = "postgres17"

  # pgvector (the extension itself is created by migrations, not here).
  parameter {
    name  = "shared_preload_libraries"
    value = "pg_stat_statements"
    apply_method = "pending-reboot"
  }
  tags = local.tags
}

resource "aws_db_instance" "postgres" {
  identifier                   = "${local.name}-pg"
  engine                       = "postgres"
  engine_version               = "17"
  instance_class               = var.db_instance_class
  allocated_storage            = 50
  storage_encrypted            = true
  kms_key_id                   = aws_kms_key.data.arn
  db_subnet_group_name         = aws_db_subnet_group.main.name
  vpc_security_group_ids       = [aws_security_group.data.id]
  parameter_group_name         = aws_db_parameter_group.pg17.name
  multi_az                     = true
  backup_retention_period      = 7
  auto_minor_version_upgrade   = true
  performance_insights_enabled = true

  manage_master_user_password = true
  master_username             = "mr_agent"

  skip_final_snapshot = true
  tags                = local.tags
}

# ElastiCache Redis with replica, auth token and TLS (plan 8.5; r17).
resource "aws_elasticache_subnet_group" "main" {
  name       = "${local.name}-redis"
  subnet_ids = aws_subnet.private[*].id
}

resource "aws_elasticache_replication_group" "redis" {
  replication_group_id       = "${local.name}-redis"
  description                = "Mr. Agent queues and leases"
  engine                     = "redis"
  engine_version             = "7.1"
  node_type                  = var.redis_node_type
  num_cache_clusters         = 2
  automatic_failover_enabled = true
  multi_az_enabled           = true

  subnet_group_name    = aws_elasticache_subnet_group.main.name
  security_group_ids   = [aws_security_group.data.id]
  at_rest_encryption_enabled = true
  transit_encryption_enabled = true
  auth_token                 = random_password.redis.result
  kms_key_id                 = aws_kms_key.data.arn

  tags = local.tags
}
