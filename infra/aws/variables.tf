variable "region" {
  type    = string
  default = "me-central-1"
}

variable "project" {
  type    = string
  default = "mr-agent"
}

variable "vpc_cidr" {
  type    = string
  default = "10.60.0.0/16"
}

# Two availability zones of me-central-1 (plan 8.5: survive a zone failure).
variable "azs" {
  type    = list(string)
  default = ["me-central-1a", "me-central-1b"]
}

variable "public_subnet_cidrs" {
  type    = list(string)
  default = ["10.60.0.0/20", "10.60.16.0/20"]
}

variable "private_subnet_cidrs" {
  type    = list(string)
  default = ["10.60.32.0/20", "10.60.48.0/20"]
}

# Session host instance type and count per zone.
variable "session_host_type" {
  type    = string
  default = "t3.small"
}

variable "session_hosts_per_zone" {
  type    = number
  default = 1
}

variable "db_instance_class" {
  type    = string
  default = "db.t4g.medium"
}

variable "redis_node_type" {
  type    = string
  default = "cache.t4g.micro"
}

# Domains for the ALB certificate and DNS names.
variable "domain" {
  type    = string
  default = "app.example.com"
}

variable "api_domain" {
  type    = string
  default = "api.example.com"
}

# CIDR allowed to open the internal session-host port (ALB / supervisor only).
variable "internal_port" {
  type    = number
  default = 4300
}
