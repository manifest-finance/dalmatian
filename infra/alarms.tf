# Ops alarms for Lookout itself. They publish to one SNS topic. The ops-notify Lambda
# posts each state change to the #alerts Discord channel once ops_discord_enabled is set (the
# webhook parameter is written by an administrator, docs/self-hosting.md); the
# optional email subscription stays as the path that does not depend on Discord or the notifier.
#
# The topic is unencrypted on purpose: CloudWatch cannot publish to a topic encrypted with
# the AWS-managed aws/sns key, and the alarm payloads carry no secrets.

resource "aws_sns_topic" "ops" {
  name = "${local.name}-ops-alarms"
}

resource "aws_sns_topic_subscription" "ops_email" {
  count     = var.alarm_email == "" ? 0 : 1
  topic_arn = aws_sns_topic.ops.arn
  protocol  = "email"
  endpoint  = var.alarm_email
}

# The notifier's own health: a second topic with the email subscription only. The ops-notify error
# alarm publishes here, never to the topic the notifier handles, so a failing notifier is not asked
# to report its own failure and its recovery notification cannot start another burst of errors.
resource "aws_sns_topic" "ops_notify_health" {
  name = "${local.name}-ops-notify-health"
}

resource "aws_sns_topic_subscription" "ops_notify_health_email" {
  count     = var.alarm_email == "" ? 0 : 1
  topic_arn = aws_sns_topic.ops_notify_health.arn
  protocol  = "email"
  endpoint  = var.alarm_email
}

locals {
  alarm_actions = [aws_sns_topic.ops.arn]

  dlqs = {
    apply    = aws_sqs_queue.apply_dlq
    delivery = aws_sqs_queue.delivery_dlq
  }

  errored_functions = {
    router   = module.router.function_name
    compiler = module.compiler.function_name
    ingest   = module.ingest.function_name
    # A status file the relay cannot read or parse (an engine schema change, say) leaves every
    # team's engine status stale; this says why.
    status-relay = module.status_relay.function_name
    # Crashes and timeouts; handled 5xx answers are the api-5xx alarm below.
    api = module.api.function_name
    # ops-notify and usage-rollup are not here: their alarms are ops_notify_errors (below, on the
    # email-only health topic) and usage_rollup_errors (usage.tf, one failed daily run is enough).
  }
}

# Any message in a DLQ is an alert or a rule change that did not happen.
resource "aws_cloudwatch_metric_alarm" "dlq_depth" {
  for_each = local.dlqs

  alarm_name          = "${local.name}-${each.key}-dlq-not-empty"
  alarm_description   = "Messages are parked in ${each.value.name}: a ${each.key == "apply" ? "rule change did not reach the engine" : "alert was not delivered"}. Inspect, fix, then redrive."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = each.value.name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "function_errors" {
  for_each = local.errored_functions

  alarm_name          = "${local.name}-${each.key}-errors"
  alarm_description   = "The ${each.key} Lambda (${each.value}) reported errors in two consecutive 5-minute periods."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = each.value }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 2
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# The engine refuses the current rules version and the compiler cannot tell which monitor caused it
# (a directory-level load error, or the cap on remembered rejections): every team's changes are held
# back until someone looks (src/compiler/rejections.ts, ATTRIBUTION_FAILED). The compiler logs it on
# each scheduled run while it lasts.
resource "aws_cloudwatch_log_metric_filter" "engine_rejection_unattributed" {
  name           = "${local.name}-engine-rejection-unattributed"
  log_group_name = "/aws/lambda/${module.compiler.function_name}"
  pattern        = "{ $.msg = \"engine rejection not attributed\" }"

  metric_transformation {
    name          = "EngineRejectionUnattributed"
    namespace     = "Lookout/${local.name}"
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "engine_rejection_unattributed" {
  alarm_name          = "${local.name}-engine-rejection-unattributed"
  alarm_description   = "The ${var.engine_network} engine refuses the current rules version and the compiler cannot attribute the error to a monitor: no team's change goes live. Read rules.failing in the engine's status item (ENGINE#${var.engine_network}) and fix or remove the monitor it names."
  namespace           = "Lookout/${local.name}"
  metric_name         = aws_cloudwatch_log_metric_filter.engine_rejection_unattributed.metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# A stored monitor is not in the rules the engine runs, so it sends no alerts (src/compiler/lambda.ts, recordUsage).
# One alarm per cause, because an alarm that is already on says nothing new:
#   monitors-excluded         the compiler cannot use it. Apply should have refused it, so the fault is the service's.
#   monitors-engine-rejected  the engine refused it. Its team has to change it, which can take long.
# Paused monitors, and unclaimed teams stopped at the end of their window, are in neither, so 0 is the normal value.
#
# The gauges are written about once a minute while an engine runs, and on every apply. Each of three 5-minute periods
# in a row must hold a value above 0: a drop shorter than 5 minutes never alarms, and one of 15 minutes always does.
# Maximum, because the compiler tries a refused monitor again after an engine upgrade: the gauge then reads 0 for a
# minute or two, which must not announce a recovery. An alarm clears after one period of zeros. It also clears when
# the compiler reports nothing for long enough; compiler-errors reports that.
locals {
  monitors_left_out = {
    excluded = {
      metric = "MonitorsExcluded"
      text   = "The compiler cannot use at least one stored monitor and has left it out of the rules the ${var.engine_network} engine runs, in each of the last three 5-minute periods: it sends no alerts. Apply should have refused it, so this is a fault in the service, often from a release."
    }
    engine-rejected = {
      metric = "MonitorsEngineRejected"
      text   = "The ${var.engine_network} engine refused at least one monitor that apply accepted, and it has been left out of the rules in each of the last three 5-minute periods: it sends no alerts. Other monitors are not affected. Its team has to change it. If several appear at once, suspect the engine or a release."
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "monitors_left_out" {
  for_each = local.monitors_left_out

  alarm_name          = "${local.name}-monitors-${each.key}"
  alarm_description   = "${each.value.text} While this alarm is on, another such monitor sends no new notification. To find it, use the query in docs/self-hosting.md, \"A monitor left out of the rules\", on /aws/lambda/${module.compiler.function_name}: the log line also holds customer content, so do not read it whole."
  namespace           = local.metric_namespace
  metric_name         = each.value.metric
  dimensions          = { Network = var.engine_network }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 3
  datapoints_to_alarm = 3
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# The engine is the product: no running task means no alerts for any team. Missing data
# counts as breaching, so a stopped service alarms instead of going quiet.
resource "aws_cloudwatch_metric_alarm" "engine_running" {
  count = local.engine_enabled ? 1 : 0

  alarm_name          = "${local.name}-engine-not-running"
  alarm_description   = "The shared ${var.engine_network} engine has had no running task for 5 minutes; no team is being monitored."
  namespace           = "ECS/ContainerInsights"
  metric_name         = "RunningTaskCount"
  dimensions          = { ClusterName = aws_ecs_cluster.main.name, ServiceName = aws_ecs_service.engine[0].name }
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 5
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# An alert the engine matched but could not hand over: the notify script exited non-zero or the
# engine stopped it at its time limit. Nothing upstream of the bus stores the alert, so it is lost.
# The engine writes this line once per failed script run, whatever the reason, after the script has
# ended; a run that delivers on a retry exits zero and writes nothing. The "alert not delivered" text
# is not used: the engine repeats it on several lines of one failure, and a script stopped at the
# limit never prints it. One run can carry several alerts, so the metric counts runs, not alerts.
resource "aws_cloudwatch_log_metric_filter" "alert_undelivered" {
  name           = "${local.name}-alert-undelivered"
  log_group_name = aws_cloudwatch_log_group.engine.name
  pattern        = "\"Error occurred, Some trigger(s) failed\""

  metric_transformation {
    name          = "AlertUndelivered"
    namespace     = local.metric_namespace
    value         = "1"
    default_value = "0"
  }
}

# Missing data does not breach: no log lines means no engine output, which engine-not-running and
# engine-stalled report.
resource "aws_cloudwatch_metric_alarm" "alert_undelivered" {
  alarm_name          = "${local.name}-alert-undelivered"
  alarm_description   = "The engine matched at least one alert in the last 5 minutes that its notify script could not confirm was delivered to the ingest; a team has probably missed it. (If the ingest accepted it but every answer was lost, it arrived.) Search ${aws_cloudwatch_log_group.engine.name} for \"Some trigger(s) failed\": the line gives the reason. Then check the ingest Lambda's errors and throttles, and the API access log for POST /internal/alerts."
  namespace           = local.metric_namespace
  metric_name         = aws_cloudwatch_log_metric_filter.alert_undelivered.metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# --- Alert path and engine alarms ---

# The router's LogOpsAlarm (src/alerts/retry.ts): a malformed envelope or job, or a dead-man
# transition. Its OpsAlarm EMF metric carries an `alarm` dimension per condition, so this counts
# the log line it writes alongside instead, one metric for every condition. Resolutions are not
# counted.
resource "aws_cloudwatch_log_metric_filter" "router_ops_alarm" {
  name           = "${local.name}-router-ops-alarm"
  log_group_name = "/aws/lambda/${module.router.function_name}"
  pattern        = "{ $.msg = \"ops alarm\" && $.resolved IS FALSE }"

  metric_transformation {
    name          = "RouterOpsAlarm"
    namespace     = local.metric_namespace
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "router_ops_alarm" {
  alarm_name          = "${local.name}-router-ops-alarm"
  alarm_description   = "The alert router raised an ops alarm (a malformed envelope or job, or a dead-man transition). Search the router's log for msg \"ops alarm\": the alarm and title fields say which condition."
  namespace           = local.metric_namespace
  metric_name         = aws_cloudwatch_log_metric_filter.router_ops_alarm.metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# The relay's freshness gauges (src/engine/relay.ts, recordGauges). Missing data breaches: the
# relay records nothing when it cannot read the file or does not run, and that is a stall too.
resource "aws_cloudwatch_metric_alarm" "engine_stalled" {
  count = local.engine_enabled ? 1 : 0

  alarm_name          = "${local.name}-engine-stalled"
  alarm_description   = "The ${var.engine_network} engine has processed no block for over 5 minutes, or its status is not being relayed: alerts are not being evaluated. Check the engine task's log and RPC, then the status-relay Lambda's log."
  namespace           = local.metric_namespace
  metric_name         = "EngineLastBlockAgeSeconds"
  dimensions          = { Network = var.engine_network }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 300
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "engine_network_not_watching" {
  count = local.engine_enabled ? 1 : 0

  alarm_name          = "${local.name}-engine-network-not-watching"
  alarm_description   = "The engine reports ${var.engine_network} as not watching for 5 minutes. Read networks.${var.engine_network}.reason in the engine's status item (ENGINE#${var.engine_network}) or GET /v1/teams/{team}/status."
  namespace           = local.metric_namespace
  metric_name         = "EngineNetworkWatching"
  dimensions          = { Network = var.engine_network }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 5
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  # A silent relay is engine-stalled's to report.
  treat_missing_data = "notBreaching"
  alarm_actions      = local.alarm_actions
  ok_actions         = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "api_5xx" {
  alarm_name          = "${local.name}-api-5xx"
  alarm_description   = "The control-plane API answered 5xx at least 3 times in 5 minutes. Read the API Lambda's log for level error, and the access log (/aws/apigateway/${local.name}-api) for the routes."
  namespace           = "AWS/ApiGateway"
  metric_name         = "5xx"
  dimensions          = { ApiId = aws_apigatewayv2_api.control.id }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 3
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "api_latency" {
  alarm_name          = "${local.name}-api-latency"
  alarm_description   = "The control-plane API's p95 latency has been over 3 s for 15 minutes. Check the API Lambda's duration and throttles, and DynamoDB throttling."
  namespace           = "AWS/ApiGateway"
  metric_name         = "Latency"
  dimensions          = { ApiId = aws_apigatewayv2_api.control.id }
  extended_statistic  = "p95"
  period              = 300
  evaluation_periods  = 3
  threshold           = 3000
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# Deliveries waiting longer than the router's backoff explains: the router is failing or throttled
# for everyone, not one team's destination (whose retries are bounded by MAX_JOB_AGE_MS and end in
# a dead letter; delivery-gave-up below says which of those alarm).
resource "aws_cloudwatch_metric_alarm" "delivery_backlog" {
  alarm_name          = "${local.name}-delivery-backlog"
  alarm_description   = "A message has waited over 30 minutes in ${aws_sqs_queue.delivery.name}: alerts are reaching teams late. Check the router's errors, throttles and concurrency."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateAgeOfOldestMessage"
  dimensions          = { QueueName = aws_sqs_queue.delivery.name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1800
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# The webhook answers 500 (and Stripe retries) when it cannot read its signing secret or cannot
# apply an event (src/billing/webhook.ts).
resource "aws_cloudwatch_log_metric_filter" "stripe_webhook_failed" {
  name           = "${local.name}-stripe-webhook-failed"
  log_group_name = "/aws/lambda/${module.api.function_name}"
  pattern        = "{ $.msg = \"stripe webhook failed; stripe will retry\" || $.msg = \"stripe webhook: signing secret unavailable\" }"

  metric_transformation {
    name          = "StripeWebhookFailed"
    namespace     = local.metric_namespace
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "stripe_webhook_failed" {
  alarm_name          = "${local.name}-stripe-webhook-failed"
  alarm_description   = "A Stripe webhook event failed and Stripe will retry it. Search the API log for msg \"stripe webhook failed; stripe will retry\" or \"stripe webhook: signing secret unavailable\"; docs/self-hosting.md has the recovery steps."
  namespace           = local.metric_namespace
  metric_name         = aws_cloudwatch_log_metric_filter.stripe_webhook_failed.metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# Every dead letter, across teams, for the dashboard; not alarmed. Only the
# dead-letter writer's line carries letter_id (src/alerts/lambda.ts, LogDeadLetterQueue), so each
# letter counts once although dispatch.ts logs the same message.
resource "aws_cloudwatch_log_metric_filter" "delivery_dead_lettered_all" {
  name           = "${local.name}-delivery-dead-lettered-all"
  log_group_name = "/aws/lambda/${module.router.function_name}"
  pattern        = "{ $.msg = \"delivery dead-lettered\" && $.letter_id = * }"

  metric_transformation {
    name          = "DeliveryDeadLetteredAll"
    namespace     = local.metric_namespace
    value         = "1"
    default_value = "0"
  }
}

# An alert given up on for a reason the team's own destination does not explain:
# Discord or Slack never took it in 8 attempts or 6 hours, either refused the message itself (400), or the
# channel's secret could not be decrypted. That is Discord or Slack being down, or our egress, payload or
# KMS key, so it can be hitting every team. Left out on purpose: a revoked or deleted Discord or Slack
# webhook (401, 403, 404, 410) and a customer's own webhook server failing, which are one team's
# destination. The text comes from dispatch.ts's own "delivery dead-lettered" line, the only one with
# type and error (LogDeadLetterQueue's has letter_id and last_error instead), so a letter counts once.
# The status is spelled out per method, with a space before any wildcard, because error is text: "* 400*"
# would also match a refusal whose provider code starts with 400 ("discord POST 401 code 40001").
# test/alerts/give-up-filter.test.ts evaluates this pattern. A few 400s are the destination's own fault (a
# Discord forum channel, a truncated Slack URL) and do alarm: the line cannot tell them from a bad payload.
resource "aws_cloudwatch_log_metric_filter" "delivery_gave_up" {
  name           = "${local.name}-delivery-gave-up"
  log_group_name = "/aws/lambda/${module.router.function_name}"
  pattern        = "{ $.msg = \"delivery dead-lettered\" && ($.type = \"discord\" || $.type = \"slack\" || $.error = \"channel secret*\") && ($.reason != \"rejected\" || $.error = \"discord POST 400\" || $.error = \"discord POST 400 *\" || $.error = \"discord PATCH 400\" || $.error = \"discord PATCH 400 *\" || $.error = \"slack 400\" || $.error = \"slack 400 *\") }"

  metric_transformation {
    name          = "DeliveryGaveUp"
    namespace     = local.metric_namespace
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "delivery_gave_up" {
  alarm_name          = "${local.name}-delivery-gave-up"
  alarm_description   = "The router gave up on at least one alert, and the team's own destination does not explain it: Discord or Slack stayed unreachable or refused the message as malformed, or the channel's secret could not be decrypted. The alert was not delivered and other teams may be affected. Search the router's log for msg \"delivery dead-lettered\": the error, team and channel fields say why and whose. Then check Discord's or Slack's status page and the channel-secrets KMS key."
  namespace           = local.metric_namespace
  metric_name         = aws_cloudwatch_log_metric_filter.delivery_gave_up.metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# --- ops-notify: the ops topic into #alerts ---
#
# The webhook URL is a SecureString an administrator writes (infra/account/secrets.tf creates it
# holding "unset"; docs/self-hosting.md). The subscription waits on
# ops_discord_enabled, so CI can deploy the function before the parameter holds a real URL.

locals {
  metric_namespace = "Lookout/${local.name}"

  ops_discord_webhook_parameter = {
    name = "/${local.name}/ops/discord-webhook"
    arn  = "${local.parameter_arn_prefix}/${local.name}/ops/discord-webhook"
  }
}

data "aws_iam_policy_document" "ops_notify" {
  statement {
    sid       = "DiscordWebhook"
    actions   = ["ssm:GetParameter"]
    resources = [local.ops_discord_webhook_parameter.arn]
  }

  # SSM decrypts under the parameter's ARN as encryption context: this parameter only.
  statement {
    sid       = "DiscordWebhookDecrypt"
    actions   = ["kms:Decrypt"]
    resources = [data.aws_kms_key.parameters.arn]

    condition {
      test     = "StringEquals"
      variable = "kms:EncryptionContext:PARAMETER_ARN"
      values   = [local.ops_discord_webhook_parameter.arn]
    }
  }
}

module "ops_notify" {
  source = "./modules/lambda-function"

  name                 = "${local.name}-ops-notify"
  description          = "Lookout ops alarms into the #alerts Discord channel"
  source_dir           = "${var.bundle_root}/ops-notify"
  timeout              = 15
  memory_size          = 128
  log_retention_days   = var.lambda_log_retention_days
  permissions_boundary = local.workload_boundary_arn
  role_path            = local.workload_role_path
  policy_json          = data.aws_iam_policy_document.ops_notify.json

  environment = merge({
    LOOKOUT_OPS_WEBHOOK_PARAMETER = local.ops_discord_webhook_parameter.name
    }, var.ops_dashboard_enabled ? {
    # Each post links the ops dashboard (dashboard.tf).
    LOOKOUT_DASHBOARD_URL = local.dashboard_url
  } : {})
}

resource "aws_sns_topic_subscription" "ops_notify" {
  count = var.ops_discord_enabled ? 1 : 0

  topic_arn = aws_sns_topic.ops.arn
  protocol  = "lambda"
  endpoint  = module.ops_notify.function_arn
}

# Any failed invocation alarms within one 5-minute period: a notifier that drops one alarm has
# already failed at its job, and a two-period alarm could stay quiet through a short outage.
resource "aws_cloudwatch_metric_alarm" "ops_notify_errors" {
  alarm_name          = "${local.name}-ops-notify-errors"
  alarm_description   = "The ops-notify Lambda (${module.ops_notify.function_name}) failed to post an ops alarm to #alerts: Discord refused or did not answer, or ${local.ops_discord_webhook_parameter.name} does not hold a Discord webhook URL. The alarm itself still went to email on the ops topic. Read the function's log for the reason (the URL is never logged)."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = module.ops_notify.function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.ops_notify_health.arn]
  ok_actions          = [aws_sns_topic.ops_notify_health.arn]
}

# One retry, and nothing older than 15 minutes: a transient Discord failure gets a second attempt,
# a post Discord accepted but did not acknowledge is duplicated at most once, and a stale alarm is
# dropped rather than posted late (email already has it).
resource "aws_lambda_function_event_invoke_config" "ops_notify" {
  function_name                = module.ops_notify.function_name
  maximum_retry_attempts       = 1
  maximum_event_age_in_seconds = 900
}

resource "aws_lambda_permission" "ops_notify" {
  count = var.ops_discord_enabled ? 1 : 0

  statement_id  = "AllowOpsTopic"
  action        = "lambda:InvokeFunction"
  function_name = module.ops_notify.function_name
  principal     = "sns.amazonaws.com"
  source_arn    = aws_sns_topic.ops.arn
}
