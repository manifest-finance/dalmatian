# The sweep of unclaimed teams past delete_at (src/signup/sweeper.ts). A team opened without a
# login stops answering and stops compiling on its own at claim_by and delete_at; this Lambda
# removes the records of the ones past delete_at once an hour, and of the ones that never applied
# a monitor 24 hours after sign-up (their monitors through the same apply the API runs, then the
# team as a person's delete leaves it), which frees their slots in the total cap
# (LOOKOUT_MAX_UNCLAIMED_TEAMS), then their alerts and tokens.
#
# Its role has exactly the actions the sweep's calls need. On the teams table:
#   dueUnclaimed, pendingRemovals     Scan
#   functionsIndexed, teamItem        GetItem
#   sharedFunctions, listTokens       BatchGetItem
#   removeTeamItems, listTokens       Query
#   removalDone                       UpdateItem
#   applyMonitors                     UpdateItem; with shared entries TransactWriteItems with
#                                     Update, ConditionCheck (ConditionCheckItem) and Put (PutItem)
#   removeUnclaimedTeam               TransactWriteItems with Update; BatchWriteItem of deletes (DeleteItem)
#   revokeToken                       TransactWriteItems with Update and Delete (DeleteItem)
# On the alerts table, only in the partitions of slugs shaped like the ones sign-up makes, a- and 32
# characters (its alerts, and last#<slug> with the dates of its latest ones):
#   deleteAll                         Query; BatchWriteItem of deletes
# A claimed team keeps its slug, so the policy cannot tell it from an unclaimed one. The code does:
# the sweep deletes only the alerts of teams it has itself removed, under the condition that they
# were still unclaimed.
# Scan is here and not on the API role: dueUnclaimed looks for the due teams across the table,
# which the API never does. infra/tests/stack.tftest.hcl pins this exact set.

locals {
  # 25 teams a run, each a handful of DynamoDB calls, then their alerts for as long as the time lasts
  # (STOP_BEFORE_MS in src/signup/sweeper.ts); a backlog of either is worked off over the next hours.
  signup_sweeper_timeout = 120

  # UNCLAIMED_SLUG in src/domain/unclaimed.ts, as far as an IAM pattern can say it: ? is any one character.
  unclaimed_slugs = "a-????????????????????????????????"
}

data "aws_iam_policy_document" "signup_sweeper" {
  statement {
    sid = "UnclaimedTeams"
    actions = [
      "dynamodb:Scan",
      "dynamodb:GetItem",
      "dynamodb:BatchGetItem",
      "dynamodb:Query",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:DeleteItem",
      "dynamodb:TransactWriteItems",
      "dynamodb:ConditionCheckItem",
      "dynamodb:BatchWriteItem",
    ]
    resources = [local.tables.teams.arn]
  }

  statement {
    sid       = "UnclaimedAlerts"
    actions   = ["dynamodb:Query", "dynamodb:BatchWriteItem"]
    resources = [local.tables.alerts.arn]

    condition {
      test     = "ForAllValues:StringLike"
      variable = "dynamodb:LeadingKeys"
      values   = [local.unclaimed_slugs, "last#${local.unclaimed_slugs}"]
    }

    # ForAllValues is true of a request with no partition keys at all; require that it names some.
    condition {
      test     = "Null"
      variable = "dynamodb:LeadingKeys"
      values   = ["false"]
    }
  }
}

module "signup_sweeper" {
  source = "./modules/lambda-function"

  name        = "${local.name}-signup-sweeper"
  description = "Lookout sweep of unclaimed teams: removes those past delete_at hourly"
  source_dir  = "${var.bundle_root}/signup-sweeper"
  timeout     = local.signup_sweeper_timeout
  memory_size = 256
  # No reserved concurrency. Two overlapping runs are safe: every write is
  # conditional on the team's revision and plan, so the loser sees a conflict and leaves the team
  # to the next run.
  log_retention_days   = var.lambda_log_retention_days
  permissions_boundary = local.workload_boundary_arn
  role_path            = local.workload_role_path
  policy_json          = data.aws_iam_policy_document.signup_sweeper.json

  environment = {
    LOOKOUT_TEAMS_TABLE  = aws_dynamodb_table.teams.name
    LOOKOUT_ALERTS_TABLE = aws_dynamodb_table.alerts.name
  }
}

resource "aws_cloudwatch_event_rule" "signup_sweeper" {
  name                = "${local.name}-signup-sweeper"
  description         = "Remove unclaimed teams past delete_at."
  schedule_expression = "rate(1 hour)"
}

resource "aws_cloudwatch_event_target" "signup_sweeper" {
  rule = aws_cloudwatch_event_rule.signup_sweeper.name
  arn  = module.signup_sweeper.function_arn

  # A missed hour is covered by the next; never queue stale sweeps behind a slow one.
  retry_policy {
    maximum_event_age_in_seconds = 3600
    maximum_retry_attempts       = 0
  }
}

# A failed run is not retried by Lambda either: the next hour's run tries every due team again.
resource "aws_lambda_function_event_invoke_config" "signup_sweeper" {
  function_name                = module.signup_sweeper.function_name
  maximum_retry_attempts       = 0
  maximum_event_age_in_seconds = 3600
}

resource "aws_lambda_permission" "signup_sweeper" {
  statement_id  = "AllowSchedule"
  action        = "lambda:InvokeFunction"
  function_name = module.signup_sweeper.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.signup_sweeper.arn
}

# The sweeper tries every due team, logs the slug of each that fails, then throws, so a run in
# which any team failed (or the due teams could not be listed) counts as an error here. The
# five-minute function_errors alarm in alarms.tf needs two consecutive failing periods, which an
# hourly function never has, so this one looks at whole hours.
resource "aws_cloudwatch_metric_alarm" "signup_sweeper_errors" {
  alarm_name          = "${local.name}-signup-sweeper-errors"
  alarm_description   = "The unclaimed-team sweeper (${module.signup_sweeper.function_name}) failed a run: an expired team may keep its records, its alerts and its slot in the sign-up cap. Its log names the teams and why."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = module.signup_sweeper.function_name }
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 2
  datapoints_to_alarm = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}
