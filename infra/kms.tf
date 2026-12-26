# Secret material is administrator-owned (infra/account/secrets.tf, applied in
# docs/self-hosting.md), not created by this stack:
#
#   alias/lookout-<env>-channel-secrets   KMS key for team channel secrets
#   alias/lookout-<env>-parameters        KMS key for the SecureString parameters below
#   /lookout-<env>/api/secret-key         the API's data key, generated write-only
#   /lookout-<env>/engine/rpc-url         the engine's RPC URL, set by hand (docs/self-hosting.md)
#   /lookout-<env>/api/stripe-api-key     the API's restricted Stripe key, set by hand (docs/self-hosting.md)
#   /lookout-<env>/api/stripe-webhook-secret  the Stripe webhook signing secret (account/stripe.tf)
#   /lookout-<env>/api/workos-api-key     the WorkOS API key DELETE /v1/me deletes users with, set by hand
#
# Both keys have explicit key policies that give the CI roles DescribeKey only, so the identity
# that deploys this stack can neither use nor administer them, and cannot read any
# of these parameters. The workload roles get their use grants from the key policies and from their own
# role policies here; both must allow.
#
# Only the key ARNs are looked up (DescribeKey); the parameter ARNs are fixed by name.

data "aws_kms_key" "channel_secrets" {
  key_id = "alias/${local.name}-channel-secrets"
}

data "aws_kms_key" "parameters" {
  key_id = "alias/${local.name}-parameters"
}

locals {
  parameter_arn_prefix = "arn:${local.partition}:ssm:${var.aws_region}:${local.account_id}:parameter"

  api_secret_key_parameter = {
    name = "/${local.name}/api/secret-key"
    arn  = "${local.parameter_arn_prefix}/${local.name}/api/secret-key"
  }

  engine_rpc_url_parameter = {
    name = "/${local.name}/engine/rpc-url"
    arn  = "${local.parameter_arn_prefix}/${local.name}/engine/rpc-url"
  }

  # Stripe. infra/account/stripe.tf creates both once the environment is in its
  # stripe_environments; until then the grant below names parameters that do not exist yet.
  stripe_parameters = {
    api_key        = { name = "/${local.name}/api/stripe-api-key", arn = "${local.parameter_arn_prefix}/${local.name}/api/stripe-api-key" }
    webhook_secret = { name = "/${local.name}/api/stripe-webhook-secret", arn = "${local.parameter_arn_prefix}/${local.name}/api/stripe-webhook-secret" }
  }

  # Account deletion. Set by hand, like the Stripe key; until it exists DELETE /v1/me answers 503.
  workos_api_key_parameter = {
    name = "/${local.name}/api/workos-api-key"
    arn  = "${local.parameter_arn_prefix}/${local.name}/api/workos-api-key"
  }
}
