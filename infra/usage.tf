# Usage telemetry. The API's request line carries each call's team, principal kind and
# allowlisted client, command and skill (src/app.ts, src/usage/labels.ts), and the API emits the ApiRequests and
# ClientCommands metrics into local.metric_namespace (lambda.tf). The daily usage-rollup Lambda below keeps per-team
# history past the 30-day log retention: one Logs Insights query over the previous UTC day of the API's log, one
# USAGE#<day> / TEAM#<slug> item per team in the teams table (src/usage/rollup.ts). scripts/usage-report.ts reads them.
#
# The query needs the workload boundary's UsageQuery statement (infra/account/roles.tf), applied by an administrator.
# Until then the schedule stays off (usage_rollup_enabled); the function itself deploys either way.

locals {
  api_log_group     = "/aws/lambda/${module.api.function_name}"
  api_log_group_arn = "arn:${local.partition}:logs:${var.aws_region}:${local.account_id}:log-group:${local.api_log_group}"
}

data "aws_iam_policy_document" "usage_rollup" {
  # StartQuery and GetQueryResults both take the queried log group as their resource (AWS Service
  # Authorization Reference, CloudWatch Logs), as in the boundary's UsageQuery statement.
  statement {
    sid       = "QueryApiLog"
    actions   = ["logs:StartQuery", "logs:GetQueryResults"]
    resources = [local.api_log_group_arn, "${local.api_log_group_arn}:*"]
  }

  # StopQuery has no resource type, so a log-group ARN would never match it. It cancels a query by
  # its ID and returns no log data; the rollup calls it only on its own query that ran out of time.
  statement {
    sid       = "StopQuery"
    actions   = ["logs:StopQuery"]
    resources = ["*"]
  }

  # Writes USAGE# items and nothing else: never a team, member, token or billing item.
  statement {
    sid       = "UsageItems"
    actions   = ["dynamodb:PutItem"]
    resources = [local.tables.teams.arn]

    condition {
      test     = "ForAllValues:StringLike"
      variable = "dynamodb:LeadingKeys"
      values   = ["USAGE#*"]
    }

    # ForAllValues is true of a request with no partition keys at all; require that it names some.
    condition {
      test     = "Null"
      variable = "dynamodb:LeadingKeys"
      values   = ["false"]
    }
  }
}

module "usage_rollup" {
  source = "./modules/lambda-function"

  name                 = "${local.name}-usage-rollup"
  description          = "Lookout daily usage rollup: the API's request lines into USAGE# items"
  source_dir           = "${var.bundle_root}/usage-rollup"
  timeout              = 300
  memory_size          = 256
  log_retention_days   = var.lambda_log_retention_days
  permissions_boundary = local.workload_boundary_arn
  role_path            = local.workload_role_path
  policy_json          = data.aws_iam_policy_document.usage_rollup.json

  environment = {
    LOOKOUT_TEAMS_TABLE     = aws_dynamodb_table.teams.name
    LOOKOUT_USAGE_LOG_GROUP = local.api_log_group
  }
}

# Shortly after midnight UTC, so the previous day's lines have all arrived.
resource "aws_cloudwatch_event_rule" "usage_rollup" {
  count = var.usage_rollup_enabled ? 1 : 0

  name                = "${local.name}-usage-rollup"
  description         = "Roll the previous UTC day's API request lines up into per-team USAGE# items."
  schedule_expression = "cron(20 0 * * ? *)"
}

resource "aws_cloudwatch_event_target" "usage_rollup" {
  count = var.usage_rollup_enabled ? 1 : 0

  rule = aws_cloudwatch_event_rule.usage_rollup[0].name
  arn  = module.usage_rollup.function_arn
}

resource "aws_lambda_permission" "usage_rollup" {
  count = var.usage_rollup_enabled ? 1 : 0

  statement_id  = "AllowSchedule"
  action        = "lambda:InvokeFunction"
  function_name = module.usage_rollup.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.usage_rollup[0].arn
}

# A run overwrites its day's items, so one retry is safe; a day that still fails raises usage_rollup_errors below
# and can be run again with {"day": "yyyy-mm-dd"} while it is within the log retention.
resource "aws_lambda_function_event_invoke_config" "usage_rollup" {
  function_name          = module.usage_rollup.function_name
  maximum_retry_attempts = 1
}

# A once-a-day job fails at most twice a day (the run and its one retry), so the shared function_errors alarm, which
# needs errors in two consecutive 5-minute periods, can miss it. Any error in an hour raises this one. A truncated
# query, a query that ran out of time and a failed write all throw (src/usage/rollup.ts).
resource "aws_cloudwatch_metric_alarm" "usage_rollup_errors" {
  alarm_name          = "${local.name}-usage-rollup-errors"
  alarm_description   = "The daily usage rollup (${module.usage_rollup.function_name}) failed: no USAGE# items were written for at least one team-day, or a day reached the 10,000-row query limit. Read the function's log for the day and reason, fix, then invoke it with {\"day\": \"yyyy-mm-dd\"} while the day is within the API log retention."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = module.usage_rollup.function_name }
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}
