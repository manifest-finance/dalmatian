# One shared, multi-tenant engine for var.engine_network, on ECS Fargate.
# EFS holds two directories, each behind its own access point:
#   /state      the engine's block-processing state, so a replacement task resumes where the
#               last one stopped; mounted at /app/data, the relative "data" directory the engine
#               writes from its working directory /app
#   /snapshots  reload snapshots the compiler publishes (<network>/<version>/..., <network>/CURRENT);
#               the engine's reload poller (MONITOR_RELOAD_DIR) swaps to a new version between blocks
#   /status     the engine's status file (MONITOR_STATUS_FILE), which the status relay copies
#               into the teams table for the API (status.tf)
#
# The service runs at most one task, and a deployment stops the old task before starting
# the new one (minimum 0%, maximum 100%): two engines on one chain would send every alert
# twice. The cost is a gap of one task start during a deploy, which the block state covers.

locals {
  engine_enabled = var.engine_image_ref != ""
  # A digest pins the exact image; a tag (the engine commit SHA) names an immutable one.
  engine_image = startswith(var.engine_image_ref, "sha256:") ? "${aws_ecr_repository.engine.repository_url}@${var.engine_image_ref}" : "${aws_ecr_repository.engine.repository_url}:${var.engine_image_ref}"
  engine_mounts = {
    state     = "/app/data"
    snapshots = "/mnt/snapshots"
    status    = "/mnt/status"
  }
  # The compiler publishes here and the engine's reload poller reads here (lambda.tf).
  engine_snapshot_dir = "${local.engine_mounts.snapshots}/${var.engine_network}"
}

# --- Storage ---

resource "aws_efs_file_system" "engine" {
  creation_token   = "${local.name}-engine"
  encrypted        = true
  performance_mode = "generalPurpose"
  throughput_mode  = "elastic"

  tags = { Name = "${local.name}-engine" }

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_efs_backup_policy" "engine" {
  file_system_id = aws_efs_file_system.engine.id

  backup_policy {
    status = "ENABLED"
  }
}

resource "aws_efs_mount_target" "engine" {
  count           = 2
  file_system_id  = aws_efs_file_system.engine.id
  subnet_id       = aws_subnet.public[count.index].id
  security_groups = [aws_security_group.efs.id]
}

resource "aws_efs_access_point" "state" {
  file_system_id = aws_efs_file_system.engine.id

  posix_user {
    uid = var.engine_posix_uid
    gid = var.engine_posix_uid
  }

  root_directory {
    path = "/state"
    creation_info {
      owner_uid   = var.engine_posix_uid
      owner_gid   = var.engine_posix_uid
      permissions = "0750"
    }
  }

  tags = { Name = "${local.name}-engine-state" }
}

# Written by the compiler Lambda and read by the engine, as the same POSIX user.
resource "aws_efs_access_point" "snapshots" {
  file_system_id = aws_efs_file_system.engine.id

  posix_user {
    uid = var.engine_posix_uid
    gid = var.engine_posix_uid
  }

  root_directory {
    path = "/snapshots"
    creation_info {
      owner_uid   = var.engine_posix_uid
      owner_gid   = var.engine_posix_uid
      permissions = "0750"
    }
  }

  tags = { Name = "${local.name}-engine-snapshots" }
}

# Refuses unencrypted NFS, and admits only the compiler and engine roles, through a mount target.
data "aws_iam_policy_document" "efs" {
  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["*"]
    resources = [aws_efs_file_system.engine.arn]

    principals {
      type        = "AWS"
      identifiers = ["*"]
    }

    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }

  statement {
    sid       = "MountFromVpc"
    actions   = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"]
    resources = [aws_efs_file_system.engine.arn]

    principals {
      type        = "AWS"
      identifiers = [module.compiler.role_arn, aws_iam_role.engine_task.arn]
    }

    condition {
      test     = "Bool"
      variable = "elasticfilesystem:AccessedViaMountTarget"
      values   = ["true"]
    }
  }
}

# The status relay reads the status file and may never write to the file system (status.tf).
# EFS admits a client that either its identity policy or this policy allows, so this statement
# carries the access point condition itself: the relay's role scoping cannot narrow it.
data "aws_iam_policy_document" "efs_status_relay" {
  source_policy_documents = [data.aws_iam_policy_document.efs.json]

  statement {
    sid       = "StatusRelayReadOnly"
    actions   = ["elasticfilesystem:ClientMount"]
    resources = [aws_efs_file_system.engine.arn]

    principals {
      type        = "AWS"
      identifiers = [module.status_relay.role_arn]
    }

    condition {
      test     = "Bool"
      variable = "elasticfilesystem:AccessedViaMountTarget"
      values   = ["true"]
    }

    # A mount through any other access point, or none, carries another value or no key, and
    # StringEquals fails for both.
    condition {
      test     = "StringEquals"
      variable = "elasticfilesystem:AccessPointArn"
      values   = [aws_efs_access_point.status.arn]
    }
  }
}

resource "aws_efs_file_system_policy" "engine" {
  file_system_id = aws_efs_file_system.engine.id
  policy         = data.aws_iam_policy_document.efs_status_relay.json
}

# --- Image registry ---
# Push the engine image here (infra/engine/README.md), tagged with the engine commit it was
# built from; var.engine_image_ref selects one.

resource "aws_ecr_repository" "engine" {
  name                 = "${local.name}-engine"
  image_tag_mutability = "IMMUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_lifecycle_policy" "engine" {
  repository = aws_ecr_repository.engine.name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the newest 30 images"
      selection = {
        tagStatus   = "any"
        countType   = "imageCountMoreThan"
        countNumber = 30
      }
      action = { type = "expire" }
    }]
  })
}

# --- Secrets ---
# The RPC URL parameter (it embeds a provider API key) is administrator-owned; see kms.tf.

# --- ECS ---

resource "aws_ecs_cluster" "main" {
  name = local.name

  setting {
    name  = "containerInsights"
    value = "enabled"
  }
}

resource "aws_cloudwatch_log_group" "engine" {
  name              = "/ecs/${local.name}-engine"
  retention_in_days = var.lambda_log_retention_days
}

data "aws_iam_policy_document" "ecs_tasks_assume" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }

    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:${local.partition}:ecs:${var.aws_region}:${local.account_id}:*"]
    }
  }
}

# Execution role: pull the image, write logs, read the RPC secret at task start.
resource "aws_iam_role" "engine_execution" {
  name                 = "${local.name}-engine-execution"
  path                 = local.workload_role_path
  assume_role_policy   = data.aws_iam_policy_document.ecs_tasks_assume.json
  permissions_boundary = local.workload_boundary_arn
}

resource "aws_iam_role_policy_attachment" "engine_execution" {
  role       = aws_iam_role.engine_execution.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

data "aws_iam_policy_document" "engine_execution" {
  statement {
    sid       = "RpcSecret"
    actions   = ["ssm:GetParameters"]
    resources = [local.engine_rpc_url_parameter.arn]
  }

  statement {
    sid       = "RpcSecretDecrypt"
    actions   = ["kms:Decrypt"]
    resources = [data.aws_kms_key.parameters.arn]
  }
}

resource "aws_iam_role_policy" "engine_execution" {
  name   = "secrets"
  role   = aws_iam_role.engine_execution.id
  policy = data.aws_iam_policy_document.engine_execution.json
}

# Task role: mount EFS through the access points, and sign alert ingest requests.
resource "aws_iam_role" "engine_task" {
  name                 = "${local.name}-engine-task"
  path                 = local.workload_role_path
  assume_role_policy   = data.aws_iam_policy_document.ecs_tasks_assume.json
  permissions_boundary = local.workload_boundary_arn
}

data "aws_iam_policy_document" "engine_task" {
  statement {
    sid       = "Efs"
    actions   = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"]
    resources = [aws_efs_file_system.engine.arn]

    condition {
      test     = "StringEquals"
      variable = "elasticfilesystem:AccessPointArn"
      values   = [aws_efs_access_point.state.arn, aws_efs_access_point.snapshots.arn, aws_efs_access_point.status.arn]
    }
  }

  statement {
    sid       = "AlertIngest"
    actions   = ["execute-api:Invoke"]
    resources = ["${aws_apigatewayv2_api.control.execution_arn}/*/POST/internal/alerts"]
  }
}

resource "aws_iam_role_policy" "engine_task" {
  name   = "engine"
  role   = aws_iam_role.engine_task.id
  policy = data.aws_iam_policy_document.engine_task.json
}

resource "aws_ecs_task_definition" "engine" {
  count = local.engine_enabled ? 1 : 0

  family                   = "${local.name}-engine"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.engine_cpu
  memory                   = var.engine_memory
  execution_role_arn       = aws_iam_role.engine_execution.arn
  task_role_arn            = aws_iam_role.engine_task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.engine_cpu_architecture
  }

  volume {
    name = "state"
    efs_volume_configuration {
      file_system_id     = aws_efs_file_system.engine.id
      transit_encryption = "ENABLED"
      authorization_config {
        access_point_id = aws_efs_access_point.state.id
        iam             = "ENABLED"
      }
    }
  }

  volume {
    name = "snapshots"
    efs_volume_configuration {
      file_system_id     = aws_efs_file_system.engine.id
      transit_encryption = "ENABLED"
      authorization_config {
        access_point_id = aws_efs_access_point.snapshots.id
        iam             = "ENABLED"
      }
    }
  }

  volume {
    name = "status"
    efs_volume_configuration {
      file_system_id     = aws_efs_file_system.engine.id
      transit_encryption = "ENABLED"
      authorization_config {
        access_point_id = aws_efs_access_point.status.id
        iam             = "ENABLED"
      }
    }
  }

  container_definitions = jsonencode([{
    name      = "engine"
    image     = local.engine_image
    essential = true

    environment = [for k, v in merge(var.engine_environment, {
      AWS_REGION                   = var.aws_region
      LOOKOUT_ENV                  = var.environment
      LOOKOUT_NETWORK              = var.engine_network
      LOOKOUT_ALERT_URL            = local.alert_ingest_url
      MONITOR_RELOAD_DIR           = local.engine_snapshot_dir
      MONITOR_RELOAD_INTERVAL_SECS = tostring(var.engine_reload_interval_secs)
      MONITOR_STATUS_FILE          = local.engine_status_file
      MONITOR_STATUS_INTERVAL_SECS = tostring(var.engine_status_interval_secs)
    }) : { name = k, value = v }]

    secrets = [{
      name      = "ETH_RPC_URL"
      valueFrom = local.engine_rpc_url_parameter.arn
    }]

    mountPoints = [
      { sourceVolume = "state", containerPath = local.engine_mounts.state, readOnly = false },
      { sourceVolume = "snapshots", containerPath = local.engine_mounts.snapshots, readOnly = true },
      { sourceVolume = "status", containerPath = local.engine_mounts.status, readOnly = false },
    ]

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.engine.name
        awslogs-region        = var.aws_region
        awslogs-stream-prefix = "engine"
      }
    }
  }])
}

resource "aws_ecs_service" "engine" {
  count = local.engine_enabled ? 1 : 0

  name             = "${local.name}-engine-${var.engine_network}"
  cluster          = aws_ecs_cluster.main.id
  task_definition  = aws_ecs_task_definition.engine[0].arn
  desired_count    = 1
  launch_type      = "FARGATE"
  platform_version = "1.4.0"

  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = aws_subnet.public[*].id
    security_groups  = [aws_security_group.engine.id]
    assign_public_ip = true
  }

  depends_on = [aws_efs_mount_target.engine, aws_efs_file_system_policy.engine]
}
