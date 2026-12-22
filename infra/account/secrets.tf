# Secret material for each environment, owned by the administrator who applies this root rather
# than by infra/, so the deploy role never holds it:
#
#   alias/lookout-<env>-channel-secrets   team channel secrets: API encrypts, router decrypts
#   alias/lookout-<env>-parameters        the two SecureString parameters below
#   /lookout-<env>/api/secret-key         the API's data key, generated here write-only
#   /lookout-<env>/engine/rpc-url         the engine's RPC URL; placeholder here, real value set
#                                         by hand (docs/self-hosting.md)
#
# Each key has an explicit key policy rather than the default one:
#   - Administrators use and administer it through IAM as usual, except the CI roles and the
#     workload roles, which the account-root statement excludes by principal ARN.
#   - The named workload roles may use it for exactly their operations. The grant goes through
#     the account root with a principal-ARN condition, because the roles do not exist until
#     infra/ is applied; their own role policies must allow the same, so both sides must agree.
#   - The CI roles get kms:DescribeKey only (infra/ looks the key up by alias), and an explicit
#     Deny of everything else, so neither the deploy nor the plan role can use, re-point,
#     re-policy or delete the key, whatever their IAM policies say.

locals {
  # Must match the role names and path infra/ creates (infra/tests/stack.tftest.hcl,
  # "workload_role_names_match_the_key_policies").
  key_users = {
    for env, e in local.envs : env => {
      api              = "${local.iam}:role/lookout-${env}-workload/lookout-${env}-api"
      router           = "${local.iam}:role/lookout-${env}-workload/lookout-${env}-router"
      engine_execution = "${local.iam}:role/lookout-${env}-workload/lookout-${env}-engine-execution"
      billing_sweeper  = "${local.iam}:role/lookout-${env}-workload/lookout-${env}-billing-sweeper"
      ops_notify       = "${local.iam}:role/lookout-${env}-workload/lookout-${env}-ops-notify"
    }
  }

  ci_role_pattern       = "${local.iam}:role/lookout-*-gha-*"
  workload_role_pattern = "${local.iam}:role/lookout-*-workload/*"

  key_grants = {
    for pair in setproduct(keys(local.envs), ["channel-secrets", "parameters"]) : "${pair[0]}/${pair[1]}" => {
      env  = pair[0]
      kind = pair[1]
      uses = pair[1] == "channel-secrets" ? [
        { sid = "ApiEncryptsAndDecrypts", principal = local.key_users[pair[0]].api, actions = ["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey"] },
        { sid = "RouterDecrypts", principal = local.key_users[pair[0]].router, actions = ["kms:Decrypt"] },
        ] : [
        { sid = "ApiReadsItsDataKey", principal = local.key_users[pair[0]].api, actions = ["kms:Decrypt"] },
        { sid = "EngineReadsItsRpcUrl", principal = local.key_users[pair[0]].engine_execution, actions = ["kms:Decrypt"] },
        # The duplicate-cleanup sweeper reads the Stripe API key parameter (infra/billing.tf); its own role
        # policy narrows the decrypt to that parameter's encryption context.
        { sid = "BillingSweeperReadsTheStripeKey", principal = local.key_users[pair[0]].billing_sweeper, actions = ["kms:Decrypt"] },
        # The ops notifier reads the #alerts Discord webhook parameter below; its own role
        # policy narrows the decrypt to that parameter's encryption context.
        { sid = "OpsNotifierReadsTheDiscordWebhook", principal = local.key_users[pair[0]].ops_notify, actions = ["kms:Decrypt"] },
      ]
    }
  }
}

data "aws_iam_policy_document" "key" {
  for_each = local.key_grants

  statement {
    sid       = "AdministerThroughIamExceptCiAndWorkloads"
    actions   = ["kms:*"]
    resources = ["*"]

    principals {
      type        = "AWS"
      identifiers = ["arn:${local.partition}:iam::${var.aws_account_id}:root"]
    }

    condition {
      test     = "ArnNotLike"
      variable = "aws:PrincipalArn"
      values   = [local.ci_role_pattern, local.workload_role_pattern]
    }
  }

  dynamic "statement" {
    for_each = each.value.uses
    content {
      sid       = statement.value.sid
      actions   = statement.value.actions
      resources = ["*"]

      principals {
        type        = "AWS"
        identifiers = ["arn:${local.partition}:iam::${var.aws_account_id}:root"]
      }

      condition {
        test     = "ArnEquals"
        variable = "aws:PrincipalArn"
        values   = [statement.value.principal]
      }
    }
  }

  statement {
    sid       = "CiDescribesOnly"
    actions   = ["kms:DescribeKey"]
    resources = ["*"]

    principals {
      type        = "AWS"
      identifiers = ["arn:${local.partition}:iam::${var.aws_account_id}:root"]
    }

    condition {
      test     = "ArnLike"
      variable = "aws:PrincipalArn"
      values   = [local.ci_role_pattern]
    }
  }

  statement {
    sid         = "CiNeverUsesOrAdministers"
    effect      = "Deny"
    not_actions = ["kms:DescribeKey"]
    resources   = ["*"]

    principals {
      type        = "AWS"
      identifiers = ["*"]
    }

    condition {
      test     = "ArnLike"
      variable = "aws:PrincipalArn"
      values   = [local.ci_role_pattern]
    }
  }
}

resource "aws_kms_key" "secrets" {
  for_each = local.key_grants

  description             = "lookout-${each.value.env} ${each.value.kind == "channel-secrets" ? "team channel secrets" : "SSM SecureString parameters"}"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  policy                  = data.aws_iam_policy_document.key[each.key].json

  tags = { Environment = each.value.env }

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_kms_alias" "secrets" {
  for_each = local.key_grants

  name          = "alias/lookout-${each.value.env}-${each.value.kind}"
  target_key_id = aws_kms_key.secrets[each.key].key_id
}

# The API's data key for its channel-secret cipher (src/secrets/cipher.ts), generated
# ephemerally and written through value_wo: never in state, a plan or the Lambda environment.
# key_id is the alias name, as SSM records it when an administrator writes
# with --key-id alias/...; SSM keeps whichever form the last writer gave, and the provider
# compares it literally. It is also ignored after creation, so an adopted parameter recorded
# under the key ARN, or a later hand write, never plans a PutParameter. Changing the key of an
# existing parameter means re-writing its value, which is a deliberate change, not a plan diff.
#
# value_wo_version is ignored after creation: a new key cannot decrypt channel secrets stored
# under the old one, so rotating it is a deliberate re-encryption change, never a version bump.
# Ignoring it also keeps an adopted parameter's value (adopt_existing_secrets) from being
# overwritten on import.
ephemeral "random_password" "api_secret_key" {
  for_each = local.envs

  length  = 32
  special = false
}

resource "aws_ssm_parameter" "api_secret_key" {
  for_each = local.envs

  name             = "/lookout-${each.key}/api/secret-key"
  description      = "Base64 data key for the API's channel-secret cipher. Written once by OpenTofu, never read back."
  type             = "SecureString"
  key_id           = aws_kms_alias.secrets["${each.key}/parameters"].name
  value_wo         = base64encode(ephemeral.random_password.api_secret_key[each.key].result)
  value_wo_version = 1
  tags             = { Environment = each.key }

  lifecycle {
    ignore_changes = [value_wo_version, key_id]
  }
}

# The engine's RPC URL embeds a provider API key. Created with a write-only placeholder; the
# real value is set once by hand (docs/self-hosting.md). value_wo_version and the
# description are ignored after creation, so neither a version bump nor adopting an earlier
# revision's parameter (whose description differs) ever writes the placeholder over it.
resource "aws_ssm_parameter" "engine_rpc_url" {
  for_each = local.envs

  name             = "/lookout-${each.key}/engine/rpc-url"
  description      = "Engine RPC URL (with API key). Value set out of band."
  type             = "SecureString"
  key_id           = aws_kms_alias.secrets["${each.key}/parameters"].name
  value_wo         = "unset"
  value_wo_version = 1
  tags             = { Environment = each.key }

  lifecycle {
    ignore_changes = [value_wo_version, key_id, description]
  }
}

# The Discord webhook of the #alerts channel, where the ops notifier posts CloudWatch alarms.
# The URL is itself the credential. Created with a write-only placeholder; the real
# value is set once by hand (docs/self-hosting.md).
# Until then the notifier stays unsubscribed (infra/ ops_discord_enabled = false).
resource "aws_ssm_parameter" "ops_discord_webhook" {
  for_each = local.envs

  name             = "/lookout-${each.key}/ops/discord-webhook"
  description      = "Discord webhook URL of the #alerts channel for ops alarms. Value set out of band."
  type             = "SecureString"
  key_id           = aws_kms_alias.secrets["${each.key}/parameters"].name
  value_wo         = "unset"
  value_wo_version = 1
  tags             = { Environment = each.key }

  lifecycle {
    ignore_changes = [value_wo_version, key_id, description]
  }
}

# --- Adopting an earlier revision's secrets ---
# Earlier revisions of infra/ created these keys, aliases and parameters in the environment's
# own state. adopt_existing_secrets imports them here instead of creating new ones, so the keys
# keep their IDs (and every ciphertext stays decryptable) and the parameters keep their values.
# Remove them from the environment's state (tofu state rm) first, so it does not destroy them.

locals {
  adopted_keys = merge([
    for env, ids in var.adopt_existing_secrets : {
      "${env}/channel-secrets" = ids.channel_secrets_key_id
      "${env}/parameters"      = ids.parameters_key_id
    }
  ]...)
}

import {
  for_each = local.adopted_keys
  to       = aws_kms_key.secrets[each.key]
  id       = each.value
}

import {
  for_each = local.adopted_keys
  to       = aws_kms_alias.secrets[each.key]
  id       = "alias/lookout-${replace(each.key, "/", "-")}"
}

import {
  for_each = var.adopt_existing_secrets
  to       = aws_ssm_parameter.api_secret_key[each.key]
  id       = "/lookout-${each.key}/api/secret-key"
}

import {
  for_each = var.adopt_existing_secrets
  to       = aws_ssm_parameter.engine_rpc_url[each.key]
  id       = "/lookout-${each.key}/engine/rpc-url"
}
