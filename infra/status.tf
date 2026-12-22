# Engine status delivery. The engine writes its status file (MONITOR_STATUS_FILE) onto its own EFS access point; a small relay Lambda in the VPC reads
# it once a minute and copies it into the teams table (pk ENGINE#<network>, store/dynamo.ts),
# where the API's GET /v1/teams/{team}/status reads it. The API stays out of the VPC.
#
#   engine task  /mnt/status/<network>.json   read-write, status access point
#   relay        /mnt/status/<network>.json   read-only: its role and the file system policy
#                                             grant ClientMount, never ClientWrite
#
# Freshness is the reader's to judge: the relay copies written_at as the engine wrote it, and the
# API treats a status older than local.engine_stale_seconds as stale (src/engine/health.ts).

locals {
  # The engine writes every interval; the relay copies every 60 s. A healthy record is at most
  # interval + 60 s (+ the relay's own run) old when read; the extra 90 s tolerates one missed
  # relay run, so the default is 180 s.
  status_relay_period_secs = 60
  engine_stale_seconds     = var.engine_status_interval_secs + local.status_relay_period_secs + 90

  engine_status_file = "${local.engine_mounts.status}/${var.engine_network}.json"

  # Lambda refuses an EFS access point until the file system has mount targets in the function's
  # subnets (see compiler_access_point_arn in lambda.tf).
  status_relay_access_point_arn = alltrue([for mt in aws_efs_mount_target.engine : mt.id != ""]) ? aws_efs_access_point.status.arn : null
}

# Written by the engine and read by the relay, as the same POSIX user.
resource "aws_efs_access_point" "status" {
  file_system_id = aws_efs_file_system.engine.id

  posix_user {
    uid = var.engine_posix_uid
    gid = var.engine_posix_uid
  }

  root_directory {
    path = "/status"
    creation_info {
      owner_uid   = var.engine_posix_uid
      owner_gid   = var.engine_posix_uid
      permissions = "0750"
    }
  }

  tags = { Name = "${local.name}-engine-status" }
}

data "aws_iam_policy_document" "status_relay" {
  # Only the ENGINE#<network> partitions: the relay can never write a team, member, token or
  # compile item.
  statement {
    sid       = "EngineStatus"
    actions   = ["dynamodb:PutItem"]
    resources = [local.tables.teams.arn]

    condition {
      test     = "ForAllValues:StringLike"
      variable = "dynamodb:LeadingKeys"
      values   = ["ENGINE#*"]
    }

    # ForAllValues is true of a request with no partition keys at all; require that it names some.
    condition {
      test     = "Null"
      variable = "dynamodb:LeadingKeys"
      values   = ["false"]
    }
  }

  statement {
    sid       = "ReadStatusFile"
    actions   = ["elasticfilesystem:ClientMount"]
    resources = [aws_efs_file_system.engine.arn]

    condition {
      test     = "StringEquals"
      variable = "elasticfilesystem:AccessPointArn"
      values   = [aws_efs_access_point.status.arn]
    }
  }
}

module "status_relay" {
  source = "./modules/lambda-function"

  name        = "${local.name}-status-relay"
  description = "Lookout engine status relay: the engine's status file into the teams table"
  source_dir  = "${var.bundle_root}/status-relay"
  timeout     = 30
  memory_size = 256
  # No reserved concurrency: a late run is made up by the next one. The one-minute schedule and 30-second timeout keep on-time runs from
  # overlapping. A delayed run can overlap the next one, and if the two read different revisions
  # of the file, the later unconditional PutItem can briefly replace a newer status with an older
  # one; the next successful run refreshes it.
  log_retention_days   = var.lambda_log_retention_days
  permissions_boundary = local.workload_boundary_arn
  role_path            = local.workload_role_path
  policy_json          = data.aws_iam_policy_document.status_relay.json

  vpc = {
    subnet_ids         = aws_subnet.public[*].id
    security_group_ids = [aws_security_group.status_relay.id]
  }
  efs_access_point_arn = local.status_relay_access_point_arn
  efs_mount_path       = local.engine_mounts.status

  environment = {
    LOOKOUT_TEAMS_TABLE = aws_dynamodb_table.teams.name
    LOOKOUT_STATUS_FILE = local.engine_status_file
    LOOKOUT_NETWORK     = var.engine_network
    # Freshness gauges for the engine-stalled alarms (alarms.tf).
    LOOKOUT_METRIC_NAMESPACE = local.metric_namespace
  }
}

# Runs only while an engine does: without one there is no file to copy.
resource "aws_cloudwatch_event_rule" "status_relay" {
  count = local.engine_enabled ? 1 : 0

  name                = "${local.name}-status-relay"
  description         = "Copy the ${var.engine_network} engine's status file into the teams table."
  schedule_expression = "rate(1 minute)"
}

resource "aws_cloudwatch_event_target" "status_relay" {
  count = local.engine_enabled ? 1 : 0

  rule = aws_cloudwatch_event_rule.status_relay[0].name
  arn  = module.status_relay.function_arn
}

resource "aws_lambda_permission" "status_relay" {
  count = local.engine_enabled ? 1 : 0

  statement_id  = "AllowSchedule"
  action        = "lambda:InvokeFunction"
  function_name = module.status_relay.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.status_relay[0].arn
}
