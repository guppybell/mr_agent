# Session hosts: EC2 in both zones. Each session gets one extra private IP on the
# network interface, and one Elastic IP per session is attached to that address
# (plan 8.5, review W1). No public inbound (security group allows the ALB only).
data "aws_ami" "amazon_linux" {
  most_recent = true
  owners      = ["amazon"]
  name        = "amazon-linux-2023-ami"
  values      = ["al2023-ami-*-x86_64"]
}

locals {
  # One entry per session host: zone index, host index and a stable key.
  hosts = flatten([
    for z in range(length(var.azs)) : [
      for h in range(var.session_hosts_per_zone) : {
        key  = "${z}-${h}"
        zone = z
        idx  = h
      }
    ]
  ])
  # Sessions (numbered Elastic IPs) per host. Default 1 for the skeleton; raise
  # the AWS Elastic IP quota first (default limit is 5 per region).
  sessions_per_host = 1
  session_ips = flatten([
    for h in local.hosts : [
      for s in range(local.sessions_per_host) : {
        key        = "${h.key}-${s}"
        host_key   = h.key
        session    = s
        private_ip = cidrhost(var.private_subnet_cidrs[h.zone], 100 + h.idx * 10 + s)
      }
    ]
  ])
}

resource "aws_iam_role" "host" {
  name = "${local.name}-session-host"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ec2.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
  tags = local.tags
}

resource "aws_iam_role_policy" "host" {
  name = "${local.name}-session-host"
  role = aws_iam_role.host.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:GetObject", "s3:DeleteObject", "s3:ListBucket"]
        Resource = concat([for b in aws_s3_bucket.app : b.arn], [for b in aws_s3_bucket.app : "${b.arn}/*"])
      },
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = ["arn:aws:secretsmanager:${var.region}:*:secret:${local.name}/*"]
      },
      {
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource = [aws_kms_key.s3.arn, aws_kms_key.data.arn]
      }
    ]
  })
}

resource "aws_iam_instance_profile" "host" {
  name = "${local.name}-session-host"
  role = aws_iam_role.host.name
}

resource "aws_instance" "session_host" {
  for_each               = { for h in local.hosts : h.key => h }
  ami                    = data.aws_ami.amazon_linux.id
  instance_type          = var.session_host_type
  subnet_id              = aws_subnet.private[each.value.zone].id
  vpc_security_group_ids = [aws_security_group.hosts.id]
  iam_instance_profile   = aws_iam_instance_profile.host.name
  user_data              = <<EOF
#!/bin/bash
# Pull configuration from Secrets Manager at boot; no secrets in user data.
aws secretsmanager get-secret-value --secret-id ${local.name}/host-env --query SecretString --output text > /etc/mr-agent.env
EOF
  tags                   = merge(local.tags, { Name = "${local.name}-host-${each.key}" })
}

# One network interface per session host; every session of the host adds an extra
# private address (an alias) to it, and each of those has its own Elastic IP.
resource "aws_network_interface" "host" {
  for_each        = { for h in local.hosts : h.key => h }
  subnet_id       = aws_subnet.private[each.value.zone].id
  security_groups = [aws_security_group.hosts.id]
  tags = merge(local.tags, { Name = "${local.name}-nic-${each.key}" })
}

# Extra private IP per session on the host interface.
resource "aws_network_interface_attachment" "session" {
  for_each             = { for ip in local.session_ips : ip.key => ip }
  instance_id          = aws_instance.session_host[each.value.host_key].id
  network_interface_id = aws_network_interface.host[each.value.host_key].id
  device_index         = 1
}

# One Elastic IP per session, attached to the session's private address.
resource "aws_eip" "session" {
  for_each                  = { for ip in local.session_ips : ip.key => ip }
  domain                    = "vpc"
  network_interface         = aws_network_interface.host[each.value.host_key].id
  associate_with_private_ip = each.value.private_ip
  tags                      = merge(local.tags, { Name = "${local.name}-eip-${each.key}" })
}

# Elastic IP for the supervisor / admin jump (not a session IP).
resource "aws_eip" "supervisor" {
  count  = 1
  domain = "vpc"
  tags   = merge(local.tags, { Name = "${local.name}-supervisor" })
}
