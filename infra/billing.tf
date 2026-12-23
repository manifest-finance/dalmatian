# The duplicate-cleanup sweeper. A sync that finds a second
# live, paid subscription records a cleanup row (pk BILLING_CLEANUP, src/store/dynamo.ts) that
# cancels the duplicate and refunds its first payment. The webhook resumes the row on events
# about that duplicate; this Lambda resumes every open row once an hour, so a row that no further
# event reaches (a refund Stripe keeps answering with a cached 500) is still carried on, and
# alarms once a row has been open for 24 hours (src/billing/sweeper.ts).
#
# Billing stays off until this is deployed in an environment and
# billing_return_url is set. With no return URL there is no Checkout Session, so no duplicate
# and no row; an empty partition costs one Query an hour, and the Stripe key is not read. With
# billing on, each run also reads the plans' prices from Stripe (below, billing_price_mismatch).
#
# Its role reaches only the BILLING_CLEANUP partition of the teams table, the Stripe API key
# parameter, and the parameters key for that one parameter. infra/account/secrets.tf must name
# the role in the parameters key policy too ("billing_sweeper" in local.key_users), applied by an
# administrator before the sweeper can read the key.

locals {
  billing_cleanup_partition = "BILLING_CLEANUP"

  # Each row's Stripe calls are bounded to 60 s and a row is started only with 75 s left
  # (ROW_BUDGET_MS, START_MARGIN_MS), so 5 minutes resumes at least three rows per run even if
  # every one is slow; rows not reached are taken first by the next run.
  billing_sweeper_timeout = 300
}

data "aws_iam_policy_document" "billing_sweeper" {
  # Read and update cleanup rows, nothing else: resumeCleanup's GetItem and versioned UpdateItem,
  # and openCleanups' Query. No PutItem or DeleteItem: the sweeper never creates or removes a row,
  # and never touches a team, member, token, billing or attempt item.
  statement {
    sid       = "CleanupRows"
    actions   = ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:UpdateItem"]
    resources = [local.tables.teams.arn]

    condition {
      test     = "ForAllValues:StringEquals"
      variable = "dynamodb:LeadingKeys"
      values   = [local.billing_cleanup_partition]
    }

    # ForAllValues is true of a request with no partition keys at all; require that it names some.
    condition {
      test     = "Null"
      variable = "dynamodb:LeadingKeys"
      values   = ["false"]
    }
  }

  statement {
    sid       = "StripeApiKey"
    actions   = ["ssm:GetParameter"]
    resources = [local.stripe_parameters.api_key.arn]
  }

  # SSM decrypts a SecureString under the parameter's ARN as encryption context, so this admits
  # the key's use for the Stripe API key parameter only, not the webhook secret or the data key.
  statement {
    sid       = "StripeApiKeyDecrypt"
    actions   = ["kms:Decrypt"]
    resources = [data.aws_kms_key.parameters.arn]

    condition {
      test     = "StringEquals"
      variable = "kms:EncryptionContext:PARAMETER_ARN"
      values   = [local.stripe_parameters.api_key.arn]
    }
  }
}

module "billing_sweeper" {
  source = "./modules/lambda-function"

  name        = "${local.name}-billing-sweeper"
  description = "Lookout duplicate-cleanup sweeper: resumes open BILLING_CLEANUP rows hourly"
  source_dir  = "${var.bundle_root}/billing-sweeper"
  timeout     = local.billing_sweeper_timeout
  memory_size = 256
  # No reserved concurrency. Two overlapping runs, or a run racing a webhook delivery, are safe:
  # every write is conditional on the row's state and version, and refunds are idempotent under
  # dup-refund-<S>-<n>.
  log_retention_days   = var.lambda_log_retention_days
  permissions_boundary = local.workload_boundary_arn
  role_path            = local.workload_role_path
  policy_json          = data.aws_iam_policy_document.billing_sweeper.json

  environment = merge({
    LOOKOUT_TEAMS_TABLE              = aws_dynamodb_table.teams.name
    LOOKOUT_STRIPE_API_KEY_PARAMETER = local.stripe_parameters.api_key.name
    LOOKOUT_STRIPE_MODE              = var.stripe_mode
    }, var.billing_return_url == null ? {} : {
    # Billing is on, so the sweeper also compares the plans' prices with Stripe's.
    LOOKOUT_BILLING_RETURN_URL = var.billing_return_url
  })
}

resource "aws_cloudwatch_event_rule" "billing_sweeper" {
  name                = "${local.name}-billing-sweeper"
  description         = "Resume every open duplicate cleanup (BILLING_CLEANUP rows) and alarm on any open past 24 hours."
  schedule_expression = "rate(1 hour)"
}

resource "aws_cloudwatch_event_target" "billing_sweeper" {
  rule = aws_cloudwatch_event_rule.billing_sweeper.name
  arn  = module.billing_sweeper.function_arn

  # A missed hour is covered by the next; never queue stale sweeps behind a slow one.
  retry_policy {
    maximum_event_age_in_seconds = 3600
    maximum_retry_attempts       = 0
  }
}

# A failed run is not retried by Lambda either: the next hour's run tries every row again, and the
# error alarm below reports the failure.
resource "aws_lambda_function_event_invoke_config" "billing_sweeper" {
  function_name                = module.billing_sweeper.function_name
  maximum_retry_attempts       = 0
  maximum_event_age_in_seconds = 3600
}

resource "aws_lambda_permission" "billing_sweeper" {
  statement_id  = "AllowSchedule"
  action        = "lambda:InvokeFunction"
  function_name = module.billing_sweeper.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.billing_sweeper.arn
}

# --- Alarms ---

# The sweeper logs OVERDUE_MESSAGE (src/billing/sweeper.ts) for each row still open 24 hours after
# it opened (created_at, or reopened_at for a reopened row), on every run until the row is done.
resource "aws_cloudwatch_log_metric_filter" "billing_cleanup_overdue" {
  name           = "${local.name}-billing-cleanup-overdue"
  log_group_name = "/aws/lambda/${module.billing_sweeper.function_name}"
  pattern        = "{ $.msg = \"billing cleanup open past 24 hours\" }"

  metric_transformation {
    name          = "BillingCleanupOverdue"
    namespace     = "Lookout/${local.name}"
    value         = "1"
    default_value = "0"
  }
}

# Hourly runs put one datapoint in each hour; alarming on any of the last two hours, and clearing
# only after two clean ones, keeps a run that lands late in its hour from flapping the alarm.
resource "aws_cloudwatch_metric_alarm" "billing_cleanup_overdue" {
  alarm_name          = "${local.name}-billing-cleanup-overdue"
  alarm_description   = "A duplicate subscription's cleanup (cancel and refund) has been open for more than 24 hours. Money path: follow docs/self-hosting.md (Duplicate cleanup) to find the row and finish it in Stripe."
  namespace           = "Lookout/${local.name}"
  metric_name         = aws_cloudwatch_log_metric_filter.billing_cleanup_overdue.metric_transformation[0].name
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

# A cleanup whose refunds keep failing stops at MAX_FAILED_REFUNDS (src/billing/cleanup.ts) and
# moves to the terminal needs_operator state, logging NEEDS_OPERATOR_MESSAGE once, from whichever
# Lambda moved it: the API (a refund event or a sync of the duplicate) or the sweeper. Both log
# groups feed one metric; nothing resumes the row again, so this alarm is the only signal.
resource "aws_cloudwatch_log_metric_filter" "billing_cleanup_needs_operator_api" {
  name           = "${local.name}-billing-cleanup-needs-operator-api"
  log_group_name = "/aws/lambda/${module.api.function_name}"
  pattern        = "{ $.msg = \"billing cleanup needs an operator: refunds keep failing\" }"

  metric_transformation {
    name          = "BillingCleanupNeedsOperator"
    namespace     = "Lookout/${local.name}"
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_log_metric_filter" "billing_cleanup_needs_operator_sweeper" {
  name           = "${local.name}-billing-cleanup-needs-operator-sweeper"
  log_group_name = "/aws/lambda/${module.billing_sweeper.function_name}"
  pattern        = "{ $.msg = \"billing cleanup needs an operator: refunds keep failing\" }"

  metric_transformation {
    name          = "BillingCleanupNeedsOperator"
    namespace     = "Lookout/${local.name}"
    value         = "1"
    default_value = "0"
  }
}

# The line is logged once per row, on entry. Alarming on any of the last two hours keeps the page
# up long enough to be seen; the row itself stays needs_operator as the record.
resource "aws_cloudwatch_metric_alarm" "billing_cleanup_needs_operator" {
  alarm_name          = "${local.name}-billing-cleanup-needs-operator"
  alarm_description   = "A duplicate subscription's cleanup stopped refunding: its refunds failed or were canceled three times (MAX_FAILED_REFUNDS), and it will not be retried. Money path: follow docs/self-hosting.md (Duplicate cleanup) to refund the customer by another route."
  namespace           = "Lookout/${local.name}"
  metric_name         = aws_cloudwatch_log_metric_filter.billing_cleanup_needs_operator_sweeper.metric_transformation[0].name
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

# The public GET /plans states prices from src/domain/plans.ts and never asks Stripe. Whoever does
# read a price from Stripe compares the two and logs PRICE_MISMATCH_MESSAGE (src/billing/catalogue.ts):
# the sweeper on every run, and the API when it lists the plans or starts an upgrade. A sweeper run
# that cannot read the price logs PRICE_CHECK_FAILED_MESSAGE (src/billing/sweeper.ts) and still
# succeeds: its refunds and cancels do not depend on the price.
resource "aws_cloudwatch_log_metric_filter" "billing_price_mismatch" {
  for_each = {
    api     = module.api.function_name
    sweeper = module.billing_sweeper.function_name
  }

  name           = "${local.name}-billing-price-mismatch-${each.key}"
  log_group_name = "/aws/lambda/${each.value}"
  pattern        = "{ $.msg = \"plan price in Stripe is not the one GET /plans states\" || $.msg = \"plan price check failed\" }"

  metric_transformation {
    name          = "BillingPriceMismatch"
    namespace     = "Lookout/${local.name}"
    value         = "1"
    default_value = "0"
  }
}

# Two of the last three hours: one failed read (Stripe or SSM throttling) stays quiet, and a price
# that differs, or that keeps failing to be read, does not. The sweeper repeats the line every hour.
resource "aws_cloudwatch_metric_alarm" "billing_price_mismatch" {
  alarm_name          = "${local.name}-billing-price-mismatch"
  alarm_description   = "The price GET /plans shows everyone is not the price Stripe charges, or Stripe has no active price for the plan, or the hourly comparison keeps failing. The log line says which. Follow docs/self-hosting.md (A price that differs from Stripe) to correct the wrong one."
  namespace           = "Lookout/${local.name}"
  metric_name         = aws_cloudwatch_log_metric_filter.billing_price_mismatch["sweeper"].metric_transformation[0].name
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 3
  datapoints_to_alarm = 2
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# A run that fails (the rows cannot be listed, or a key or grant is wrong, which no retry cures)
# would otherwise surface only 24 hours later through the overdue alarm, and not at all for rows it
# cannot list. The five-minute function_errors alarm in alarms.tf needs two consecutive failing
# periods, which an hourly function never has, so this one looks at whole hours.
resource "aws_cloudwatch_metric_alarm" "billing_sweeper_errors" {
  alarm_name          = "${local.name}-billing-sweeper-errors"
  alarm_description   = "The duplicate-cleanup sweeper (${module.billing_sweeper.function_name}) failed a run: open cleanups may not be resumed or alarmed on. Its log says which rows and why; docs/self-hosting.md."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = module.billing_sweeper.function_name }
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
