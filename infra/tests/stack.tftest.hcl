# Offline plan tests: mocked providers, no AWS credentials, no state. Run from infra/:
#   tofu init -backend=false && tofu test

mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = {
      names = ["us-east-2a", "us-east-2b", "us-east-2c"]
    }
  }

  mock_data "aws_partition" {
    defaults = {
      partition = "aws"
    }
  }

  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{}"
    }
  }

  mock_resource "aws_iam_role" {
    defaults = {
      arn = "arn:aws:iam::111111111111:role/mock"
    }
  }

  mock_resource "aws_sqs_queue" {
    defaults = {
      arn = "arn:aws:sqs:us-east-2:111111111111:mock"
    }
  }

  mock_resource "aws_efs_access_point" {
    defaults = {
      arn = "arn:aws:elasticfilesystem:us-east-2:111111111111:access-point/fsap-mock"
    }
  }

  mock_resource "aws_efs_file_system" {
    defaults = {
      arn = "arn:aws:elasticfilesystem:us-east-2:111111111111:file-system/fs-mock"
    }
  }

  mock_resource "aws_sns_topic" {
    defaults = {
      arn = "arn:aws:sns:us-east-2:111111111111:mock"
    }
  }

  mock_resource "aws_cloudwatch_log_group" {
    defaults = {
      arn = "arn:aws:logs:us-east-2:111111111111:log-group:mock"
    }
  }

  mock_resource "aws_cloudwatch_event_bus" {
    defaults = {
      arn = "arn:aws:events:us-east-2:111111111111:event-bus/mock"
    }
  }

  mock_resource "aws_cloudwatch_event_rule" {
    defaults = {
      arn = "arn:aws:events:us-east-2:111111111111:rule/mock"
    }
  }

  mock_data "aws_kms_key" {
    defaults = {
      arn = "arn:aws:kms:us-east-2:111111111111:key/mock"
    }
  }

  mock_resource "aws_ecs_task_definition" {
    defaults = {
      arn = "arn:aws:ecs:us-east-2:111111111111:task-definition/mock:1"
    }
  }

  mock_resource "aws_ecr_repository" {
    defaults = {
      repository_url = "111111111111.dkr.ecr.us-east-2.amazonaws.com/lookout-staging-engine"
    }
  }

  mock_resource "aws_ecs_cluster" {
    defaults = {
      arn = "arn:aws:ecs:us-east-2:111111111111:cluster/mock"
    }
  }

  mock_resource "aws_dynamodb_table" {
    defaults = {
      arn = "arn:aws:dynamodb:us-east-2:111111111111:table/mock"
    }
  }

  mock_resource "aws_lambda_function" {
    defaults = {
      arn        = "arn:aws:lambda:us-east-2:111111111111:function:mock"
      invoke_arn = "arn:aws:apigateway:us-east-2:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-2:111111111111:function:mock/invocations"
    }
  }

  mock_resource "aws_apigatewayv2_api" {
    defaults = {
      execution_arn = "arn:aws:execute-api:us-east-2:111111111111:mockapi"
      api_endpoint  = "https://mockapi.execute-api.us-east-2.amazonaws.com"
    }
  }

  mock_data "aws_iam_openid_connect_provider" {
    defaults = {
      arn = "arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com"
    }
  }
}

mock_provider "archive" {}

variables {
  aws_account_id = "111111111111"
  aws_region     = "us-east-2"
  environment    = "staging"
  auth           = { workos_client_id = "client_01TEST" }
  bundle_root    = "tests/fixtures/bundles"
}

# The deployed tables must match src/store/dynamo-tables.ts.
run "tables_match_the_control_plane_store" {
  command = plan

  assert {
    condition     = aws_dynamodb_table.teams.hash_key == "pk" && aws_dynamodb_table.teams.range_key == "sk"
    error_message = "teams must be keyed pk/sk"
  }

  assert {
    condition = anytrue([
      for g in aws_dynamodb_table.teams.global_secondary_index :
      g.name == "by-principal" && g.projection_type == "KEYS_ONLY" &&
      [for k in g.key_schema : "${k.attribute_name}:${k.key_type}"] == ["gsi1pk:HASH", "gsi1sk:RANGE"]
    ])
    error_message = "teams needs the by-principal index on gsi1pk/gsi1sk, keys only"
  }

  assert {
    condition     = aws_dynamodb_table.teams.ttl[0].enabled && aws_dynamodb_table.teams.ttl[0].attribute_name == "ttl"
    error_message = "teams must expire billing attempt rows by TTL on ttl"
  }

  assert {
    condition     = aws_dynamodb_table.plans.hash_key == "plan_id" && aws_dynamodb_table.plans.range_key == null
    error_message = "plans must be keyed by plan_id alone"
  }

  assert {
    condition     = aws_dynamodb_table.plans.ttl[0].enabled && aws_dynamodb_table.plans.ttl[0].attribute_name == "expires_at"
    error_message = "plans must expire by TTL on expires_at"
  }

  assert {
    condition     = aws_dynamodb_table.alerts.hash_key == "team" && aws_dynamodb_table.alerts.range_key == "sk"
    error_message = "alerts must be keyed team/sk"
  }

  assert {
    condition = anytrue([
      for g in aws_dynamodb_table.alerts.global_secondary_index :
      g.name == "by-monitor" && g.projection_type == "ALL" &&
      [for k in g.key_schema : "${k.attribute_name}:${k.key_type}"] == ["team_monitor:HASH", "sk:RANGE"]
    ])
    error_message = "alerts needs the by-monitor index on team_monitor/sk, all attributes"
  }

  assert {
    condition     = aws_dynamodb_table.alerts.ttl[0].enabled && aws_dynamodb_table.alerts.ttl[0].attribute_name == "expires_at"
    error_message = "alerts must expire by TTL on expires_at"
  }

  assert {
    condition     = aws_dynamodb_table.deliveries.ttl[0].attribute_name == "expires_at"
    error_message = "delivery progress items must expire by TTL"
  }

  assert {
    condition     = alltrue([for t in [aws_dynamodb_table.teams, aws_dynamodb_table.plans, aws_dynamodb_table.alerts, aws_dynamodb_table.deliveries] : t.billing_mode == "PAY_PER_REQUEST"])
    error_message = "all tables are on-demand"
  }

  assert {
    condition     = alltrue([for t in [aws_dynamodb_table.teams, aws_dynamodb_table.plans, aws_dynamodb_table.alerts, aws_dynamodb_table.deliveries] : t.deletion_protection_enabled])
    error_message = "every table has deletion protection unless an environment turns it off"
  }
}

run "queues_and_names" {
  command = plan

  assert {
    condition     = aws_sqs_queue.apply.fifo_queue && aws_sqs_queue.apply_dlq.fifo_queue
    error_message = "the apply queue and its DLQ must be FIFO so snapshot writes per network are serialized"
  }

  assert {
    condition     = aws_sqs_queue.apply.name == "lookout-staging-apply.fifo" && aws_dynamodb_table.teams.name == "lookout-staging-teams"
    error_message = "resource names must be prefixed lookout-<environment>"
  }

  assert {
    condition     = aws_apigatewayv2_route.ingest.authorization_type == "AWS_IAM"
    error_message = "the alert ingest route must not be open"
  }
}

# The deploy role needs sqs:SetQueueAttributes for these two queue policies, and SQS has no
# condition key that tells a Policy write from any other attribute. What it applies is this
# code from main, so the code is the control: EventBridge's own rule may send, nothing else.
run "queue_policies_admit_only_the_alert_rule" {
  command = plan

  assert {
    condition     = toset(keys(data.aws_iam_policy_document.delivery_queue)) == toset(["delivery", "delivery_dlq"])
    error_message = "only the delivery queue and its DLQ carry a queue policy"
  }

  assert {
    condition = alltrue([
      for k, d in data.aws_iam_policy_document.delivery_queue :
      length(d.statement) == 1 &&
      try(d.statement[0].effect, "Allow") != "Deny" &&
      d.statement[0].actions == toset(["sqs:SendMessage"]) &&
      [for p in d.statement[0].principals : { type = p.type, identifiers = p.identifiers }] == [{ type = "Service", identifiers = toset(["events.amazonaws.com"]) }] &&
      [for c in d.statement[0].condition : { test = c.test, variable = c.variable }] == [{ test = "ArnEquals", variable = "aws:SourceArn" }] &&
      length(coalesce(d.source_policy_documents, [])) == 0 &&
      length(coalesce(d.override_policy_documents, [])) == 0
    ])
    error_message = "a queue policy may let only EventBridge send, and only from the alert rule"
  }
}

run "no_engine_without_an_image" {
  command = plan

  assert {
    condition     = length(aws_ecs_service.engine) == 0 && length(aws_ecs_task_definition.engine) == 0
    error_message = "no engine task should be defined while engine_image_ref is empty"
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.engine_running) == 0
    error_message = "the engine alarm would fire forever without an engine"
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.dlq_depth) == 2 && length(aws_cloudwatch_metric_alarm.function_errors) == 5
    error_message = "DLQ and router/compiler/ingest/status-relay/api error alarms exist regardless of the engine"
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.engine_stalled) == 0 && length(aws_cloudwatch_metric_alarm.engine_network_not_watching) == 0
    error_message = "the engine freshness alarms would fire forever (missing data breaches) without an engine"
  }

  assert {
    condition     = length(aws_cloudwatch_event_rule.status_relay) == 0 && length(aws_lambda_permission.status_relay) == 0
    error_message = "the status relay is not scheduled while no engine writes a status file"
  }

  assert {
    condition     = length(aws_cloudwatch_event_rule.compiler_rejections) == 0 && length(aws_lambda_permission.compiler_rejections) == 0
    error_message = "the compiler's rejection check is not scheduled while no engine runs"
  }
}

run "one_engine_never_two" {
  command = plan

  variables {
    engine_image_ref = "0123456789abcdef0123456789abcdef01234567"
  }

  assert {
    condition     = aws_ecs_service.engine[0].desired_count == 1
    error_message = "one shared engine per chain"
  }

  assert {
    condition     = aws_ecs_service.engine[0].deployment_maximum_percent == 100 && aws_ecs_service.engine[0].deployment_minimum_healthy_percent == 0
    error_message = "a deploy must stop the old engine before starting the new one, or alerts are sent twice"
  }

  assert {
    condition     = aws_ecs_service.engine[0].name == "lookout-staging-engine-ethereum_mainnet"
    error_message = "the service is named for its chain"
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.engine_running) == 1
    error_message = "a running engine gets its task-count alarm"
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.engine_stalled[0].metric_name == "EngineLastBlockAgeSeconds" &&
      aws_cloudwatch_metric_alarm.engine_stalled[0].namespace == "Lookout/lookout-staging" &&
      aws_cloudwatch_metric_alarm.engine_stalled[0].dimensions == tomap({ Network = "ethereum_mainnet" }) &&
      aws_cloudwatch_metric_alarm.engine_stalled[0].treat_missing_data == "breaching" &&
      aws_cloudwatch_metric_alarm.engine_network_not_watching[0].metric_name == "EngineNetworkWatching"
    )
    error_message = "a running engine gets the stalled and not-watching alarms on the relay's gauges, and a silent relay counts as stalled"
  }

  assert {
    condition = (
      nonsensitive(module.status_relay.environment["LOOKOUT_METRIC_NAMESPACE"]) == "Lookout/lookout-staging" &&
      nonsensitive(module.compiler.environment["LOOKOUT_METRIC_NAMESPACE"]) == "Lookout/lookout-staging"
    )
    error_message = "the relay and the compiler write their gauges into the namespace the alarms read"
  }
}

# The image ref is a tag or digest in this environment's own engine repository, and the
# container meets the engine's contract: reload from the compiler's snapshot directory,
# block state under /app/data.
run "engine_image_and_contract" {
  command = plan

  variables {
    engine_image_ref = "0123456789abcdef0123456789abcdef01234567"
  }

  # Distinct access points, so swapping one for the other anywhere fails an assertion.
  override_resource {
    target = aws_efs_access_point.state
    values = {
      id  = "fsap-state"
      arn = "arn:aws:elasticfilesystem:us-east-2:111111111111:access-point/fsap-state"
    }
  }

  override_resource {
    target = aws_efs_access_point.snapshots
    values = {
      id  = "fsap-snapshots"
      arn = "arn:aws:elasticfilesystem:us-east-2:111111111111:access-point/fsap-snapshots"
    }
  }

  override_resource {
    target = aws_efs_access_point.status
    values = {
      id  = "fsap-status"
      arn = "arn:aws:elasticfilesystem:us-east-2:111111111111:access-point/fsap-status"
    }
  }

  assert {
    condition = {
      for v in aws_ecs_task_definition.engine[0].volume : v.name => v.efs_volume_configuration[0].authorization_config[0].access_point_id
      } == {
      state     = "fsap-state"
      snapshots = "fsap-snapshots"
      status    = "fsap-status"
    }
    error_message = "the engine's state, snapshots and status volumes use their own access points"
  }

  assert {
    condition = module.status_relay.file_system == [{
      arn              = "arn:aws:elasticfilesystem:us-east-2:111111111111:access-point/fsap-status"
      local_mount_path = "/mnt/status"
    }]
    error_message = "the status relay mounts the status access point at /mnt/status"
  }

  assert {
    condition     = nonsensitive(module.status_relay.environment["LOOKOUT_STATUS_FILE"]) == "/mnt/status/ethereum_mainnet.json"
    error_message = "the relay reads the file the engine writes"
  }

  assert {
    condition     = aws_cloudwatch_event_rule.status_relay[0].schedule_expression == "rate(1 minute)" && length(aws_lambda_permission.status_relay) == 1
    error_message = "a running engine's status is relayed once a minute"
  }

  assert {
    condition     = aws_cloudwatch_event_rule.compiler_rejections[0].schedule_expression == "rate(1 minute)" && length(aws_lambda_permission.compiler_rejections) == 1 && aws_cloudwatch_event_target.compiler_rejections[0].retry_policy[0].maximum_retry_attempts == 0
    error_message = "with an engine running, the compiler checks its rejections once a minute, and EventBridge never redelivers a check"
  }

  assert {
    condition     = aws_lambda_function_event_invoke_config.compiler.maximum_retry_attempts == 0 && aws_lambda_function_event_invoke_config.compiler.maximum_event_age_in_seconds == 60
    error_message = "Lambda neither retries a failed check nor runs one older than a minute"
  }

  assert {
    condition     = nonsensitive(module.compiler.environment["LOOKOUT_ENGINE_STALE_SECONDS"]) == "180"
    error_message = "the compiler trusts engine status as evidence exactly as long as the API does"
  }

  assert {
    condition     = aws_cloudwatch_log_metric_filter.engine_rejection_unattributed.pattern == "{ $.msg = \"engine rejection not attributed\" }"
    error_message = "the unattributed-rejection alarm counts the compiler's ATTRIBUTION_FAILED log line"
  }

  assert {
    condition     = !contains(keys(module.api.environment), "LOOKOUT_BILLING_RETURN_URL")
    error_message = "with no billing_return_url the API has no return page, so its upgrade routes answer 503"
  }

  assert {
    condition     = !contains(module.billing_sweeper.environment_keys, "LOOKOUT_BILLING_RETURN_URL")
    error_message = "with billing off, the sweeper does not ask Stripe for prices"
  }

  assert {
    condition     = !contains(keys(module.api.environment), "LOOKOUT_CHECKOUT_PAUSED")
    error_message = "checkout is not paused unless checkout_paused is set"
  }

  assert {
    condition     = nonsensitive(module.api.environment["LOOKOUT_ENGINE_STALE_SECONDS"]) == "180"
    error_message = "the API calls engine status stale after the engine's 30 s interval, the relay's 60 s and 90 s of slack"
  }

  assert {
    condition = module.compiler.file_system == [{
      arn              = "arn:aws:elasticfilesystem:us-east-2:111111111111:access-point/fsap-snapshots"
      local_mount_path = "/mnt/snapshots"
    }]
    error_message = "the compiler function mounts the snapshots access point at /mnt/snapshots"
  }

  assert {
    condition     = nonsensitive(module.compiler.environment["LOOKOUT_SNAPSHOT_DIR"]) == "/mnt/snapshots/ethereum_mainnet"
    error_message = "the compiler publishes into the network directory the engine polls"
  }

  assert {
    condition     = jsondecode(aws_ecs_task_definition.engine[0].container_definitions)[0].image == "111111111111.dkr.ecr.us-east-2.amazonaws.com/lookout-staging-engine:0123456789abcdef0123456789abcdef01234567"
    error_message = "a tag ref names an image in the engine repository"
  }

  assert {
    condition = {
      for e in jsondecode(aws_ecs_task_definition.engine[0].container_definitions)[0].environment : e.name => e.value
      if startswith(e.name, "MONITOR_")
      } == {
      MONITOR_RELOAD_DIR           = "/mnt/snapshots/ethereum_mainnet"
      MONITOR_RELOAD_INTERVAL_SECS = "5"
      MONITOR_STATUS_FILE          = "/mnt/status/ethereum_mainnet.json"
      MONITOR_STATUS_INTERVAL_SECS = "30"
    }
    error_message = "the engine polls the network directory the compiler publishes into, every 5 seconds by default, and writes its status file every 30"
  }

  assert {
    condition = {
      for m in jsondecode(aws_ecs_task_definition.engine[0].container_definitions)[0].mountPoints : m.sourceVolume => [m.containerPath, m.readOnly]
      } == {
      state     = ["/app/data", false]
      snapshots = ["/mnt/snapshots", true]
      status    = ["/mnt/status", false]
    }
    error_message = "block state and status mount writable; snapshots mount read-only"
  }
}

run "engine_image_by_digest" {
  command = plan

  variables {
    engine_image_ref            = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    engine_reload_interval_secs = 30
  }

  assert {
    condition     = jsondecode(aws_ecs_task_definition.engine[0].container_definitions)[0].image == "111111111111.dkr.ecr.us-east-2.amazonaws.com/lookout-staging-engine@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    error_message = "a digest ref pins the image by digest"
  }

  assert {
    condition     = contains(jsondecode(aws_ecs_task_definition.engine[0].container_definitions)[0].environment, { name = "MONITOR_RELOAD_INTERVAL_SECS", value = "30" })
    error_message = "the reload interval follows engine_reload_interval_secs"
  }
}

run "engine_image_ref_rejects_a_full_uri" {
  command = plan

  variables {
    engine_image_ref = "111111111111.dkr.ecr.us-east-2.amazonaws.com/lookout-staging-engine:test"
  }

  expect_failures = [var.engine_image_ref]
}

run "engine_reload_interval_rejects_zero" {
  command = plan

  variables {
    engine_reload_interval_secs = 0
  }

  expect_failures = [var.engine_reload_interval_secs]
}

# Billing: a return URL turns the upgrade routes on; the API reads the restricted key's parameter on the
# first billing request.
run "billing_return_url_reaches_the_api" {
  command = plan

  variables {
    billing_return_url = "https://lookout.example/billing/return"
  }

  assert {
    condition     = nonsensitive(module.api.environment["LOOKOUT_STRIPE_API_KEY_PARAMETER"]) == "/lookout-staging/api/stripe-api-key"
    error_message = "the API reads the restricted key from the parameter docs/self-hosting.md has set by hand"
  }

  assert {
    condition     = nonsensitive(module.api.environment["LOOKOUT_BILLING_RETURN_URL"]) == "https://lookout.example/billing/return"
    error_message = "the return URL reaches the API"
  }

  assert {
    condition     = nonsensitive(module.billing_sweeper.environment["LOOKOUT_BILLING_RETURN_URL"]) == "https://lookout.example/billing/return"
    error_message = "with billing on, the sweeper compares the plans' prices with Stripe's"
  }
}

# Pausing new checkouts keeps the return URL, so the billing portal stays open for existing subscribers.
run "checkout_paused_reaches_the_api_and_keeps_the_portal" {
  command = plan

  variables {
    billing_return_url = "https://lookout.example/billing/return"
    checkout_paused    = true
  }

  assert {
    condition     = nonsensitive(module.api.environment["LOOKOUT_CHECKOUT_PAUSED"]) == "true"
    error_message = "the pause reaches the API"
  }

  assert {
    condition     = nonsensitive(module.api.environment["LOOKOUT_BILLING_RETURN_URL"]) == "https://lookout.example/billing/return"
    error_message = "the return URL stays, so the billing portal keeps working while checkout is paused"
  }
}

# The Stripe mode (docs/self-hosting.md): test unless set, and the same value in both
# functions that hold the Stripe key, so changing it replaces the API's and the sweeper's containers together.
run "stripe_mode_defaults_to_test_in_both_functions" {
  command = plan

  assert {
    condition     = nonsensitive(module.api.environment["LOOKOUT_STRIPE_MODE"]) == "test" && nonsensitive(module.billing_sweeper.environment["LOOKOUT_STRIPE_MODE"]) == "test"
    error_message = "the API and the sweeper run in test mode by default"
  }
}

run "stripe_mode_live_reaches_both_functions" {
  command = plan

  variables {
    stripe_mode = "live"
  }

  assert {
    condition     = nonsensitive(module.api.environment["LOOKOUT_STRIPE_MODE"]) == "live" && nonsensitive(module.billing_sweeper.environment["LOOKOUT_STRIPE_MODE"]) == "live"
    error_message = "live mode reaches the API and the sweeper"
  }
}

run "stripe_mode_rejects_anything_else" {
  command = plan

  variables {
    stripe_mode = "sandbox"
  }

  expect_failures = [var.stripe_mode]
}

run "billing_return_url_rejects_http" {
  command = plan

  variables {
    billing_return_url = "http://lookout.example/billing/return"
  }

  expect_failures = [var.billing_return_url]
}

# Agent sign-up limits: the total cap, and the per-address count and fixed window, reach the API.
run "signup_limits_default_to_off_and_three_a_day" {
  command = plan

  assert {
    condition = (
      nonsensitive(module.api.environment["LOOKOUT_MAX_UNCLAIMED_TEAMS"]) == "0" &&
      nonsensitive(module.api.environment["LOOKOUT_SIGNUPS_PER_ADDRESS"]) == "3" &&
      nonsensitive(module.api.environment["LOOKOUT_SIGNUP_WINDOW_SECONDS"]) == "86400"
    )
    error_message = "by default sign-up is off, and the per-address limit is 3 per UTC day"
  }
}

run "signup_limits_reach_the_api" {
  command = plan

  variables {
    max_unclaimed_teams   = 40
    signups_per_address   = 5
    signup_window_seconds = 3600
  }

  assert {
    condition = (
      nonsensitive(module.api.environment["LOOKOUT_MAX_UNCLAIMED_TEAMS"]) == "40" &&
      nonsensitive(module.api.environment["LOOKOUT_SIGNUPS_PER_ADDRESS"]) == "5" &&
      nonsensitive(module.api.environment["LOOKOUT_SIGNUP_WINDOW_SECONDS"]) == "3600"
    )
    error_message = "the cap, the per-address count and the window reach the API as given"
  }
}

run "signups_per_address_rejects_zero" {
  command = plan

  variables {
    signups_per_address = 0
  }

  expect_failures = [var.signups_per_address]
}

run "signup_window_seconds_rejects_a_fraction" {
  command = plan

  variables {
    signup_window_seconds = 0.5
  }

  expect_failures = [var.signup_window_seconds]
}

# The MCP endpoint: off unless an environment names its AuthKit origin.
run "mcp_is_off_by_default" {
  command = plan

  assert {
    condition     = !contains(keys(module.api.environment), "LOOKOUT_MCP_AUTHKIT_DOMAIN")
    error_message = "with no mcp_authkit_domain the API serves no MCP path"
  }
}

run "mcp_authkit_domain_reaches_the_api" {
  command = plan

  variables {
    mcp_authkit_domain = "https://lookout.authkit.example"
  }

  assert {
    condition     = nonsensitive(module.api.environment["LOOKOUT_MCP_AUTHKIT_DOMAIN"]) == "https://lookout.authkit.example"
    error_message = "the AuthKit origin reaches the API"
  }
}

run "mcp_authkit_domain_rejects_http" {
  command = plan

  variables {
    mcp_authkit_domain = "http://lookout.authkit.example"
  }

  expect_failures = [var.mcp_authkit_domain]
}

run "mcp_authkit_domain_rejects_a_path" {
  command = plan

  variables {
    mcp_authkit_domain = "https://lookout.authkit.example/"
  }

  expect_failures = [var.mcp_authkit_domain]
}

# The channel page signs people in with the WorkOS client, so the API refuses to start without it.
run "mcp_needs_the_workos_client" {
  command = plan

  variables {
    mcp_authkit_domain = "https://lookout.authkit.example"
    auth = {
      jwt_issuer                    = "https://issuer.example"
      jwks_url                      = "https://issuer.example/jwks"
      jwt_audience                  = "lookout"
      oauth_device_authorization_ep = "https://issuer.example/device"
      oauth_token_endpoint          = "https://issuer.example/token"
    }
  }

  expect_failures = [terraform_data.auth_guard]
}

# The alert ingest route invokes a Lambda, not the EventBridge-PutEvents service integration, so
# there is no role for API Gateway to assume and no trust policy that the HTTP API's missing
# aws:SourceAccount and aws:SourceArn could leave open (api_gateway.tf). What replaces it: a
# resource-based permission pinned to this API's ingest route, and a function role that may only
# put events on the alert bus.
run "alert_ingest_is_a_lambda_pinned_to_this_route" {
  command = plan

  assert {
    condition = (
      aws_apigatewayv2_integration.ingest.integration_type == "AWS_PROXY" &&
      aws_apigatewayv2_integration.ingest.integration_uri == module.ingest.invoke_arn &&
      aws_apigatewayv2_integration.ingest.payload_format_version == "2.0" &&
      aws_apigatewayv2_integration.ingest.integration_subtype == null &&
      aws_apigatewayv2_integration.ingest.credentials_arn == null
    )
    error_message = "the ingest route must invoke the ingest Lambda (payload 2.0) with no service-integration subtype and no credentials role"
  }

  assert {
    condition = (
      aws_lambda_permission.ingest.action == "lambda:InvokeFunction" &&
      aws_lambda_permission.ingest.principal == "apigateway.amazonaws.com" &&
      aws_lambda_permission.ingest.function_name == module.ingest.function_name &&
      aws_lambda_permission.ingest.source_arn == "arn:aws:execute-api:us-east-2:111111111111:mockapi/*/POST/internal/alerts"
    )
    error_message = "only this API's POST /internal/alerts route may invoke the ingest Lambda: source_arn must be exactly <execution ARN>/*/POST/internal/alerts"
  }

  assert {
    condition = (
      length(data.aws_iam_policy_document.ingest.statement) == 1 &&
      try(data.aws_iam_policy_document.ingest.statement[0].effect, "Allow") != "Deny" &&
      data.aws_iam_policy_document.ingest.statement[0].actions == toset(["events:PutEvents"]) &&
      data.aws_iam_policy_document.ingest.statement[0].resources == toset([aws_cloudwatch_event_bus.alerts.arn]) &&
      length(coalesce(data.aws_iam_policy_document.ingest.statement[0].condition, [])) == 0 &&
      length(coalesce(data.aws_iam_policy_document.ingest.source_policy_documents, [])) == 0 &&
      length(coalesce(data.aws_iam_policy_document.ingest.override_policy_documents, [])) == 0
    )
    error_message = "the ingest Lambda's role may only PutEvents on the alert bus"
  }

  assert {
    condition     = module.ingest.environment_keys == tolist(["LOOKOUT_ALERT_BUS_NAME"])
    error_message = "the ingest Lambda is configured with the alert bus name and nothing else"
  }

  # The notify script waits 5s for the answer (lookout_notify.py, deliver). The function must time
  # out first, and the gateway after it, so a slow publish is never a success the script missed.
  assert {
    condition = (
      local.function_timeouts.ingest * 1000 < aws_apigatewayv2_integration.ingest.timeout_milliseconds &&
      aws_apigatewayv2_integration.ingest.timeout_milliseconds < 5000
    )
    error_message = "ingest timeouts must nest: function < gateway integration < the notify script's 5s"
  }

  assert {
    condition     = contains(keys(local.errored_functions), "ingest")
    error_message = "the ingest Lambda's errors must raise the function error alarm"
  }

  # The engine's alerts do not share the public API's throttle settings or its Lambda concurrency.
  assert {
    condition = [
      for s in aws_apigatewayv2_stage.default.route_settings :
      [s.route_key, s.throttling_rate_limit, s.throttling_burst_limit]
    ] == [[aws_apigatewayv2_route.ingest.route_key, 100, 200]]
    error_message = "the stage must set the ingest route's throttle explicitly, and no other route's"
  }

  assert {
    condition     = module.ingest.reserved_concurrency == 50
    error_message = "the ingest must have reserved concurrency"
  }
}

run "network_guard_blocks_a_network_nothing_compiles" {
  command = plan

  variables {
    networks = ["ethereum_mainnet", "base"]
  }

  expect_failures = [terraform_data.network_guard]
}

run "network_guard_blocks_a_mismatched_engine_network" {
  command = plan

  variables {
    networks       = ["base"]
    engine_network = "ethereum_mainnet"
  }

  expect_failures = [terraform_data.network_guard]
}

run "network_guard_blocks_comma_joined_network" {
  command = plan

  variables {
    networks       = ["ethereum_mainnet,base"]
    engine_network = "ethereum_mainnet,base"
  }

  expect_failures = [terraform_data.network_guard]
}

run "network_guard_blocks_network_with_surrounding_whitespace" {
  command = plan

  variables {
    networks       = [" ethereum_mainnet "]
    engine_network = " ethereum_mainnet "
  }

  expect_failures = [terraform_data.network_guard]
}

run "network_guard_blocks_empty_network" {
  command = plan

  variables {
    networks       = [""]
    engine_network = ""
  }

  expect_failures = [terraform_data.network_guard]
}

# The alert envelope's network pattern has no "-", so a hyphenated network would make the router
# reject every alert the engine sends.
run "network_guard_blocks_hyphenated_network" {
  command = plan

  variables {
    networks       = ["ethereum-mainnet"]
    engine_network = "ethereum-mainnet"
  }

  expect_failures = [terraform_data.network_guard]
}

# source is "engine." plus the network, capped at 63 characters, so 57 is one too many.
run "network_guard_blocks_network_too_long_for_source" {
  command = plan

  variables {
    networks       = ["${join("", [for i in range(57) : "a"])}"]
    engine_network = join("", [for i in range(57) : "a"])
  }

  expect_failures = [terraform_data.network_guard]
}

# 56 characters, with "_", is the longest network both envelope patterns accept.
run "network_guard_admits_longest_envelope_compatible_network" {
  command = plan

  variables {
    networks       = ["${join("", [for i in range(54) : "a"])}_b"]
    engine_network = "${join("", [for i in range(54) : "a"])}_b"
  }

  assert {
    condition     = length(var.engine_network) == 56
    error_message = "the admitted network must be the 56-character maximum"
  }
}

run "auth_guard_blocks_incomplete_auth" {
  command = plan

  variables {
    auth = { jwt_client_id = "client_01TEST" }
  }

  expect_failures = [terraform_data.auth_guard]
}

run "auth_guard_accepts_explicit_auth" {
  command = plan

  variables {
    auth = {
      jwt_issuer                    = "https://issuer.example"
      jwks_url                      = "https://issuer.example/jwks"
      jwt_audience                  = "lookout"
      oauth_device_authorization_ep = "https://issuer.example/device"
      oauth_token_endpoint          = "https://issuer.example/token"
    }
  }

  assert {
    condition     = local.auth_complete && length(local.auth_malformed) == 0
    error_message = "well-formed explicit auth settings satisfy the guard"
  }
}

run "auth_guard_rejects_malformed_workos_client_id" {
  command = plan

  variables {
    auth = { workos_client_id = "01M8TQRS80TAVHGXAX0HHF3M8D" }
  }

  expect_failures = [terraform_data.auth_guard]
}

run "auth_oauth_client_id_reaches_the_api" {
  command = plan

  variables {
    auth = { workos_client_id = "client_01TEST", oauth_client_id = "lookout-cli" }
  }

  assert {
    condition     = local.auth_env["LOOKOUT_OAUTH_CLIENT_ID"] == "lookout-cli" && contains(module.api.environment_keys, "LOOKOUT_OAUTH_CLIENT_ID")
    error_message = "an explicit oauth_client_id is passed to the API as LOOKOUT_OAUTH_CLIENT_ID"
  }
}

run "auth_oauth_client_id_defaults_to_workos" {
  command = plan

  assert {
    condition     = !contains(keys(local.auth_env), "LOOKOUT_OAUTH_CLIENT_ID")
    error_message = "an empty oauth_client_id is left unset, so src/config.ts names the WorkOS client id"
  }
}

run "auth_guard_rejects_malformed_oauth_client_id" {
  command = plan

  variables {
    auth = { workos_client_id = "client_01TEST", oauth_client_id = "lookout cli" }
  }

  expect_failures = [terraform_data.auth_guard]

  assert {
    condition     = local.auth_malformed == ["oauth_client_id"]
    error_message = "a client id with whitespace is reported as malformed"
  }
}

run "auth_guard_rejects_malformed_urls" {
  command = plan

  variables {
    auth = {
      jwt_issuer                    = "https://issuer.example"
      jwks_url                      = "http://issuer.example/jwks"
      jwt_audience                  = "lookout"
      oauth_device_authorization_ep = "issuer.example/device"
      oauth_token_endpoint          = "https://issuer.example/token?x=1"
    }
  }

  expect_failures = [terraform_data.auth_guard]
}

run "auth_guard_rejects_malformed_workos_api_url" {
  command = plan

  variables {
    auth = { workos_client_id = "client_01TEST", workos_api_url = "https://api.workos.com/ trailing" }
  }

  expect_failures = [terraform_data.auth_guard]
}

run "auth_malformed_lists_each_bad_field" {
  command = plan

  variables {
    auth = {
      workos_client_id     = "client_01TEST"
      jwks_url             = "ftp://x"
      oauth_token_endpoint = "https://ok.example/token"
    }
  }

  expect_failures = [terraform_data.auth_guard]

  assert {
    condition     = local.auth_malformed == ["jwks_url"]
    error_message = "only the malformed field is reported"
  }
}

# Each of these fails Node's URL constructor, which src/auth/jwt.ts calls on the JWKS URL.
run "auth_guard_rejects_out_of_range_port" {
  command = plan

  variables {
    auth = { workos_client_id = "client_01TEST", jwks_url = "https://issuer.example:65536/jwks" }
  }

  expect_failures = [terraform_data.auth_guard]
}

run "auth_guard_rejects_invalid_ipv4_host" {
  command = plan

  variables {
    auth = { workos_client_id = "client_01TEST", jwks_url = "https://999.999.999.999/jwks" }
  }

  expect_failures = [terraform_data.auth_guard]
}

run "auth_guard_rejects_numeric_last_label" {
  command = plan

  variables {
    auth = { workos_client_id = "client_01TEST", jwks_url = "https://a.0x10/jwks" }
  }

  expect_failures = [terraform_data.auth_guard]
}

run "auth_guard_accepts_ip_host_max_port_and_digit_labels" {
  command = plan

  variables {
    auth = {
      workos_client_id     = "client_01TEST"
      jwks_url             = "https://10.0.0.1:65535/jwks"
      oauth_token_endpoint = "https://api2.example.com/user_management/authenticate"
    }
  }

  assert {
    condition     = length(local.auth_malformed) == 0
    error_message = "a valid IPv4 host, port 65535 and a DNS label with digits are well-formed"
  }
}

run "workload_roles_carry_the_boundary" {
  command = plan

  assert {
    condition = alltrue([
      for r in [aws_iam_role.engine_execution, aws_iam_role.engine_task] :
      r.permissions_boundary == "arn:aws:iam::111111111111:policy/lookout-staging-workload-boundary"
    ])
    error_message = "every role the stack creates must carry the workload boundary, or the deploy role cannot create it"
  }

  assert {
    condition = alltrue([
      for b in [module.api.role_permissions_boundary, module.compiler.role_permissions_boundary, module.router.role_permissions_boundary, module.ingest.role_permissions_boundary, module.billing_sweeper.role_permissions_boundary, module.signup_sweeper.role_permissions_boundary, module.ops_notify.role_permissions_boundary, module.usage_rollup.role_permissions_boundary] :
      b == "arn:aws:iam::111111111111:policy/lookout-staging-workload-boundary"
    ])
    error_message = "the Lambda roles must carry the workload boundary"
  }

  assert {
    condition = alltrue([
      for p in [aws_iam_role.engine_execution.path, aws_iam_role.engine_task.path, module.api.role_path, module.compiler.role_path, module.router.role_path, module.ingest.role_path, module.status_relay.role_path, module.billing_sweeper.role_path, module.signup_sweeper.role_path, module.ops_notify.role_path, module.usage_rollup.role_path] :
      p == "/lookout-staging-workload/"
    ])
    error_message = "every role the stack creates must be on the workload path, the only one the deploy role may manage"
  }
}

# Lambda refuses CreateFunction for a function with an EFS access point unless its role may
# ClientMount and ClientWrite through that access point; the engine task needs the same for
# both of its volumes. The workload boundary must admit these too (infra/account,
# boundary_admits_efs_mounts_lambda_can_validate).
run "efs_mount_grants_name_the_access_points" {
  command = plan

  # Distinct ARNs, so granting the wrong access point fails (the provider mock shares one).
  override_resource {
    target = aws_efs_access_point.state
    values = { arn = "arn:aws:elasticfilesystem:us-east-2:111111111111:access-point/fsap-state" }
  }

  override_resource {
    target = aws_efs_access_point.snapshots
    values = { arn = "arn:aws:elasticfilesystem:us-east-2:111111111111:access-point/fsap-snapshots" }
  }

  override_resource {
    target = aws_efs_access_point.status
    values = { arn = "arn:aws:elasticfilesystem:us-east-2:111111111111:access-point/fsap-status" }
  }

  assert {
    condition = anytrue([
      for st in data.aws_iam_policy_document.compiler.statement :
      toset(st.actions) == toset(["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"]) &&
      toset(st.resources) == toset([aws_efs_file_system.engine.arn]) &&
      anytrue([
        for c in st.condition :
        c.test == "StringEquals" && c.variable == "elasticfilesystem:AccessPointArn" && toset(c.values) == toset([aws_efs_access_point.snapshots.arn])
      ])
    ])
    error_message = "the compiler role may mount and write the engine file system through the snapshots access point"
  }

  assert {
    condition = anytrue([
      for st in data.aws_iam_policy_document.engine_task.statement :
      toset(st.actions) == toset(["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"]) &&
      toset(st.resources) == toset([aws_efs_file_system.engine.arn]) &&
      anytrue([
        for c in st.condition :
        c.test == "StringEquals" && c.variable == "elasticfilesystem:AccessPointArn" && toset(c.values) == toset([aws_efs_access_point.state.arn, aws_efs_access_point.snapshots.arn, aws_efs_access_point.status.arn])
      ])
    ])
    error_message = "the engine task role may mount and write through the state, snapshots and status access points"
  }

  assert {
    condition = anytrue([
      for st in data.aws_iam_policy_document.status_relay.statement :
      toset(st.actions) == toset(["elasticfilesystem:ClientMount"]) &&
      toset(st.resources) == toset([aws_efs_file_system.engine.arn]) &&
      anytrue([
        for c in st.condition :
        c.test == "StringEquals" && c.variable == "elasticfilesystem:AccessPointArn" && toset(c.values) == toset([aws_efs_access_point.status.arn])
      ])
      ]) && alltrue([
      for st in data.aws_iam_policy_document.status_relay.statement : !contains(st.actions, "elasticfilesystem:ClientWrite")
    ])
    error_message = "the status relay may mount the status access point read-only, and write nowhere on the file system"
  }

  assert {
    condition = anytrue([
      for st in data.aws_iam_policy_document.efs_status_relay.statement :
      st.sid == "StatusRelayReadOnly" &&
      toset(st.actions) == toset(["elasticfilesystem:ClientMount"]) &&
      toset(flatten([for p in st.principals : p.identifiers])) == toset([module.status_relay.role_arn]) &&
      anytrue([
        for c in st.condition :
        c.test == "StringEquals" && c.variable == "elasticfilesystem:AccessPointArn" && toset(c.values) == toset([aws_efs_access_point.status.arn])
      ]) &&
      anytrue([
        for c in st.condition :
        c.test == "Bool" && c.variable == "elasticfilesystem:AccessedViaMountTarget" && toset(c.values) == toset(["true"])
      ])
    ])
    error_message = "the file system policy admits the status relay to mount through the status access point only, never to write"
  }

  assert {
    condition     = local.status_relay_access_point_arn == aws_efs_access_point.status.arn
    error_message = "the status relay mounts the status access point its role is granted"
  }

  assert {
    condition = anytrue([
      for st in data.aws_iam_policy_document.efs.statement :
      st.sid == "MountFromVpc" &&
      toset(st.actions) == toset(["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"]) &&
      toset(flatten([for p in st.principals : p.identifiers])) == toset([module.compiler.role_arn, aws_iam_role.engine_task.arn])
    ])
    error_message = "the file system policy admits the compiler and engine task roles"
  }

  assert {
    condition     = local.compiler_access_point_arn == aws_efs_access_point.snapshots.arn
    error_message = "the compiler function mounts the snapshots access point its role is granted"
  }
}

# The status relay writes only the engine items: never a team, member, token or compile item.
run "status_relay_writes_only_engine_items" {
  command = plan

  override_resource {
    target = aws_dynamodb_table.teams
    values = { arn = "arn:aws:dynamodb:us-east-2:111111111111:table/lookout-staging-teams" }
  }

  assert {
    condition = anytrue([
      for st in data.aws_iam_policy_document.status_relay.statement :
      toset(st.actions) == toset(["dynamodb:PutItem"]) &&
      toset(st.resources) == toset([aws_dynamodb_table.teams.arn]) &&
      length(st.condition) == 2 &&
      anytrue([
        for c in st.condition :
        c.test == "ForAllValues:StringLike" && c.variable == "dynamodb:LeadingKeys" && toset(c.values) == toset(["ENGINE#*"])
      ]) &&
      anytrue([
        for c in st.condition :
        c.test == "Null" && c.variable == "dynamodb:LeadingKeys" && toset(c.values) == toset(["false"])
      ])
    ])
    error_message = "the status relay may write only the ENGINE#<network> items of the teams table, and only naming them"
  }

  assert {
    condition = alltrue(flatten([
      for st in data.aws_iam_policy_document.status_relay.statement : [
        for a in st.actions : !startswith(a, "dynamodb:") || a == "dynamodb:PutItem"
      ]
    ]))
    error_message = "the status relay needs PutItem and nothing else on the table"
  }
}

# The duplicate-cleanup sweeper (billing.tf) reaches only the BILLING_CLEANUP partition
# of the teams table, and only to read and update rows; of the secrets, only the Stripe API key.
run "billing_sweeper_reaches_only_cleanup_rows_and_the_stripe_key" {
  command = plan

  override_resource {
    target = aws_dynamodb_table.teams
    values = { arn = "arn:aws:dynamodb:us-east-2:111111111111:table/lookout-staging-teams" }
  }

  assert {
    condition = anytrue([
      for st in data.aws_iam_policy_document.billing_sweeper.statement :
      toset(st.actions) == toset(["dynamodb:GetItem", "dynamodb:Query", "dynamodb:UpdateItem"]) &&
      toset(st.resources) == toset([aws_dynamodb_table.teams.arn]) &&
      length(st.condition) == 2 &&
      anytrue([
        for c in st.condition :
        c.test == "ForAllValues:StringEquals" && c.variable == "dynamodb:LeadingKeys" && toset(c.values) == toset(["BILLING_CLEANUP"])
      ]) &&
      anytrue([
        for c in st.condition :
        c.test == "Null" && c.variable == "dynamodb:LeadingKeys" && toset(c.values) == toset(["false"])
      ])
    ])
    error_message = "the sweeper may read and update only BILLING_CLEANUP items of the teams table, and only naming them"
  }

  assert {
    condition = alltrue(flatten([
      for st in data.aws_iam_policy_document.billing_sweeper.statement : [
        for a in st.actions : !startswith(a, "dynamodb:") || (
          contains(["dynamodb:GetItem", "dynamodb:Query", "dynamodb:UpdateItem"], a) &&
          anytrue([for c in st.condition : c.variable == "dynamodb:LeadingKeys" && toset(c.values) == toset(["BILLING_CLEANUP"])])
        )
      ]
    ]))
    error_message = "no sweeper DynamoDB grant goes beyond GetItem, Query and UpdateItem on the BILLING_CLEANUP partition (no Put, Delete, Scan, batch or transaction)"
  }

  assert {
    condition = alltrue(flatten([
      for st in data.aws_iam_policy_document.billing_sweeper.statement : [
        for a in st.actions : !startswith(a, "ssm:") || (a == "ssm:GetParameter" && toset(st.resources) == toset([local.stripe_parameters.api_key.arn]))
      ]
    ]))
    error_message = "the sweeper reads one parameter, the Stripe API key: not the webhook secret, the data key or the RPC URL"
  }

  assert {
    condition = alltrue(flatten([
      for st in data.aws_iam_policy_document.billing_sweeper.statement : [
        for a in st.actions : !startswith(a, "kms:") || (
          a == "kms:Decrypt" && toset(st.resources) == toset([data.aws_kms_key.parameters.arn]) &&
          anytrue([
            for c in st.condition :
            c.test == "StringEquals" && c.variable == "kms:EncryptionContext:PARAMETER_ARN" &&
            toset(c.values) == toset(["arn:aws:ssm:us-east-2:111111111111:parameter/lookout-staging/api/stripe-api-key"])
          ])
        )
      ]
    ]))
    error_message = "the sweeper decrypts with the parameters key only for the Stripe API key parameter"
  }

  assert {
    condition = alltrue(flatten([
      for st in data.aws_iam_policy_document.billing_sweeper.statement : [
        for a in st.actions : startswith(a, "dynamodb:") || startswith(a, "ssm:") || startswith(a, "kms:")
      ]
    ]))
    error_message = "the sweeper's function policy grants nothing beyond its rows and the Stripe key (logging is the module's)"
  }

  assert {
    condition = (
      nonsensitive(module.billing_sweeper.environment["LOOKOUT_STRIPE_API_KEY_PARAMETER"]) == "/lookout-staging/api/stripe-api-key" &&
      contains(module.billing_sweeper.environment_keys, "LOOKOUT_TEAMS_TABLE") &&
      !anytrue([for k in module.billing_sweeper.environment_keys : can(regex("STRIPE_(API_KEY|WEBHOOK_SECRET)$", k))])
    )
    error_message = "the sweeper is told the teams table and where the Stripe key is, and never holds the key itself"
  }
}

# Hourly, whether or not an engine runs or billing is on (billing must not be switched on without
# it, docs/self-hosting.md), with no retries of a missed or failed run, and alarms on a row open past 24
# hours and on a failed run.
run "billing_sweeper_runs_hourly_and_alarms" {
  command = plan

  assert {
    condition     = aws_cloudwatch_event_rule.billing_sweeper.schedule_expression == "rate(1 hour)"
    error_message = "the sweeper runs hourly"
  }

  assert {
    condition = (
      aws_cloudwatch_event_target.billing_sweeper.retry_policy[0].maximum_retry_attempts == 0 &&
      aws_lambda_function_event_invoke_config.billing_sweeper.maximum_retry_attempts == 0 &&
      aws_lambda_permission.billing_sweeper.principal == "events.amazonaws.com"
    )
    error_message = "the schedule invokes the sweeper, and neither EventBridge nor Lambda retries a run: the next hour does"
  }

  assert {
    condition = (
      aws_cloudwatch_log_metric_filter.billing_cleanup_overdue.log_group_name == "/aws/lambda/lookout-staging-billing-sweeper" &&
      aws_cloudwatch_log_metric_filter.billing_cleanup_overdue.pattern == "{ $.msg = \"billing cleanup open past 24 hours\" }"
    )
    error_message = "the overdue filter counts src/billing/sweeper.ts OVERDUE_MESSAGE in the sweeper's own log group"
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.billing_cleanup_overdue.metric_name == "BillingCleanupOverdue" &&
      aws_cloudwatch_metric_alarm.billing_cleanup_overdue.threshold == 0 &&
      aws_cloudwatch_metric_alarm.billing_cleanup_overdue.comparison_operator == "GreaterThanThreshold" &&
      aws_cloudwatch_metric_alarm.billing_cleanup_overdue.period == 3600 &&
      aws_cloudwatch_metric_alarm.billing_cleanup_overdue.datapoints_to_alarm == 1 &&
      aws_cloudwatch_metric_alarm.billing_cleanup_overdue.alarm_actions == toset([aws_sns_topic.ops.arn])
    )
    error_message = "any overdue cleanup row in an hour pages the ops topic"
  }

  assert {
    condition = (
      aws_cloudwatch_log_metric_filter.billing_cleanup_needs_operator_api.log_group_name == "/aws/lambda/lookout-staging-api" &&
      aws_cloudwatch_log_metric_filter.billing_cleanup_needs_operator_sweeper.log_group_name == "/aws/lambda/lookout-staging-billing-sweeper" &&
      aws_cloudwatch_log_metric_filter.billing_cleanup_needs_operator_api.pattern == "{ $.msg = \"billing cleanup needs an operator: refunds keep failing\" }" &&
      aws_cloudwatch_log_metric_filter.billing_cleanup_needs_operator_sweeper.pattern == aws_cloudwatch_log_metric_filter.billing_cleanup_needs_operator_api.pattern &&
      aws_cloudwatch_log_metric_filter.billing_cleanup_needs_operator_api.metric_transformation[0].name == "BillingCleanupNeedsOperator" &&
      aws_cloudwatch_log_metric_filter.billing_cleanup_needs_operator_sweeper.metric_transformation[0].name == "BillingCleanupNeedsOperator"
    )
    error_message = "both Lambdas that can move a cleanup to needs_operator feed one metric from src/billing/cleanup.ts NEEDS_OPERATOR_MESSAGE"
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.billing_cleanup_needs_operator.metric_name == "BillingCleanupNeedsOperator" &&
      aws_cloudwatch_metric_alarm.billing_cleanup_needs_operator.threshold == 0 &&
      aws_cloudwatch_metric_alarm.billing_cleanup_needs_operator.comparison_operator == "GreaterThanThreshold" &&
      aws_cloudwatch_metric_alarm.billing_cleanup_needs_operator.datapoints_to_alarm == 1 &&
      aws_cloudwatch_metric_alarm.billing_cleanup_needs_operator.alarm_actions == toset([aws_sns_topic.ops.arn])
    )
    error_message = "a single cleanup entering needs_operator pages the ops topic"
  }

  assert {
    condition = (
      { for k, f in aws_cloudwatch_log_metric_filter.billing_price_mismatch : k => f.log_group_name } == {
        api     = "/aws/lambda/lookout-staging-api"
        sweeper = "/aws/lambda/lookout-staging-billing-sweeper"
      } &&
      alltrue([
        for f in aws_cloudwatch_log_metric_filter.billing_price_mismatch :
        f.pattern == "{ $.msg = \"plan price in Stripe is not the one GET /plans states\" || $.msg = \"plan price check failed\" }" &&
        f.metric_transformation[0].name == "BillingPriceMismatch"
      ]) &&
      aws_cloudwatch_metric_alarm.billing_price_mismatch.metric_name == "BillingPriceMismatch" &&
      aws_cloudwatch_metric_alarm.billing_price_mismatch.threshold == 0 &&
      aws_cloudwatch_metric_alarm.billing_price_mismatch.comparison_operator == "GreaterThanThreshold" &&
      aws_cloudwatch_metric_alarm.billing_price_mismatch.period == 3600 &&
      aws_cloudwatch_metric_alarm.billing_price_mismatch.evaluation_periods == 3 &&
      aws_cloudwatch_metric_alarm.billing_price_mismatch.datapoints_to_alarm == 2 &&
      aws_cloudwatch_metric_alarm.billing_price_mismatch.alarm_actions == toset([aws_sns_topic.ops.arn])
    )
    error_message = "a price that differs from Stripe, or cannot be compared, in two of three hours pages the ops topic; one failed comparison does not"
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.billing_sweeper_errors.dimensions["FunctionName"] == "lookout-staging-billing-sweeper" &&
      aws_cloudwatch_metric_alarm.billing_sweeper_errors.period == 3600 &&
      aws_cloudwatch_metric_alarm.billing_sweeper_errors.datapoints_to_alarm == 1 &&
      aws_cloudwatch_metric_alarm.billing_sweeper_errors.alarm_actions == toset([aws_sns_topic.ops.arn])
    )
    error_message = "a single failed hourly run pages the ops topic"
  }
}

# The unclaimed-team sweeper (signup.tf) reaches the teams table and unclaimed teams' alerts, hourly, with no retries.
run "signup_sweeper_reaches_only_what_it_deletes_and_runs_hourly" {
  command = plan

  override_resource {
    target = aws_dynamodb_table.teams
    values = { arn = "arn:aws:dynamodb:us-east-2:111111111111:table/lookout-staging-teams" }
  }

  override_resource {
    target = aws_dynamodb_table.alerts
    values = { arn = "arn:aws:dynamodb:us-east-2:111111111111:table/lookout-staging-alerts" }
  }

  assert {
    condition = (
      length(data.aws_iam_policy_document.signup_sweeper.statement) == 2 &&
      anytrue([
        for st in data.aws_iam_policy_document.signup_sweeper.statement :
        toset(st.resources) == toset([aws_dynamodb_table.teams.arn]) &&
        toset(st.actions) == toset([
          "dynamodb:Scan", "dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query", "dynamodb:PutItem",
          "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:TransactWriteItems", "dynamodb:ConditionCheckItem",
          "dynamodb:BatchWriteItem",
        ])
      ])
    )
    error_message = "the sweeper's role has exactly the DynamoDB actions its calls need on the teams table (listed in signup.tf)"
  }

  assert {
    condition = anytrue([
      for st in data.aws_iam_policy_document.signup_sweeper.statement :
      toset(st.resources) == toset([aws_dynamodb_table.alerts.arn]) &&
      toset(st.actions) == toset(["dynamodb:Query", "dynamodb:BatchWriteItem"]) &&
      length(st.condition) == 2 &&
      anytrue([
        for c in st.condition :
        c.test == "ForAllValues:StringLike" && c.variable == "dynamodb:LeadingKeys" && toset(c.values) == toset(["a-????????????????????????????????", "last#a-????????????????????????????????"])
      ]) &&
      anytrue([
        for c in st.condition :
        c.test == "Null" && c.variable == "dynamodb:LeadingKeys" && toset(c.values) == toset(["false"])
      ])
    ])
    error_message = "the sweeper may read and delete alerts and last-alert dates of slugs of a- and 32 characters only, and only naming them"
  }

  assert {
    condition     = nonsensitive(module.signup_sweeper.environment["LOOKOUT_ALERTS_TABLE"]) == "lookout-staging-alerts"
    error_message = "the sweeper refuses to start without the alerts table's name"
  }

  assert {
    condition     = !contains(flatten([for st in data.aws_iam_policy_document.api.statement : st.actions]), "dynamodb:Scan")
    error_message = "the API role gets no Scan"
  }

  assert {
    condition = (
      aws_cloudwatch_event_rule.signup_sweeper.schedule_expression == "rate(1 hour)" &&
      aws_cloudwatch_event_target.signup_sweeper.retry_policy[0].maximum_retry_attempts == 0 &&
      aws_lambda_function_event_invoke_config.signup_sweeper.maximum_retry_attempts == 0 &&
      aws_lambda_permission.signup_sweeper.principal == "events.amazonaws.com" &&
      aws_cloudwatch_metric_alarm.signup_sweeper_errors.dimensions["FunctionName"] == "lookout-staging-signup-sweeper"
    )
    error_message = "the schedule invokes the sweeper hourly, nothing retries a run, and a failed run alarms"
  }
}

# Alert history: a missing grant here fails no alert and no request, it only logs a warning (src/alerts/router.ts,
# src/app.ts), so nothing else would show it.
run "alert_history_grants" {
  command = plan

  override_resource {
    target = aws_dynamodb_table.alerts
    values = { arn = "arn:aws:dynamodb:us-east-2:111111111111:table/lookout-staging-alerts" }
  }

  assert {
    condition = [
      for st in data.aws_iam_policy_document.router.statement : toset(st.actions)
      if contains(st.resources, aws_dynamodb_table.alerts.arn)
    ] == [toset(["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:GetItem", "dynamodb:Query"])]
    error_message = "the router stores alerts (PutItem) and last-alert dates (UpdateItem), and may not delete alert history"
  }

  assert {
    condition = anytrue([
      for st in data.aws_iam_policy_document.api.statement :
      contains(st.resources, aws_dynamodb_table.alerts.arn) && contains(st.actions, "dynamodb:Query") && contains(st.actions, "dynamodb:DeleteItem")
    ])
    error_message = "an apply reads and deletes the last-alert dates of deleted monitors"
  }
}

# The compiler records each team's compile errors for its status, and plan scans other teams'
# function declarations. Neither grant reaches further than that.
run "compile_status_grant_and_no_api_scan" {
  command = plan

  override_resource {
    target = aws_dynamodb_table.teams
    values = { arn = "arn:aws:dynamodb:us-east-2:111111111111:table/lookout-staging-teams" }
  }

  assert {
    condition = anytrue([
      for st in data.aws_iam_policy_document.compiler.statement :
      toset(st.actions) == toset(["dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:BatchWriteItem"]) &&
      toset(st.resources) == toset([aws_dynamodb_table.teams.arn]) &&
      length(st.condition) == 2 &&
      anytrue([
        for c in st.condition :
        c.test == "ForAllValues:StringEquals" && c.variable == "dynamodb:LeadingKeys" && toset(c.values) == toset(["COMPILE#ethereum_mainnet"])
      ]) &&
      anytrue([
        for c in st.condition :
        c.test == "Null" && c.variable == "dynamodb:LeadingKeys" && toset(c.values) == toset(["false"])
      ])
    ])
    error_message = "the compiler may write only its own network's COMPILE#<network> items of the teams table, and only naming them"
  }

  assert {
    condition = alltrue([
      for st in data.aws_iam_policy_document.compiler.statement :
      length(setintersection(toset(st.actions), toset(["dynamodb:GetItem", "dynamodb:Query", "dynamodb:BatchGetItem"]))) == 0 || (
        !contains(st.actions, "dynamodb:BatchGetItem") &&
        anytrue([
          for c in st.condition :
          c.test == "ForAllValues:StringEquals" && c.variable == "dynamodb:LeadingKeys" &&
          toset(c.values) == toset(["ENGINE#ethereum_mainnet", "COMPILE#ethereum_mainnet"])
        ]) &&
        anytrue([for c in st.condition : c.test == "Null" && c.variable == "dynamodb:LeadingKeys" && toset(c.values) == toset(["false"])])
      )
    ])
    error_message = "compiler point reads and queries are limited to its network's ENGINE# and COMPILE# keys, and it has no BatchGetItem"
  }

  assert {
    condition = alltrue([
      for st in data.aws_iam_policy_document.compiler.statement :
      !contains(st.actions, "dynamodb:Scan") || (toset(st.actions) == toset(["dynamodb:Scan"]) && toset(st.resources) == toset([aws_dynamodb_table.teams.arn]))
    ])
    error_message = "the compiler's only Scan is the team-rules scan of the teams table itself"
  }

  assert {
    condition = alltrue([
      for st in data.aws_iam_policy_document.compiler.statement :
      length(setintersection(toset(st.actions), toset(["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:BatchWriteItem", "dynamodb:TransactWriteItems"]))) == 0 ||
      anytrue([for c in st.condition : c.variable == "dynamodb:LeadingKeys"])
    ])
    error_message = "no compiler grant writes to DynamoDB without the COMPILE# leading-key condition"
  }

  assert {
    condition = alltrue([
      for st in data.aws_iam_policy_document.api.statement :
      !contains(st.actions, "dynamodb:Scan")
    ])
    error_message = "the API scans no table: plan and apply read shared function declarations by key"
  }
}

run "secrets_are_write_only" {
  command = plan

  assert {
    condition     = !contains(module.api.environment_keys, "LOOKOUT_SECRET_KEY") && contains(module.api.environment_keys, "LOOKOUT_SECRET_KEY_PARAMETER")
    error_message = "the API data key is fetched from SSM, never placed in the Lambda environment"
  }

  assert {
    condition     = contains(module.api.environment_keys, "LOOKOUT_OAUTH_ISSUER") && contains(module.api.environment_keys, "LOOKOUT_WORKOS_CLIENT_ID")
    error_message = "the API needs its own issuer URL from the stack and the WorkOS client"
  }

  assert {
    condition     = local.api_secret_key_parameter.arn == "arn:aws:ssm:us-east-2:111111111111:parameter/lookout-staging/api/secret-key" && local.engine_rpc_url_parameter.arn == "arn:aws:ssm:us-east-2:111111111111:parameter/lookout-staging/engine/rpc-url"
    error_message = "the stack refers to infra/account's parameters by their fixed names"
  }

  assert {
    condition = (
      local.stripe_parameters.api_key.arn == "arn:aws:ssm:us-east-2:111111111111:parameter/lookout-staging/api/stripe-api-key" &&
      local.stripe_parameters.webhook_secret.arn == "arn:aws:ssm:us-east-2:111111111111:parameter/lookout-staging/api/stripe-webhook-secret"
    )
    error_message = "the API's Stripe parameters match the names infra/account/stripe.tf creates"
  }

  assert {
    condition     = !anytrue([for k in module.api.environment_keys : can(regex("STRIPE_(API_KEY|WEBHOOK_SECRET)$", k))])
    error_message = "the Stripe key and webhook secret are fetched from SSM, never placed in the Lambda environment"
  }

  assert {
    condition     = contains(module.api.environment_keys, "LOOKOUT_STRIPE_WEBHOOK_SECRET_PARAMETER") && contains(module.api.environment_keys, "LOOKOUT_STRIPE_API_KEY_PARAMETER")
    error_message = "the API is told where its Stripe parameters are (src/config.ts stripeConfig)"
  }
}

# infra/account/secrets.tf grants key use to these roles by ARN, before they exist. If a name or
# the path changes here, change local.key_users there too.
run "workload_role_names_match_the_key_policies" {
  command = plan

  assert {
    condition = (
      module.api.role_name == "lookout-staging-api" && module.router.role_name == "lookout-staging-router" &&
      module.billing_sweeper.role_name == "lookout-staging-billing-sweeper" &&
      module.ops_notify.role_name == "lookout-staging-ops-notify" &&
      aws_iam_role.engine_execution.name == "lookout-staging-engine-execution" &&
      local.workload_role_path == "/lookout-staging-workload/"
    )
    error_message = "infra/account/secrets.tf names these roles in the key policies"
  }
}

# api_reserved_concurrency=0 pauses the API; every other plan leaves it unreserved.
run "api_unreserved_by_default" {
  command = plan

  assert {
    condition     = module.api.reserved_concurrency == -1 && module.compiler.reserved_concurrency == -1 && module.router.reserved_concurrency == -1
    error_message = "the API, compiler and router stay unreserved unless asked"
  }
}

run "api_pause_survives_the_migration_plan" {
  command = plan

  variables {
    api_reserved_concurrency = 0
  }

  assert {
    condition     = module.api.reserved_concurrency == 0 && module.compiler.reserved_concurrency == -1 && module.router.reserved_concurrency == -1
    error_message = "the pause applies to the API alone"
  }
}

run "rejects_invalid_api_reserved_concurrency" {
  command = plan

  variables {
    api_reserved_concurrency = -2
  }

  expect_failures = [var.api_reserved_concurrency]
}

run "rejects_unknown_environment" {
  command = plan

  variables {
    environment = "dev"
  }

  expect_failures = [var.environment]
}

run "rejects_malformed_account_id" {
  command = plan

  variables {
    aws_account_id = "1234"
  }

  expect_failures = [var.aws_account_id]
}

# The API publishes feedback to its own topic, and to nothing else.
run "feedback_topic" {
  command = plan

  variables {
    feedback_email    = "team@example.com"
    feedback_pm_email = "pm@example.com"
  }

  assert {
    condition     = aws_sns_topic.feedback.name == "lookout-staging-feedback"
    error_message = "the feedback topic is named <env>-feedback, the one ARN the workload boundary's Topics statement allows"
  }

  assert {
    condition     = contains(module.api.environment_keys, "LOOKOUT_FEEDBACK_TOPIC_ARN")
    error_message = "the API is told where to publish feedback (src/config.ts)"
  }

  assert {
    condition = alltrue([
      for st in data.aws_iam_policy_document.api.statement :
      length([for a in st.actions : a if startswith(a, "sns:")]) == 0 || (st.actions == toset(["sns:Publish"]) && length(st.resources) == 1)
    ])
    error_message = "the API's only SNS grant is Publish on the one feedback topic"
  }

  assert {
    condition     = aws_sns_topic_subscription.feedback_email[0].protocol == "email" && aws_sns_topic_subscription.feedback_email[0].endpoint == "team@example.com"
    error_message = "feedback_email subscribes that address to the feedback topic"
  }

  assert {
    condition     = aws_sns_topic_subscription.feedback_pm_email[0].protocol == "email" && aws_sns_topic_subscription.feedback_pm_email[0].endpoint == "pm@example.com" && aws_sns_topic_subscription.feedback_pm_email[0].topic_arn == aws_sns_topic.feedback.arn
    error_message = "feedback_pm_email adds a second email subscriber to the feedback topic, beside feedback_email"
  }

  assert {
    condition = (
      aws_cloudwatch_log_metric_filter.feedback_not_sent.log_group_name == "/aws/lambda/${module.api.function_name}" &&
      aws_cloudwatch_log_metric_filter.feedback_not_sent.pattern == "{ $.msg = \"feedback notification failed\" }" &&
      one(aws_cloudwatch_log_metric_filter.feedback_not_sent.metric_transformation).name == "FeedbackNotSent" &&
      one(aws_cloudwatch_log_metric_filter.feedback_not_sent.metric_transformation).namespace == "Lookout/lookout-staging"
    )
    error_message = "the metric filter counts the API's JSON log line msg \"feedback notification failed\" (src/app.ts)"
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.feedback_not_sent.namespace == "Lookout/lookout-staging" &&
      aws_cloudwatch_metric_alarm.feedback_not_sent.metric_name == "FeedbackNotSent" &&
      aws_cloudwatch_metric_alarm.feedback_not_sent.statistic == "Sum" &&
      aws_cloudwatch_metric_alarm.feedback_not_sent.threshold == 0 &&
      aws_cloudwatch_metric_alarm.feedback_not_sent.comparison_operator == "GreaterThanThreshold" &&
      aws_cloudwatch_metric_alarm.feedback_not_sent.alarm_actions == toset([aws_sns_topic.ops.arn])
    )
    error_message = "a single failed feedback publish pages the ops topic"
  }
}

# The alarms, and the notifier that posts them to #alerts.
run "ops_alarms_and_notifier" {
  command = plan

  variables {
    engine_image_ref = "0123456789abcdef0123456789abcdef01234567"
    alarm_email      = "ops@example.test"
  }

  # Every mocked topic shares one ARN; the health topic gets its own so the routing is observable.
  override_resource {
    target = aws_sns_topic.ops_notify_health
    values = { arn = "arn:aws:sns:us-east-2:111111111111:lookout-staging-ops-notify-health" }
  }

  # House style: every alarm says what broke and what to do first, and announces recovery.
  assert {
    condition = alltrue([
      for a in concat(
        values(aws_cloudwatch_metric_alarm.dlq_depth),
        values(aws_cloudwatch_metric_alarm.function_errors),
        values(aws_cloudwatch_metric_alarm.monitors_left_out),
        aws_cloudwatch_metric_alarm.engine_running,
        aws_cloudwatch_metric_alarm.engine_stalled,
        aws_cloudwatch_metric_alarm.engine_network_not_watching,
        [
          aws_cloudwatch_metric_alarm.engine_rejection_unattributed,
          aws_cloudwatch_metric_alarm.alert_undelivered,
          aws_cloudwatch_metric_alarm.router_ops_alarm,
          aws_cloudwatch_metric_alarm.api_5xx,
          aws_cloudwatch_metric_alarm.api_latency,
          aws_cloudwatch_metric_alarm.delivery_backlog,
          aws_cloudwatch_metric_alarm.delivery_gave_up,
          aws_cloudwatch_metric_alarm.stripe_webhook_failed,
        ],
      ) :
      a.alarm_actions == toset([aws_sns_topic.ops.arn]) && a.ok_actions == toset([aws_sns_topic.ops.arn]) && length(a.alarm_description) > 40
    ])
    error_message = "every ops alarm notifies the ops topic on alarm and on recovery, with a description"
  }

  assert {
    condition     = contains(keys(local.errored_functions), "api") && !contains(keys(local.errored_functions), "ops-notify")
    error_message = "the API's crashes raise the function error alarm; the notifier's own failures have a separate alarm"
  }

  # The compiler's gauges of monitors left out (src/compiler/lambda.ts, recordUsage), an alarm each.
  assert {
    condition = (
      { for k, a in aws_cloudwatch_metric_alarm.monitors_left_out : a.alarm_name => a.metric_name } == {
        "lookout-staging-monitors-excluded"        = "MonitorsExcluded"
        "lookout-staging-monitors-engine-rejected" = "MonitorsEngineRejected"
      } &&
      alltrue([
        for a in values(aws_cloudwatch_metric_alarm.monitors_left_out) :
        a.namespace == "Lookout/lookout-staging" &&
        a.dimensions == tomap({ Network = "ethereum_mainnet" }) &&
        a.statistic == "Maximum" &&
        a.period == 300 &&
        a.evaluation_periods == 3 &&
        a.datapoints_to_alarm == 3 &&
        a.threshold == 0 &&
        a.comparison_operator == "GreaterThanThreshold" &&
        a.treat_missing_data == "notBreaching" &&
        length(a.alarm_description) <= 1024
      ])
    )
    error_message = "a monitor left out in three 5-minute periods in a row must raise the alarm for its cause, and one short drop must not"
  }

  # The text is the engine's own log line.
  assert {
    condition = (
      aws_cloudwatch_log_metric_filter.alert_undelivered.log_group_name == "/ecs/lookout-staging-engine" &&
      aws_cloudwatch_log_metric_filter.alert_undelivered.pattern == "\"Error occurred, Some trigger(s) failed\"" &&
      aws_cloudwatch_metric_alarm.alert_undelivered.namespace == aws_cloudwatch_log_metric_filter.alert_undelivered.metric_transformation[0].namespace &&
      aws_cloudwatch_metric_alarm.alert_undelivered.metric_name == aws_cloudwatch_log_metric_filter.alert_undelivered.metric_transformation[0].name &&
      aws_cloudwatch_log_metric_filter.alert_undelivered.metric_transformation[0].value == "1" &&
      aws_cloudwatch_log_metric_filter.alert_undelivered.metric_transformation[0].default_value == "0" &&
      aws_cloudwatch_metric_alarm.alert_undelivered.statistic == "Sum" &&
      aws_cloudwatch_metric_alarm.alert_undelivered.period == 300 &&
      aws_cloudwatch_metric_alarm.alert_undelivered.threshold == 0 &&
      aws_cloudwatch_metric_alarm.alert_undelivered.comparison_operator == "GreaterThanThreshold" &&
      aws_cloudwatch_metric_alarm.alert_undelivered.evaluation_periods == 1 &&
      aws_cloudwatch_metric_alarm.alert_undelivered.treat_missing_data == "notBreaching"
    )
    error_message = "one failed notify run in the engine's log must raise the undelivered-alert alarm"
  }

  # Which log lines the pattern matches is test/alerts/give-up-filter.test.ts's to check: it evaluates the
  # pattern in alarms.tf, and a copy of it here would only compare it with itself.
  assert {
    condition = (
      aws_cloudwatch_log_metric_filter.delivery_gave_up.log_group_name == "/aws/lambda/lookout-staging-router" &&
      aws_cloudwatch_metric_alarm.delivery_gave_up.namespace == aws_cloudwatch_log_metric_filter.delivery_gave_up.metric_transformation[0].namespace &&
      aws_cloudwatch_metric_alarm.delivery_gave_up.metric_name == aws_cloudwatch_log_metric_filter.delivery_gave_up.metric_transformation[0].name &&
      aws_cloudwatch_metric_alarm.delivery_gave_up.statistic == "Sum" &&
      aws_cloudwatch_metric_alarm.delivery_gave_up.threshold == 0 &&
      aws_cloudwatch_metric_alarm.delivery_gave_up.comparison_operator == "GreaterThanThreshold" &&
      aws_cloudwatch_metric_alarm.delivery_gave_up.evaluation_periods == 1 &&
      aws_cloudwatch_metric_alarm.delivery_gave_up.treat_missing_data == "notBreaching"
    )
    error_message = "one alert given up on for a reason the team's destination does not explain must raise the alarm"
  }

  # The notifier's failures go to the email-only health topic, never to the topic it handles.
  assert {
    condition = (
      aws_cloudwatch_metric_alarm.ops_notify_errors.alarm_actions == toset([aws_sns_topic.ops_notify_health.arn]) &&
      aws_cloudwatch_metric_alarm.ops_notify_errors.ok_actions == toset([aws_sns_topic.ops_notify_health.arn]) &&
      aws_sns_topic.ops_notify_health.arn != aws_sns_topic.ops.arn &&
      aws_cloudwatch_metric_alarm.ops_notify_errors.dimensions == tomap({ FunctionName = module.ops_notify.function_name }) &&
      aws_cloudwatch_metric_alarm.ops_notify_errors.evaluation_periods == 1 &&
      aws_cloudwatch_metric_alarm.ops_notify_errors.period == 300 &&
      length(aws_cloudwatch_metric_alarm.ops_notify_errors.alarm_description) > 40
    )
    error_message = "the ops-notify error alarm fires on one failed period and notifies only the health topic"
  }

  assert {
    condition = (
      aws_sns_topic_subscription.ops_notify_health_email[0].topic_arn == aws_sns_topic.ops_notify_health.arn &&
      aws_sns_topic_subscription.ops_notify_health_email[0].protocol == "email" &&
      aws_sns_topic_subscription.ops_email[0].topic_arn == aws_sns_topic.ops.arn
    )
    error_message = "alarm_email subscribes to both the ops topic and the notifier's health topic"
  }

  assert {
    condition = (
      aws_lambda_function_event_invoke_config.ops_notify.maximum_retry_attempts == 1 &&
      aws_lambda_function_event_invoke_config.ops_notify.maximum_event_age_in_seconds == 900
    )
    error_message = "the notifier retries a failed post at most once and drops alarms older than 15 minutes"
  }

  assert {
    condition = (
      aws_cloudwatch_log_metric_filter.router_ops_alarm.log_group_name == "/aws/lambda/${module.router.function_name}" &&
      aws_cloudwatch_log_metric_filter.router_ops_alarm.pattern == "{ $.msg = \"ops alarm\" && $.resolved IS FALSE }" &&
      aws_cloudwatch_log_metric_filter.stripe_webhook_failed.log_group_name == "/aws/lambda/${module.api.function_name}" &&
      aws_cloudwatch_log_metric_filter.delivery_dead_lettered_all.pattern == "{ $.msg = \"delivery dead-lettered\" && $.letter_id = * }"
    )
    error_message = "the metric filters count the router's raised ops alarms, the API's failed Stripe webhooks, and each dead letter once"
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.api_5xx.namespace == "AWS/ApiGateway" &&
      aws_cloudwatch_metric_alarm.api_latency.extended_statistic == "p95" &&
      aws_cloudwatch_metric_alarm.api_latency.threshold == 3000 &&
      aws_cloudwatch_metric_alarm.delivery_backlog.dimensions == tomap({ QueueName = aws_sqs_queue.delivery.name })
    )
    error_message = "API alarms read API Gateway's metrics, and the backlog alarm watches the delivery queue"
  }

  # Off until an administrator has written the webhook (docs/self-hosting.md).
  assert {
    condition     = length(aws_sns_topic_subscription.ops_notify) == 0 && length(aws_lambda_permission.ops_notify) == 0
    error_message = "the notifier is not subscribed while ops_discord_enabled is false"
  }

  assert {
    condition     = module.ops_notify.environment_keys == tolist(["LOOKOUT_OPS_WEBHOOK_PARAMETER"])
    error_message = "the notifier is configured with the webhook parameter's name and nothing else"
  }

  # The notifier reads one parameter and decrypts only under that parameter's ARN.
  assert {
    condition = alltrue([
      for st in data.aws_iam_policy_document.ops_notify.statement :
      (
        toset(st.actions) == toset(["ssm:GetParameter"]) &&
        toset(st.resources) == toset([local.ops_discord_webhook_parameter.arn])
        ) || (
        toset(st.actions) == toset(["kms:Decrypt"]) &&
        anytrue([
          for c in st.condition :
          c.variable == "kms:EncryptionContext:PARAMETER_ARN" && toset(c.values) == toset([local.ops_discord_webhook_parameter.arn])
        ])
      )
    ]) && local.ops_discord_webhook_parameter.name == "/lookout-staging/ops/discord-webhook"
    error_message = "the notifier may read only /lookout-staging/ops/discord-webhook, and decrypt nothing else"
  }
}

run "ops_discord_enabled_subscribes_the_notifier" {
  command = plan

  variables {
    ops_discord_enabled = true
  }

  assert {
    condition = (
      aws_sns_topic_subscription.ops_notify[0].protocol == "lambda" &&
      aws_lambda_permission.ops_notify[0].principal == "sns.amazonaws.com" &&
      aws_lambda_permission.ops_notify[0].source_arn == aws_sns_topic.ops.arn &&
      aws_sns_topic_subscription.ops_notify[0].topic_arn == aws_sns_topic.ops.arn
    )
    error_message = "ops_discord_enabled subscribes the notifier to the ops topic, invocable only by that topic"
  }
}

# The usage rollup reads only the API's log and writes only USAGE# items.
run "usage_rollup_is_scoped_and_off_by_default" {
  command = plan

  assert {
    condition     = length(aws_cloudwatch_event_rule.usage_rollup) == 0 && length(aws_lambda_permission.usage_rollup) == 0
    error_message = "the rollup is not scheduled until the boundary's UsageQuery grant is applied (usage_rollup_enabled)"
  }

  assert {
    condition = anytrue([
      for st in data.aws_iam_policy_document.usage_rollup.statement :
      toset(st.actions) == toset(["logs:StartQuery", "logs:GetQueryResults"]) &&
      toset(st.resources) == toset([
        "arn:aws:logs:us-east-2:111111111111:log-group:/aws/lambda/lookout-staging-api",
        "arn:aws:logs:us-east-2:111111111111:log-group:/aws/lambda/lookout-staging-api:*",
      ])
    ])
    error_message = "the rollup may query and read results only on the API's log group, the one the boundary's UsageQuery statement names"
  }

  # Only StopQuery, which has no resource type, is on *.
  assert {
    condition = alltrue([
      for st in data.aws_iam_policy_document.usage_rollup.statement :
      !contains(st.resources, "*") || toset(st.actions) == toset(["logs:StopQuery"])
    ])
    error_message = "no rollup permission but logs:StopQuery may be granted on *"
  }

  assert {
    condition = alltrue([
      for st in data.aws_iam_policy_document.usage_rollup.statement :
      !anytrue([for a in st.actions : startswith(a, "dynamodb:")]) || (
        toset(st.actions) == toset(["dynamodb:PutItem"]) &&
        anytrue([for c in st.condition : c.variable == "dynamodb:LeadingKeys" && toset(c.values) == toset(["USAGE#*"])])
      )
    ])
    error_message = "the rollup may only put USAGE# items"
  }

  assert {
    condition = (
      nonsensitive(module.usage_rollup.environment["LOOKOUT_USAGE_LOG_GROUP"]) == "/aws/lambda/lookout-staging-api" &&
      nonsensitive(module.api.environment["LOOKOUT_METRIC_NAMESPACE"]) == "Lookout/lookout-staging"
    )
    error_message = "the rollup reads the API's log and the API meters usage into the stack's namespace"
  }

  # One failed daily run is enough to alarm: one hour-long period, not two consecutive 5-minute ones.
  assert {
    condition = (
      !contains(keys(local.errored_functions), "usage-rollup") &&
      aws_cloudwatch_metric_alarm.usage_rollup_errors.dimensions == tomap({ FunctionName = module.usage_rollup.function_name }) &&
      aws_cloudwatch_metric_alarm.usage_rollup_errors.metric_name == "Errors" &&
      aws_cloudwatch_metric_alarm.usage_rollup_errors.period == 3600 &&
      aws_cloudwatch_metric_alarm.usage_rollup_errors.evaluation_periods == 1 &&
      aws_cloudwatch_metric_alarm.usage_rollup_errors.alarm_actions == toset([aws_sns_topic.ops.arn]) &&
      aws_cloudwatch_metric_alarm.usage_rollup_errors.ok_actions == toset([aws_sns_topic.ops.arn]) &&
      aws_lambda_function_event_invoke_config.usage_rollup.maximum_retry_attempts == 1
    )
    error_message = "a single failed rollup run raises usage-rollup-errors on the ops topic"
  }
}

run "usage_rollup_enabled_schedules_it_daily" {
  command = plan

  variables {
    usage_rollup_enabled = true
  }

  assert {
    condition = (
      aws_cloudwatch_event_rule.usage_rollup[0].schedule_expression == "cron(20 0 * * ? *)" &&
      aws_lambda_permission.usage_rollup[0].principal == "events.amazonaws.com"
    )
    error_message = "usage_rollup_enabled schedules the rollup once a day, after midnight UTC"
  }
}

# The dashboard waits on the deploy role's grants (infra/account/deploy.tf).
run "ops_dashboard_is_off_by_default" {
  command = plan

  assert {
    condition     = length(aws_cloudwatch_dashboard.ops) == 0 && length(aws_cloudwatch_log_group.container_insights) == 0
    error_message = "no dashboard or Container Insights log group until the deploy role's grants are applied"
  }

  assert {
    condition     = !contains(module.ops_notify.environment_keys, "LOOKOUT_DASHBOARD_URL")
    error_message = "the notifier links no dashboard that does not exist"
  }
}

run "ops_dashboard_names_every_alarm" {
  command = plan

  variables {
    engine_image_ref      = "0123456789abcdef0123456789abcdef01234567"
    ops_dashboard_enabled = true
  }

  assert {
    condition     = aws_cloudwatch_dashboard.ops[0].dashboard_name == "lookout-staging-ops"
    error_message = "the dashboard is lookout-<env>-ops, inside the deploy role's dashboard/lookout-<env>-* grant"
  }

  # Every alarm resource in the stack, so a new one cannot be left off the alarm row.
  assert {
    condition = toset(local.ops_alarm_names) == toset(concat(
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
    )) && length(local.ops_alarm_names) == 27
    error_message = "the dashboard's alarm row lists every alarm in the stack except alert-undelivered (27 with an engine)"
  }

  assert {
    condition = alltrue([
      for row in local.dashboard_rows : sum([for w in row : w.width]) <= 24
    ]) && length(local.dashboard_rows) == 9
    error_message = "every widget fits the 24-column grid, in the ADR's seven sections (the API's route rankings and usage take two rows each)"
  }

  # Both gauges behind the monitors-* alarms, on one graph.
  assert {
    condition = length([
      for w in flatten(local.dashboard_rows) : w if w.type == "metric" && try(
        [for m in w.properties.metrics : m[1]] == ["EngineNetworkWatching", "MonitorsEnabled", "MonitorsExcluded", "MonitorsEngineRejected"],
        false,
      )
    ]) == 1
    error_message = "the dashboard graphs the monitors the compiler left out and those the engine rejected"
  }

  # Routes ranked both ways, so a slow route without errors is not cut by the limit behind failing ones.
  assert {
    condition = (
      length([for w in flatten(local.dashboard_rows) : w if w.type == "log" && strcontains(w.properties.query, "| sort errors_5xx desc")]) == 1 &&
      length([for w in flatten(local.dashboard_rows) : w if w.type == "log" && strcontains(w.properties.query, "| sort p95_ms desc")]) == 1
    )
    error_message = "the dashboard ranks API routes by 5xx and, separately, by p95"
  }

  assert {
    condition     = local.container_insights_log_group == "/aws/ecs/containerinsights/lookout-staging/performance" && var.lambda_log_retention_days == 30
    error_message = "container_insights_retention_managed imports ECS's Container Insights performance group and keeps it 30 days like every other log group (the mock provider cannot plan the import itself)"
  }

  assert {
    condition     = nonsensitive(module.ops_notify.environment["LOOKOUT_DASHBOARD_URL"]) == "https://us-east-2.console.aws.amazon.com/cloudwatch/home?region=us-east-2#dashboards/dashboard/lookout-staging-ops"
    error_message = "each Discord post links the ops dashboard once it exists"
  }
}

# The API's addresses (var.public_api_url, infra/account/api_domain.tf). The execute-api address is the public one
# until public_api_url names another, and it keeps answering either way.
run "public_api_url_defaults_to_the_execute_api_address" {
  command = plan

  assert {
    condition     = nonsensitive(module.api.environment["LOOKOUT_OAUTH_ISSUER"]) == "https://mockapi.execute-api.us-east-2.amazonaws.com" && output.public_api_url == "https://mockapi.execute-api.us-east-2.amazonaws.com"
    error_message = "without public_api_url the API names its execute-api address"
  }
}

run "public_api_url_reaches_the_api_but_not_the_alert_path" {
  command = plan

  variables {
    public_api_url = "https://api.example.com"
  }

  assert {
    condition     = nonsensitive(module.api.environment["LOOKOUT_OAUTH_ISSUER"]) == "https://api.example.com" && output.public_api_url == "https://api.example.com"
    error_message = "the API names public_api_url as its address: discovery, the MCP endpoint, /connect, start.md and llms.txt all follow LOOKOUT_OAUTH_ISSUER"
  }

  assert {
    condition     = output.alert_ingest_url == "https://mockapi.execute-api.us-east-2.amazonaws.com/internal/alerts" && output.api_endpoint == "https://mockapi.execute-api.us-east-2.amazonaws.com"
    error_message = "the engine's alert URL stays on the execute-api address, which it signs for"
  }

  assert {
    condition     = aws_apigatewayv2_api.control.disable_execute_api_endpoint == false
    error_message = "the execute-api address keeps answering beside the custom domain: installed commands, team tokens, alerts and Stripe deliveries name it"
  }
}

run "public_api_url_rejects_a_trailing_slash" {
  command = plan

  variables {
    public_api_url = "https://api.example.com/"
  }

  expect_failures = [var.public_api_url]
}

run "public_api_url_rejects_a_path" {
  command = plan

  variables {
    public_api_url = "https://api.example.com/v1"
  }

  expect_failures = [var.public_api_url]
}

run "public_api_url_rejects_http" {
  command = plan

  variables {
    public_api_url = "http://api.example.com"
  }

  expect_failures = [var.public_api_url]
}
