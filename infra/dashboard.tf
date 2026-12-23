# The ops dashboard, lookout-<env>-ops, and the Container Insights performance log group that
# ECS created with 1 day's retention, brought under OpenTofu.
#
# Both need deploy-role grants in infra/account/deploy.tf (cloudwatch:PutDashboard on dashboard/lookout-<env>-*, and
# logs on /aws/ecs/containerinsights/lookout-<env>/performance), which an administrator applies. Until then ops_dashboard_enabled
# and container_insights_retention_managed stay false and neither is planned. They are separate because the mock
# provider in infra/tests cannot plan an import, so only the dashboard can be tested with its flag on.
#
# The alarm row lists the stack's alarms from local.ops_alarm_names; infra/tests/stack.tftest.hcl checks the list
# against its own copy. Not on it yet: alert-undelivered (alarms.tf).

locals {
  dashboard_name = "${local.name}-ops"
  dashboard_url  = "https://${var.aws_region}.console.aws.amazon.com/cloudwatch/home?region=${var.aws_region}#dashboards/dashboard/${local.dashboard_name}"

  ops_alarm_names = concat(
    [for a in values(aws_cloudwatch_metric_alarm.dlq_depth) : a.alarm_name],
    [for a in values(aws_cloudwatch_metric_alarm.function_errors) : a.alarm_name],
    [for a in values(aws_cloudwatch_metric_alarm.monitors_left_out) : a.alarm_name],
    aws_cloudwatch_metric_alarm.engine_running[*].alarm_name,
    aws_cloudwatch_metric_alarm.engine_stalled[*].alarm_name,
    aws_cloudwatch_metric_alarm.engine_network_not_watching[*].alarm_name,
    [
      aws_cloudwatch_metric_alarm.engine_rejection_unattributed.alarm_name,
      aws_cloudwatch_metric_alarm.router_ops_alarm.alarm_name,
      aws_cloudwatch_metric_alarm.api_5xx.alarm_name,
      aws_cloudwatch_metric_alarm.api_latency.alarm_name,
      aws_cloudwatch_metric_alarm.delivery_backlog.alarm_name,
      aws_cloudwatch_metric_alarm.delivery_gave_up.alarm_name,
      aws_cloudwatch_metric_alarm.stripe_webhook_failed.alarm_name,
      aws_cloudwatch_metric_alarm.billing_cleanup_overdue.alarm_name,
      aws_cloudwatch_metric_alarm.billing_cleanup_needs_operator.alarm_name,
      aws_cloudwatch_metric_alarm.billing_price_mismatch.alarm_name,
      aws_cloudwatch_metric_alarm.billing_sweeper_errors.alarm_name,
      aws_cloudwatch_metric_alarm.signup_sweeper_errors.alarm_name,
      aws_cloudwatch_metric_alarm.feedback_not_sent.alarm_name,
      aws_cloudwatch_metric_alarm.ops_notify_errors.alarm_name,
      aws_cloudwatch_metric_alarm.usage_rollup_errors.alarm_name,
    ],
  )
  ops_alarm_arns = [for n in local.ops_alarm_names : "arn:${local.partition}:cloudwatch:${var.aws_region}:${local.account_id}:alarm:${n}"]

  container_insights_log_group = "/aws/ecs/containerinsights/${aws_ecs_cluster.main.name}/performance"

  ns     = local.metric_namespace
  region = var.aws_region
  fn     = { for k, v in local.errored_functions : k => v }
  api_id = aws_apigatewayv2_api.control.id
  engine_dims = local.engine_enabled ? {
    ClusterName = aws_ecs_cluster.main.name
    ServiceName = aws_ecs_service.engine[0].name
  } : null

  # One widget is 8 of the 24 columns wide and 6 rows high; a row of the dashboard holds three.
  metric_widget = { type = "metric", width = 8, height = 6 }

  dashboard_rows = [
    # 1. Alarms
    [
      {
        type       = "alarm", width = 24, height = 4
        properties = { title = "Alarms", alarms = local.ops_alarm_arns, sortBy = "stateUpdatedTimestamp" }
      },
    ],
    # 2. Engine
    concat(
      local.engine_dims == null ? [] : [
        merge(local.metric_widget, { properties = {
          title = "Engine: running tasks, CPU and memory", region = local.region, stat = "Average", period = 60
          metrics = [
            ["ECS/ContainerInsights", "RunningTaskCount", "ClusterName", local.engine_dims.ClusterName, "ServiceName", local.engine_dims.ServiceName, { stat = "Minimum" }],
            [".", "CpuUtilized", ".", ".", ".", ".", { yAxis = "right" }],
            [".", "MemoryUtilized", ".", ".", ".", ".", { yAxis = "right" }],
          ]
        } }),
      ],
      [
        merge(local.metric_widget, { properties = {
          title = "Engine: block and status age (s)", region = local.region, stat = "Maximum", period = 60
          metrics = [
            [local.ns, "EngineLastBlockAgeSeconds", "Network", var.engine_network],
            [".", "EngineStatusAgeSeconds", ".", "."],
          ]
          annotations = { horizontal = [{ label = "engine-stalled", value = 300 }] }
        } }),
        merge(local.metric_widget, { properties = {
          title = "Engine: watching, monitors compiled and left out", region = local.region, stat = "Maximum", period = 300
          metrics = [
            [local.ns, "EngineNetworkWatching", "Network", var.engine_network],
            [".", "MonitorsEnabled", ".", ".", { yAxis = "right" }],
            [".", "MonitorsExcluded", ".", ".", { yAxis = "right" }],
            [".", "MonitorsEngineRejected", ".", ".", { yAxis = "right" }],
          ]
        } }),
      ],
    ),
    # 3. API
    [
      merge(local.metric_widget, { properties = {
        title = "API: requests, 4xx and 5xx", region = local.region, stat = "Sum", period = 300
        metrics = [
          ["AWS/ApiGateway", "Count", "ApiId", local.api_id],
          [".", "4xx", ".", "."],
          [".", "5xx", ".", "."],
        ]
      } }),
      merge(local.metric_widget, { properties = {
        title = "API: latency (ms)", region = local.region, period = 300
        metrics = [
          ["AWS/ApiGateway", "Latency", "ApiId", local.api_id, { stat = "p50" }],
          ["...", { stat = "p95" }],
          ["...", { stat = "p99" }],
        ]
        annotations = { horizontal = [{ label = "api-latency (p95)", value = 3000 }] }
      } }),
      # The HTTP API's access log names every API call $default, so routes come from the API's own request line.
      # Two rankings, so a slow route without errors is not cut by the limit behind routes that fail.
      {
        type = "log", width = 8, height = 6
        properties = {
          title   = "API: top routes by 5xx", region = local.region, view = "table"
          query   = "SOURCE '${local.api_log_group}' | filter msg = \"request\" | stats sum(status >= 500) as errors_5xx, pct(ms, 95) as p95_ms, count(*) as requests by method, route | sort errors_5xx desc, p95_ms desc | limit 20"
          stacked = false
        }
      },
    ],
    # 3b. API latency ranking
    [
      {
        type = "log", width = 12, height = 6
        properties = {
          title   = "API: top routes by p95", region = local.region, view = "table"
          query   = "SOURCE '${local.api_log_group}' | filter msg = \"request\" | stats pct(ms, 95) as p95_ms, count(*) as requests, sum(status >= 500) as errors_5xx by method, route | sort p95_ms desc, requests desc | limit 20"
          stacked = false
        }
      },
    ],
    # 4. Control plane
    [
      merge(local.metric_widget, { properties = {
        title = "Compiler: invocations, errors, duration", region = local.region, stat = "Sum", period = 300
        metrics = [
          ["AWS/Lambda", "Invocations", "FunctionName", local.fn.compiler],
          [".", "Errors", ".", "."],
          [".", "Duration", ".", ".", { stat = "p95", yAxis = "right" }],
        ]
      } }),
      merge(local.metric_widget, { properties = {
        title = "Apply queue and DLQ", region = local.region, stat = "Maximum", period = 300
        metrics = [
          ["AWS/SQS", "ApproximateNumberOfMessagesVisible", "QueueName", aws_sqs_queue.apply.name],
          ["...", aws_sqs_queue.apply_dlq.name],
        ]
      } }),
      merge(local.metric_widget, { properties = {
        title   = "Unattributed engine rejections", region = local.region, stat = "Sum", period = 300
        metrics = [[local.ns, "EngineRejectionUnattributed"]]
      } }),
    ],
    # 5. Alert path
    [
      merge(local.metric_widget, { properties = {
        title = "Ingest and router: invocations and errors", region = local.region, stat = "Sum", period = 300
        metrics = [
          ["AWS/Lambda", "Invocations", "FunctionName", local.fn.ingest],
          [".", "Errors", ".", "."],
          [".", "Invocations", ".", local.fn.router],
          [".", "Errors", ".", "."],
        ]
      } }),
      merge(local.metric_widget, { properties = {
        title = "Deliveries by channel type, retries and dead letters", region = local.region, period = 300
        metrics = [
          [{ expression = "SEARCH('{Lookout/AlertPath,type} MetricName=\"Delivered\"', 'Sum', 300)", id = "delivered", label = "" }],
          [{ expression = "SEARCH('{Lookout/AlertPath,type} MetricName=\"DeliveryRetry\"', 'Sum', 300)", id = "retry", label = "" }],
          [local.ns, "DeliveryDeadLetteredAll", { stat = "Sum", id = "dead" }],
        ]
      } }),
      merge(local.metric_widget, { properties = {
        title = "Delivery queue age (s) and DLQ", region = local.region, stat = "Maximum", period = 300
        metrics = [
          ["AWS/SQS", "ApproximateAgeOfOldestMessage", "QueueName", aws_sqs_queue.delivery.name],
          [".", "ApproximateNumberOfMessagesVisible", ".", aws_sqs_queue.delivery_dlq.name, { yAxis = "right" }],
        ]
      } }),
    ],
    # 6. Billing
    [
      merge(local.metric_widget, { properties = {
        title   = "Stripe webhook failures", region = local.region, stat = "Sum", period = 300
        metrics = [[local.ns, "StripeWebhookFailed"]]
      } }),
      merge(local.metric_widget, { properties = {
        title = "Billing sweeper: runs, errors, overdue cleanups", region = local.region, stat = "Sum", period = 3600
        metrics = [
          ["AWS/Lambda", "Invocations", "FunctionName", module.billing_sweeper.function_name],
          [".", "Errors", ".", "."],
          [local.ns, "BillingCleanupOverdue"],
        ]
      } }),
      {
        type = "log", width = 8, height = 6
        properties = {
          title = "Stripe webhook outcomes (API log)", region = local.region, view = "table", stacked = false
          query = "SOURCE '${local.api_log_group}' | filter msg like /^stripe webhook/ or msg like /^billing sync/ | stats count(*) as n by msg | sort n desc"
        }
      },
    ],
    # 7. Usage
    [
      merge(local.metric_widget, { properties = {
        title = "Teams and monitors", region = local.region, stat = "Maximum", period = 3600
        metrics = [
          [local.ns, "Teams"],
          [".", "TeamsWithMonitors"],
          [".", "MonitorsEnabled", "Network", var.engine_network],
        ]
      } }),
      merge(local.metric_widget, { properties = {
        title   = "Alerts delivered per day", region = local.region, period = 86400, view = "bar"
        metrics = [[{ expression = "SUM(SEARCH('{Lookout/AlertPath,type} MetricName=\"Delivered\"', 'Sum', 86400))", id = "delivered", label = "Delivered" }]]
      } }),
      merge(local.metric_widget, { properties = {
        title   = "API requests by client", region = local.region, period = 3600
        metrics = [[{ expression = "SEARCH('{${local.ns},Client,Route,StatusClass} MetricName=\"ApiRequests\"', 'Sum', 3600)", id = "byclient", label = "" }]]
      } }),
    ],
    [
      merge(local.metric_widget, { properties = {
        title   = "CLI commands, skills and MCP tools per day", region = local.region, period = 86400, view = "bar", stacked = true
        metrics = [[{ expression = "SEARCH('{${local.ns},Client,Command,Skill} MetricName=\"ClientCommands\"', 'Sum', 86400)", id = "commands", label = "" }]]
      } }),
      {
        type = "log", width = 16, height = 6
        properties = {
          title = "Commands per team (selected range)", region = local.region, view = "table", stacked = false
          query = "SOURCE '${local.api_log_group}' | filter msg = \"request\" and ispresent(team) | stats count(*) as requests by team, client, command, skill | sort requests desc | limit 100"
        }
      },
    ],
  ]

  # Lays each row's widgets left to right, rows top to bottom.
  dashboard_widgets = flatten([
    for r, row in local.dashboard_rows : [
      for i, w in row : merge(w, {
        x = sum(concat([0], [for j in range(i) : row[j].width]))
        y = sum(concat([0], [for k in range(r) : max([for w2 in local.dashboard_rows[k] : w2.height]...)]))
      })
    ]
  ])
}

resource "aws_cloudwatch_dashboard" "ops" {
  count = var.ops_dashboard_enabled ? 1 : 0

  dashboard_name = local.dashboard_name
  dashboard_body = jsonencode({ widgets = local.dashboard_widgets })
}

# ECS created this group itself, with 1 day's retention, when Container Insights was turned on (engine.tf).
#
# Turning container_insights_retention_managed on imports the existing group and changes only its retention, in
# place. Preflight (read-only): `aws logs describe-log-groups --log-group-name-prefix <name>` lists the group, and
# the plan shows one import and one in-place update, no create or destroy. If the group does not exist (Container
# Insights off, or the cluster not yet created), the import fails the plan and nothing changes.
#
# Rollback: turning the flag off removes the group from state only. skip_destroy keeps the group and its logs in
# AWS, at the retention last applied; ECS keeps writing to it. Set the retention back by hand if that is wanted.
import {
  for_each = var.container_insights_retention_managed ? toset([local.container_insights_log_group]) : toset([])
  to       = aws_cloudwatch_log_group.container_insights[0]
  id       = each.value
}

resource "aws_cloudwatch_log_group" "container_insights" {
  count = var.container_insights_retention_managed ? 1 : 0

  name              = local.container_insights_log_group
  retention_in_days = var.lambda_log_retention_days
  # ECS owns this group: OpenTofu never deletes it, also not when the flag is turned off or the stack destroyed.
  skip_destroy = true
}
