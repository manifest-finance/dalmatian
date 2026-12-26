# The control plane's Lambdas; the engine status relay is in status.tf, the billing sweeper in billing.tf, the signup sweeper in signup.tf, the ops notifier in alarms.tf and the usage rollup in usage.tf. Each deploys the esbuild bundle in <bundle_root>/<function>/index.mjs:
#   api       npm run build -> dist/lambda   (scripts/build.ts)
#   compiler  dist/compiler                  (rule compiler)
#   router    dist/router                    (alert path)
#   ingest    dist/ingest                    (alert ingest, POST /internal/alerts)
#   status-relay dist/status-relay           (engine status relay, status.tf)
#   billing-sweeper dist/billing-sweeper     (duplicate-cleanup sweeper, billing.tf)
#   signup-sweeper dist/signup-sweeper       (expired unclaimed teams, signup.tf)
#   ops-notify dist/ops-notify               (ops alarms into Discord, alarms.tf)
#   usage-rollup dist/usage-rollup           (daily usage rollup, usage.tf)
# infra/scripts/bundles.sh copies them into bundle_root, writing a placeholder that fails
# loudly for any bundle that does not exist yet.

locals {
  function_timeouts = {
    api      = 29 # the HTTP API integration limit is 30s
    compiler = 120
    router   = 30
    # Inside the notify script's 5s wait (lookout_notify.py, deliver), so a slow publish is
    # reported as a failure by the gateway, never after the script has given up on a success.
    ingest = 4
  }

  table_env = {
    LOOKOUT_TEAMS_TABLE      = aws_dynamodb_table.teams.name
    LOOKOUT_PLANS_TABLE      = aws_dynamodb_table.plans.name
    LOOKOUT_ALERTS_TABLE     = aws_dynamodb_table.alerts.name
    LOOKOUT_DELIVERIES_TABLE = aws_dynamodb_table.deliveries.name
  }

  # src/config.ts treats an unset variable and an empty one alike for these; empty ones are
  # dropped so the Lambda console shows only what is configured.
  auth_env = { for k, v in {
    LOOKOUT_WORKOS_CLIENT_ID                    = var.auth.workos_client_id
    LOOKOUT_WORKOS_API_URL                      = var.auth.workos_api_url
    LOOKOUT_JWT_ISSUER                          = var.auth.jwt_issuer
    LOOKOUT_JWKS_URL                            = var.auth.jwks_url
    LOOKOUT_JWT_AUDIENCE                        = var.auth.jwt_audience
    LOOKOUT_JWT_CLIENT_ID                       = var.auth.jwt_client_id
    LOOKOUT_JWT_ORG_CLAIM                       = var.auth.jwt_org_claim
    LOOKOUT_JWT_EMAIL_CLAIM                     = var.auth.jwt_email_claim
    LOOKOUT_OAUTH_DEVICE_AUTHORIZATION_ENDPOINT = var.auth.oauth_device_authorization_ep
    LOOKOUT_OAUTH_TOKEN_ENDPOINT                = var.auth.oauth_token_endpoint
    LOOKOUT_OAUTH_CLIENT_ID                     = var.auth.oauth_client_id
  } : k => v if v != "" }

  # What src/config.ts needs to start, mirrored so a plan fails instead of the first request.
  # WorkOS supplies every field; otherwise each must be given explicitly.
  auth_complete = var.auth.workos_client_id != "" || (
    var.auth.jwt_issuer != "" && var.auth.jwks_url != "" &&
    (var.auth.jwt_audience != "" || var.auth.jwt_client_id != "") &&
    var.auth.oauth_device_authorization_ep != "" && var.auth.oauth_token_endpoint != ""
  )

  # The shape src/config.ts and src/auth/jwt.ts check at cold start, so a typo fails the plan:
  # workosDefaults() rejects a client id that is not client_<alphanumerics>, and the verifier
  # parses the JWKS URL while the app is built. Every URL setting must be an absolute https
  # URL with no query or fragment (the endpoints are published in the discovery document, and
  # an issuer must match the token's iss exactly).
  auth_urls = {
    workos_api_url                = var.auth.workos_api_url
    jwt_issuer                    = var.auth.jwt_issuer
    jwks_url                      = var.auth.jwks_url
    oauth_device_authorization_ep = var.auth.oauth_device_authorization_ep
    oauth_token_endpoint          = var.auth.oauth_token_endpoint
  }

  # https://host[:port][/path]: a DNS name or dotted-quad IPv4 host, a port of at most 65535,
  # no query or fragment. WHATWG URL parsing (Node's URL) treats a host whose last label is a
  # number as IPv4 and rejects it unless it is a valid address, so such hosts must be a valid
  # dotted quad here (stricter than Node, which also takes shorthand and octal forms).
  auth_url_host = { for k, v in local.auth_urls : k => try(regex("^https://([^/:?#]*)", v)[0], "") }
  auth_url_ok = { for k, v in local.auth_urls : k => (
    can(regex("^https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:(6553[0-5]|655[0-2][0-9]|65[0-4][0-9]{2}|6[0-4][0-9]{3}|[1-5][0-9]{4}|[0-9]{1,4}))?(/[^[:space:]?#]*)?$", v)) &&
    (
      !can(regex("(^|\\.)([0-9]+|0[xX][0-9A-Fa-f]*)$", local.auth_url_host[k])) ||
      can(regex("^((25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\\.){3}(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])$", local.auth_url_host[k]))
    )
  ) }

  auth_malformed = concat(
    [for v in [var.auth.workos_client_id] : "workos_client_id" if v != "" && !can(regex("^client_[0-9A-Za-z]+$", v))],
    # src/config.ts refuses a client id that is not printable ASCII without whitespace.
    [for v in [var.auth.oauth_client_id] : "oauth_client_id" if v != "" && !can(regex("^[!-~]+$", v))],
    [for k, v in local.auth_urls : k if v != "" && !local.auth_url_ok[k]],
  )
}

# v1 runs one compiler, which consumes only var.engine_network's messages from the shared apply
# queue and acknowledges every other network's (src/compiler/lambda.ts). An API that accepted a
# second network would store and "apply" monitors that no snapshot ever carries, so the
# accepted networks must be exactly the one the engine and compiler run. Serving more needs a
# compiler and engine per network, with each network's messages routed to its own consumer.
#
# The comparison has to hold after each side parses its value: the API splits LOOKOUT_NETWORKS
# on commas and trims each entry (src/config.ts), while the compiler matches LOOKOUT_NETWORK as
# given. So the network must be a canonical identifier (no comma, no whitespace), which both
# sides read the same way.
#
# It must also fit the alert envelope the engine's notify script emits, or the router rejects
# every alert (schema/lookout.alert.v1.json, src/compiler/scripts/lookout_notify.py): `network`
# is the name itself, ^[a-z0-9][a-z0-9_]{0,63}$ (no "-"), and `source` is "engine." plus the name
# with "_" as "-", ^[a-z0-9][a-z0-9.-]{0,62}$, which leaves 56 characters for the name. Both
# hold exactly for lowercase letters, digits and "_", starting with a letter or digit, at most 56.
locals {
  network_id_pattern = "^[a-z0-9][a-z0-9_]{0,55}$"
}

resource "terraform_data" "network_guard" {
  lifecycle {
    precondition {
      condition     = can(regex(local.network_id_pattern, var.engine_network))
      error_message = "var.engine_network for ${var.environment} must be one network identifier matching ${local.network_id_pattern}: lowercase letters, digits and \"_\", at most 56 characters, no comma, whitespace or \"-\" (the alert envelope's network and source patterns allow nothing else). Got ${jsonencode(var.engine_network)}."
    }

    precondition {
      condition     = length(var.networks) == 1 && try(var.networks[0], "") == var.engine_network
      error_message = "var.networks for ${var.environment} must be exactly [${jsonencode(var.engine_network)}] (var.engine_network): one compiler and engine serve one network, and the API must not accept monitors for a network nothing compiles. Got ${jsonencode(var.networks)}."
    }
  }
}

resource "terraform_data" "auth_guard" {
  lifecycle {
    precondition {
      condition     = local.auth_complete
      error_message = "var.auth is incomplete for ${var.environment}: set workos_client_id, or jwt_issuer, jwks_url, jwt_audience or jwt_client_id, and both OAuth endpoints. The API refuses to start without them."
    }

    precondition {
      condition     = length(local.auth_malformed) == 0
      error_message = "var.auth for ${var.environment} has malformed values: ${join(", ", local.auth_malformed)}. workos_client_id must look like client_<id>; oauth_client_id must be printable ASCII with no whitespace; URLs must be absolute https URLs with no query or fragment. The API refuses to start with them."
    }

    precondition {
      condition     = var.mcp_authkit_domain == null || var.auth.workos_client_id != ""
      error_message = "var.mcp_authkit_domain for ${var.environment} needs var.auth.workos_client_id. The API refuses to start without it."
    }
  }
}

# --- API (control plane) ---

data "aws_iam_policy_document" "api" {
  statement {
    sid = "Store"
    actions = [
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:DeleteItem",
      "dynamodb:Query",
      "dynamodb:BatchGetItem",
      "dynamodb:BatchWriteItem",
      "dynamodb:TransactWriteItems",
      "dynamodb:ConditionCheckItem",
    ]
    resources = flatten([local.table_arns.teams, local.table_arns.plans, local.table_arns.alerts])
  }

  statement {
    sid       = "ApplyQueue"
    actions   = ["sqs:SendMessage"]
    resources = [aws_sqs_queue.apply.arn]
  }

  statement {
    sid       = "ChannelSecrets"
    actions   = ["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey"]
    resources = [data.aws_kms_key.channel_secrets.arn]
  }

  statement {
    sid       = "DataKeyParameter"
    actions   = ["ssm:GetParameter"]
    resources = [local.api_secret_key_parameter.arn]
  }

  # The restricted Stripe key and the webhook signing secret, on the same parameters
  # key as the data key, so DataKeyDecrypt covers them.
  statement {
    sid       = "StripeParameters"
    actions   = ["ssm:GetParameter"]
    resources = [for p in values(local.stripe_parameters) : p.arn]
  }

  # The WorkOS API key DELETE /v1/me deletes the user with, under the same parameters key.
  statement {
    sid       = "WorkosParameter"
    actions   = ["ssm:GetParameter"]
    resources = [local.workos_api_key_parameter.arn]
  }

  statement {
    sid       = "DataKeyDecrypt"
    actions   = ["kms:Decrypt"]
    resources = [data.aws_kms_key.parameters.arn]
  }

  # POST /feedback publishes each stored submission (feedback.tf).
  statement {
    sid       = "FeedbackTopic"
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.feedback.arn]
  }
}

module "api" {
  source = "./modules/lambda-function"

  name                 = "${local.name}-api"
  description          = "Lookout control plane (api/openapi.yaml)"
  source_dir           = "${var.bundle_root}/api"
  timeout              = local.function_timeouts.api
  memory_size          = 512
  reserved_concurrency = var.api_reserved_concurrency
  log_retention_days   = var.lambda_log_retention_days
  permissions_boundary = local.workload_boundary_arn
  role_path            = local.workload_role_path
  policy_json          = data.aws_iam_policy_document.api.json

  environment = merge(local.table_env, local.auth_env, {
    LOOKOUT_STORE            = "dynamodb"
    LOOKOUT_NETWORKS         = join(",", var.networks)
    LOOKOUT_PLAN_TTL_SECONDS = tostring(var.plan_ttl_seconds)
    # The total cap on unclaimed teams; 0 keeps POST /v1/signup off.
    LOOKOUT_MAX_UNCLAIMED_TEAMS = tostring(var.max_unclaimed_teams)
    # Sign-ups one source address may make per fixed window.
    LOOKOUT_SIGNUPS_PER_ADDRESS   = tostring(var.signups_per_address)
    LOOKOUT_SIGNUP_WINDOW_SECONDS = tostring(var.signup_window_seconds)
    # How old the relayed engine status may be before status calls it stale (status.tf).
    LOOKOUT_ENGINE_STALE_SECONDS = tostring(local.engine_stale_seconds)
    # The data key itself is read from SSM at cold start; see kms.tf.
    LOOKOUT_SECRET_KEY_PARAMETER = local.api_secret_key_parameter.name
    LOOKOUT_KMS_KEY_ID           = data.aws_kms_key.channel_secrets.arn
    LOOKOUT_APPLY_QUEUE_URL      = aws_sqs_queue.apply.url
    # This API's public URL (var.public_api_url): the discovery document's issuer (RFC 8414), the
    # MCP resource and its sign-in metadata, /connect, start.md and llms.txt all name it.
    LOOKOUT_OAUTH_ISSUER = local.public_api_url
    # Stripe: read on the first webhook or upgrade call, not at cold start, so an
    # environment whose parameters infra/account has not created yet still serves every other route.
    LOOKOUT_STRIPE_WEBHOOK_SECRET_PARAMETER = local.stripe_parameters.webhook_secret.name
    LOOKOUT_STRIPE_API_KEY_PARAMETER        = local.stripe_parameters.api_key.name
    LOOKOUT_STRIPE_MODE                     = var.stripe_mode
    LOOKOUT_FEEDBACK_TOPIC_ARN              = aws_sns_topic.feedback.arn
    # Account deletion: read before DELETE /v1/me writes anything, which answers 503 without it.
    LOOKOUT_WORKOS_API_KEY_PARAMETER = local.workos_api_key_parameter.name
    # ApiRequests and ClientCommands usage metrics (usage.tf).
    LOOKOUT_METRIC_NAMESPACE = local.metric_namespace
    }, var.billing_return_url == null ? {} : {
    # The upgrade routes also need the page Checkout and the portal send a person back to.
    LOOKOUT_BILLING_RETURN_URL = var.billing_return_url
    }, var.checkout_paused ? {
    # New checkouts refused; the portal and the webhook keep working (src/billing/upgrade.ts).
    LOOKOUT_CHECKOUT_PAUSED = "true"
    } : {}, var.mcp_authkit_domain == null ? {} : {
    LOOKOUT_MCP_AUTHKIT_DOMAIN = var.mcp_authkit_domain
  })
}

# --- Rule compiler ---
# Consumes the apply queue, reads the monitor store, and publishes a snapshot into the
# engine's reload directory on EFS (src/compiler/publish.ts layout: <dir>/<version>/...,
# <dir>/CURRENT). It runs in the VPC only to mount EFS.

locals {
  # Lambda refuses an EFS access point until the file system has mount targets in the
  # function's subnets. Referencing them here orders the function after them without a
  # module-level depends_on, which would defer every data source in the module to apply.
  compiler_access_point_arn = alltrue([for mt in aws_efs_mount_target.engine : mt.id != ""]) ? aws_efs_access_point.snapshots.arn : null
}

data "aws_iam_policy_document" "compiler" {
  # Every team's monitors: the one table scan the compiler makes (src/compiler/lambda.ts,
  # DynamoTeamRulesSource). DynamoDB cannot scope a Scan by key.
  statement {
    sid       = "ScanTeams"
    actions   = ["dynamodb:Scan"]
    resources = [local.tables.teams.arn]
  }

  # Point reads and queries only under this network's keys: the relayed engine status
  # (ENGINE#<network>) and the compiler's own records (COMPILE#<network>).
  statement {
    sid       = "ReadOwnItems"
    actions   = ["dynamodb:GetItem", "dynamodb:Query"]
    resources = [local.tables.teams.arn]

    condition {
      test     = "ForAllValues:StringEquals"
      variable = "dynamodb:LeadingKeys"
      values   = ["ENGINE#${var.engine_network}", "COMPILE#${var.engine_network}"]
    }

    condition {
      test     = "Null"
      variable = "dynamodb:LeadingKeys"
      values   = ["false"]
    }
  }

  # Each team's compile errors, for its status, and the remembered engine rejections
  # (src/store/dynamo.ts, compile and rejections items). Only items in this network's
  # COMPILE#<network> partition: the compiler can never write a team, member or token item.
  statement {
    sid       = "CompileStatus"
    actions   = ["dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:BatchWriteItem"]
    resources = [local.tables.teams.arn]

    condition {
      test     = "ForAllValues:StringEquals"
      variable = "dynamodb:LeadingKeys"
      values   = ["COMPILE#${var.engine_network}"]
    }

    # ForAllValues is true of a request with no partition keys at all; require that it names some.
    condition {
      test     = "Null"
      variable = "dynamodb:LeadingKeys"
      values   = ["false"]
    }
  }

  statement {
    sid = "ApplyQueue"
    actions = [
      "sqs:ReceiveMessage",
      "sqs:DeleteMessage",
      "sqs:GetQueueAttributes",
      "sqs:ChangeMessageVisibility",
    ]
    resources = [aws_sqs_queue.apply.arn]
  }

  statement {
    sid       = "Snapshots"
    actions   = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"]
    resources = [aws_efs_file_system.engine.arn]

    condition {
      test     = "StringEquals"
      variable = "elasticfilesystem:AccessPointArn"
      values   = [aws_efs_access_point.snapshots.arn]
    }
  }
}

module "compiler" {
  source = "./modules/lambda-function"

  name                 = "${local.name}-compiler"
  description          = "Lookout rule compiler: team monitors to engine snapshots"
  source_dir           = "${var.bundle_root}/compiler"
  timeout              = local.function_timeouts.compiler
  memory_size          = 512
  log_retention_days   = var.lambda_log_retention_days
  permissions_boundary = local.workload_boundary_arn
  role_path            = local.workload_role_path
  policy_json          = data.aws_iam_policy_document.compiler.json

  vpc = {
    subnet_ids         = aws_subnet.public[*].id
    security_group_ids = [aws_security_group.compiler.id]
  }
  efs_access_point_arn = local.compiler_access_point_arn
  efs_mount_path       = local.engine_mounts.snapshots

  environment = merge(local.table_env, {
    LOOKOUT_SNAPSHOT_DIR = local.engine_snapshot_dir
    LOOKOUT_NETWORK      = var.engine_network
    # Engine status older than this is not evidence of a rejection (src/compiler/rejections.ts); the API's threshold.
    LOOKOUT_ENGINE_STALE_SECONDS = tostring(local.engine_stale_seconds)
    # Usage gauges: teams and monitors.
    LOOKOUT_METRIC_NAMESPACE = local.metric_namespace
  })
}

resource "aws_lambda_event_source_mapping" "compiler" {
  event_source_arn        = aws_sqs_queue.apply.arn
  function_name           = module.compiler.function_arn
  batch_size              = 10
  function_response_types = ["ReportBatchItemFailures"]
}

# Engine rejection feedback (src/compiler/rejections.ts). The engine retries a version it
# refused, and nothing else would recompile it, so the compiler also runs once a minute: it reads the
# relayed engine status and publishes a new version only when the engine refused the current one for a
# monitor it can attribute (or a remembered rejection no longer holds). Scheduled only while an engine
# runs, like the relay that copies its status. A scheduled run that overlaps an apply can lose the race
# for .publish.lock or CURRENT; it then fails (counted by the compiler's error alarm) and the next minute
# retries.
resource "aws_cloudwatch_event_rule" "compiler_rejections" {
  count = local.engine_enabled ? 1 : 0

  name                = "${local.name}-compiler-rejections"
  description         = "Recompile the ${var.engine_network} rules without monitors the engine rejected."
  schedule_expression = "rate(1 minute)"
}

resource "aws_cloudwatch_event_target" "compiler_rejections" {
  count = local.engine_enabled ? 1 : 0

  rule = aws_cloudwatch_event_rule.compiler_rejections[0].name
  arn  = module.compiler.function_arn

  # A missed minute is retried by the next; never queue up stale checks behind a slow one.
  retry_policy {
    maximum_event_age_in_seconds = 60
    maximum_retry_attempts       = 0
  }
}

# Lambda retries a failed async invocation twice and can hold a throttled one for hours by default.
# A check is only worth running in its own minute: no retries, and nothing older than a minute. The
# handler also skips an event whose time is more than 90 s old (MAX_SCHEDULE_AGE_MS). The apply
# queue's SQS invocations are synchronous and unaffected.
resource "aws_lambda_function_event_invoke_config" "compiler" {
  function_name                = module.compiler.function_name
  maximum_retry_attempts       = 0
  maximum_event_age_in_seconds = 60
}

resource "aws_lambda_permission" "compiler_rejections" {
  count = local.engine_enabled ? 1 : 0

  statement_id  = "AllowRejectionSchedule"
  action        = "lambda:InvokeFunction"
  function_name = module.compiler.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.compiler_rejections[0].arn
}

# --- Router ---
# Consumes the delivery queue: dedupes, records alert history, looks up the monitor's
# channels per team at delivery time, decrypts the channel secret, delivers, and re-sends a
# rate-limited delivery to the same queue with a delay.

data "aws_iam_policy_document" "router" {
  statement {
    sid       = "ReadTeams"
    actions   = ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:BatchGetItem"]
    resources = local.table_arns.teams
  }

  statement {
    sid       = "AlertHistory"
    actions   = ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:GetItem", "dynamodb:Query"]
    resources = local.table_arns.alerts
  }

  # Fold writes are transactions (src/alerts/state.ts). DynamoDB authorizes each item in a
  # TransactWriteItems call by its own action, so a transaction needs no grant of its own; a
  # condition check that stands alone in one needs ConditionCheckItem.
  statement {
    sid = "Deliveries"
    actions = [
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:DeleteItem",
      "dynamodb:Query",
      "dynamodb:ConditionCheckItem",
    ]
    resources = local.table_arns.deliveries
  }

  statement {
    sid = "DeliveryQueue"
    actions = [
      "sqs:ReceiveMessage",
      "sqs:DeleteMessage",
      "sqs:GetQueueAttributes",
      "sqs:ChangeMessageVisibility",
      "sqs:SendMessage",
    ]
    resources = [aws_sqs_queue.delivery.arn]
  }

  statement {
    sid       = "ChannelSecrets"
    actions   = ["kms:Decrypt"]
    resources = [data.aws_kms_key.channel_secrets.arn]
  }
}

module "router" {
  source = "./modules/lambda-function"

  name                 = "${local.name}-router"
  description          = "Lookout alert router: per-team delivery"
  source_dir           = "${var.bundle_root}/router"
  timeout              = local.function_timeouts.router
  memory_size          = 256
  log_retention_days   = var.lambda_log_retention_days
  permissions_boundary = local.workload_boundary_arn
  role_path            = local.workload_role_path
  policy_json          = data.aws_iam_policy_document.router.json

  environment = merge(local.table_env, {
    LOOKOUT_DELIVERY_QUEUE_URL = aws_sqs_queue.delivery.url
    LOOKOUT_KMS_KEY_ID         = data.aws_kms_key.channel_secrets.arn
  })
}

# Several batches in parallel: per-tenant isolation comes from re-queuing a slow team's
# deliveries, not from a single lane.
resource "aws_lambda_event_source_mapping" "router" {
  event_source_arn                   = aws_sqs_queue.delivery.arn
  function_name                      = module.router.function_arn
  batch_size                         = 10
  maximum_batching_window_in_seconds = 1
  function_response_types            = ["ReportBatchItemFailures"]

  scaling_config {
    maximum_concurrency = 10
  }
}

# --- Alert ingest ---
# Behind POST /internal/alerts (api_gateway.tf): puts the engine's alert envelope on the alert
# bus (src/ingest/lambda.ts). Its role may do nothing but PutEvents on that bus, and only this
# API's route may invoke it (aws_lambda_permission.ingest).

data "aws_iam_policy_document" "ingest" {
  statement {
    sid       = "AlertBus"
    actions   = ["events:PutEvents"]
    resources = [aws_cloudwatch_event_bus.alerts.arn]
  }
}

locals {
  # Concurrency kept for the ingest, so no other function can leave an alert with nowhere to run: an
  # alert is durable only once it is on the bus. It is also the ingest's ceiling. 50
  # allows about 500 alerts a second at a 100 ms average, above the route's throttle. The account has 1000 (infra/account/quotas.tf), so 950 stay
  # for every other function. Lambda refuses a reservation that leaves fewer than 100.
  ingest_reserved_concurrency = 50
}

module "ingest" {
  source = "./modules/lambda-function"

  name                 = "${local.name}-ingest"
  description          = "Lookout alert ingest: engine alerts onto the alert bus"
  source_dir           = "${var.bundle_root}/ingest"
  timeout              = local.function_timeouts.ingest
  memory_size          = 256
  reserved_concurrency = local.ingest_reserved_concurrency
  log_retention_days   = var.lambda_log_retention_days
  permissions_boundary = local.workload_boundary_arn
  role_path            = local.workload_role_path
  policy_json          = data.aws_iam_policy_document.ingest.json

  environment = {
    LOOKOUT_ALERT_BUS_NAME = aws_cloudwatch_event_bus.alerts.name
  }
}
