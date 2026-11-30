# Secrets Manager (plan 8.5). Values come from variables or are generated;
# no secret value is written in code.
resource "aws_secretsmanager_secret" "host_env" {
  name                    = "${local.name}/host-env"
  kms_key_id              = aws_kms_key.data.arn
  recovery_window_in_days = 7
  tags                    = local.tags
}

resource "aws_secretsmanager_secret_version" "host_env" {
  secret_id = aws_secretsmanager_secret.host_env.id
  secret_string = jsonencode({
    REDIS_URL         = "rediss://${aws_elasticache_replication_group.redis.primary_endpoint_address}:6379"
    REDIS_AUTH_TOKEN  = random_password.redis.result
    DATABASE_HOST     = aws_db_instance.postgres.address
    INTERNAL_TOKEN    = var.internal_token
    JWT_SECRET        = var.jwt_secret
    KMS_MODE          = "aws"
    S3_ENDPOINT       = ""
  })
}

resource "aws_secretsmanager_secret" "app" {
  name                    = "${local.name}/app"
  kms_key_id              = aws_kms_key.data.arn
  recovery_window_in_days = 7
  tags                    = local.tags
}

# Keys that must never be committed (config.ts ENV): given at apply time only.
variable "internal_token" {
  type      = string
  sensitive = true
}

variable "jwt_secret" {
  type      = string
  sensitive = true
}

variable "anthropic_api_key" {
  type      = string
  sensitive = true
}

resource "aws_secretsmanager_secret_version" "app" {
  secret_id = aws_secretsmanager_secret.app.id
  secret_string = jsonencode({
    JWT_SECRET        = var.jwt_secret
    INTERNAL_TOKEN    = var.internal_token
    ANTHROPIC_API_KEY = var.anthropic_api_key
  })
}
