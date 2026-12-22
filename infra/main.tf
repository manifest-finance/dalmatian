# Lookout's environment stack: control plane (API Gateway + Lambda), rule compiler, alert
# bus and router, the shared engine on ECS Fargate with EFS, and the ops alarms. One state
# per environment (lookout-api/<environment>.tfstate) in the account's state bucket.
#
# Layout: flat files per concern at the root,
# per-environment tfvars under environments/, a local module where a shape repeats.

data "aws_partition" "current" {}

locals {
  name = "lookout-${var.environment}"

  tags = {
    Project     = "lookout"
    Environment = var.environment
    ManagedBy   = "opentofu"
    Repository  = var.github_repository
  }

  account_id = var.aws_account_id
  partition  = data.aws_partition.current.partition

  # Created by infra/account. The deploy role may create a role only if it carries this
  # boundary, so every aws_iam_role here sets it (tests/stack.tftest.hcl checks).
  # Every role this stack creates lives on this IAM path and carries the boundary. The deploy
  # role's IAM permissions cover only this path (infra/account/roles.tf).
  workload_role_path    = "/${local.name}-workload/"
  workload_boundary_arn = "arn:${local.partition}:iam::${local.account_id}:policy/${local.name}-workload-boundary"
}
