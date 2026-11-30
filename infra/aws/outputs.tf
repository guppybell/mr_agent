output "vpc_id" {
  value = aws_vpc.main.id
}

output "public_subnet_ids" {
  value = aws_subnet.public[*].id
}

output "private_subnet_ids" {
  value = aws_subnet.private[*].id
}

output "alb_dns_name" {
  value = aws_lb.main.dns_name
}

output "rds_endpoint" {
  value = aws_db_instance.postgres.endpoint
}

output "redis_primary_endpoint" {
  value     = aws_elasticache_replication_group.redis.primary_endpoint_address
  sensitive = true
}

output "bucket_names" {
  value = { for k, b in aws_s3_bucket.app : k => b.bucket }
}

output "session_host_ids" {
  value = { for k, i in aws_instance.session_host : k => i.id }
}

# Public address per session, used as localAddress binding target.
output "session_eips" {
  value = { for k, e in aws_eip.session : k => e.public_ip }
}

output "secret_arns" {
  value = [aws_secretsmanager_secret.host_env.arn, aws_secretsmanager_secret.app.arn]
}
