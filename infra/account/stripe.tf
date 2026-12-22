# Stripe billing objects per environment: one product and one recurring price per
# paid plan, the products' image, the webhook endpoint, the Billing Portal configuration, and two
# SecureString parameters for the API.
#
#   /lookout-<env>/api/stripe-webhook-secret   the endpoint's signing secret, written here once
#   /lookout-<env>/api/stripe-api-key          the API's restricted key: placeholder here, real
#                                              value set by hand (docs/self-hosting.md)
#
# Why this root and not infra/: Stripe returns the signing secret only when the endpoint is
# created, and the provider keeps it in state. infra/'s state is readable by the pull request
# plan role, which any branch author can drive, and the deploy role may not use the parameters
# key (secrets.tf). This root's state is administrator-only and already holds the secret
# material, so the endpoint and its secret live here, and an administrator applies them with a
# Stripe key passed as an ephemeral variable (never in state, a plan file or CI).
#
# Only environments in stripe_environments get any of this, and each needs its key in
# stripe_api_keys. The provider is configured for every environment in the account so that
# removing one from stripe_environments can still destroy its objects; an environment with no
# key gets a placeholder that is never used, because none of its Stripe resources exist.
#
# Price IDs never leave Stripe: the API finds a price by lookup_key (List Prices), so staging and
# prod differ only in their keys. Changing a price's amount, currency or interval replaces it:
# the new price is created first and takes the lookup_key over (transfer_lookup_key), then the
# old one is deactivated (Stripe cannot delete a price; the provider's destroy sets active=false).

locals {
  stripe_envs = { for env in var.stripe_environments : env => local.envs[env] }

  # Each environment's Stripe mode (variables.tf, stripe_modes): test unless listed, prod always live.
  stripe_default_modes = { for env in keys(var.environments) : env => env == "prod" ? "live" : "test" }
  stripe_modes         = { for env in keys(var.environments) : env => lookup(var.stripe_modes, env, local.stripe_default_modes[env]) }

  stripe_prices = {
    for pair in setproduct(keys(local.stripe_envs), keys(var.stripe_plans)) : "${pair[0]}/${pair[1]}" => merge(
      var.stripe_plans[pair[1]],
      { env = pair[0], plan = pair[1] },
    )
  }

  # Nothing else is subscribed; the handler ignores what it does not know,
  # but a narrower list keeps Stripe from retrying events nobody reads.
  stripe_webhook_events = [
    "checkout.session.completed",
    "checkout.session.expired",
    "checkout.session.async_payment_succeeded",
    "checkout.session.async_payment_failed",
    "customer.subscription.created",
    "customer.subscription.updated",
    "customer.subscription.deleted",
    "customer.subscription.paused",
    "customer.subscription.resumed",
    "invoice.paid",
    "invoice.payment_failed",
    "refund.updated",
    "refund.failed",
  ]

  # The Dalmatian mark, rendered from usedalmatian.com's favicon and kept here because the
  # provider uploads from a local path (docs/assets/README.md).
  stripe_product_image_path = "${path.module}/../../docs/assets/dalmatian-icon-512.png"
}

# The mode each environment's Stripe objects in state were created in, kept for every environment
# in the account so that it still guards an environment being switched off. Its postcondition
# stops any plan whose stripe_modes entry differs from the record, and providers.tf gives the
# environment's provider its key only when they agree. The way through: switch the environment off in its old mode, list it in
# stripe_mode_transitions and replace the record while it is off, then switch it on in the new mode
# with it taken out of stripe_mode_transitions. modules/stripe-mode explains the rest.
module "stripe_mode" {
  source = "./modules/stripe-mode"

  environments  = keys(var.environments)
  enabled       = var.stripe_environments
  modes         = local.stripe_modes
  initial_modes = local.stripe_default_modes
  transitions   = var.stripe_mode_transitions
}

# The product image Checkout and the portal show beside the plan. Stripe needs a public
# URL, and this root hosts nothing, so the image is uploaded to each environment's own Stripe
# account through the Files API and published with a file link (files.stripe.com/links/...), which
# needs no hosting of ours. The purpose is business_logo because Stripe allows file links only for
# a short list of purposes, and that is the one meant for a brand image.
#
# The file is docs/assets/dalmatian-icon-512.png (docs/assets/README.md). The provider takes the
# path as a write-only argument, so a changed image is invisible to a plan by itself:
# terraform_data.stripe_product_image holds the image's hash, and replacing it replaces the file,
# which replaces the link (its file is ForceNew) and updates every product's images in place.
# Stripe cannot delete a file or a file link; a replaced or destroyed one stays in the account,
# unreferenced, and only leaves OpenTofu's state.
#
# The OpenTofu key needs Files: Write for both (docs/self-hosting.md).
resource "terraform_data" "stripe_product_image" {
  for_each = local.stripe_envs

  input = filesha256(local.stripe_product_image_path)
}

resource "stripe_file" "product_image" {
  for_each = local.stripe_envs
  provider = stripe.env[each.key]

  purpose = "business_logo"
  file    = local.stripe_product_image_path

  lifecycle {
    replace_triggered_by = [terraform_data.stripe_product_image[each.key]]
  }
}

# No expires_at: the link lives as long as the products show it.
resource "stripe_file_link" "product_image" {
  for_each = local.stripe_envs
  provider = stripe.env[each.key]

  file = stripe_file.product_image[each.key].id

  metadata = {
    lookout_asset = "product_image"
    environment   = each.key
    managed_by    = "opentofu:lookout-api/infra/account"
  }
}

resource "stripe_product" "plan" {
  for_each = local.stripe_prices
  provider = stripe.env[each.value.env]

  name        = each.value.name
  description = each.value.description
  tax_code    = each.value.tax_code
  images      = [stripe_file_link.product_image[each.value.env].url]
  active      = true

  metadata = {
    lookout_plan = each.value.plan
    environment  = each.value.env
    managed_by   = "opentofu:lookout-api/infra/account"
  }
}

resource "stripe_price" "plan" {
  for_each = local.stripe_prices
  provider = stripe.env[each.value.env]

  product             = stripe_product.plan[each.key].id
  currency            = each.value.currency
  unit_amount         = each.value.unit_amount
  lookup_key          = each.value.lookup_key
  transfer_lookup_key = true # write-only in the provider: sent at create, never in plan or state
  active              = true

  recurring {
    interval = each.value.interval
  }

  # The API reads lookout_plan to keep syncing subscriptions on a replaced price, which has lost
  # its lookup_key (src/domain/billing.ts, planFor). Keep it.
  metadata = {
    lookout_plan = each.value.plan
    environment  = each.value.env
    managed_by   = "opentofu:lookout-api/infra/account"
  }

  lifecycle {
    create_before_destroy = true
  }
}

# The API's route on the environment's own HTTP API, the same API whose ID
# alert_api_ids already records for the engine's alert route.
resource "stripe_webhook_endpoint" "api" {
  for_each = local.stripe_envs
  provider = stripe.env[each.key]

  url            = "https://${var.alert_api_ids[each.key]}.execute-api.${var.aws_region}.amazonaws.com/webhooks/stripe"
  enabled_events = local.stripe_webhook_events
  description    = "${each.value.name} API: plan changes from Checkout and Billing"

  metadata = {
    environment = each.key
    managed_by  = "opentofu:lookout-api/infra/account"
  }

  lifecycle {
    precondition {
      condition     = contains(keys(var.alert_api_ids), each.key)
      error_message = "${each.key} has no alert_api_ids entry: the webhook URL is built from the environment's HTTP API ID."
    }
  }
}

# The Billing Portal configuration POST /v1/teams/{team}/billing-portal opens:
# cancel at the end of the paid period, update the card, and see invoices. No plan switching, no
# pause and no customer-detail edits until pricing exists. Every subscription change the portal
# makes reaches the API through customer.subscription.* on the endpoint above.
#
# The API never holds the configuration's ID. Like a price by lookup_key, it lists the active
# configurations and takes the one whose metadata lookout_portal is "api"
# (src/billing/stripe.ts, PORTAL_CONFIGURATION_METADATA), and it refuses to open a portal when
# there is none rather than fall back to the account's default configuration, which is
# Dashboard-managed.
#
# The provider manages the object as a resource, which keeps it in this root with the products and endpoint: the same
# administrator apply and ephemeral key, and drift shows on every plan. The OpenTofu key needs
# Customer portal: Write for it (docs/self-hosting.md).
resource "stripe_billing_portal_configuration" "api" {
  for_each = local.stripe_envs
  provider = stripe.env[each.key]

  name   = "${each.value.name} API"
  active = true

  # The headline above the portal: the product name and the tagline of usedalmatian.com.
  # No terms of service or privacy policy URL: there are no published ones to link, and a
  # placeholder link would be worse than none. Add them here when they exist.
  business_profile = {
    headline = "Dalmatian: contract monitoring, set up by your coding agent"
  }

  # Off, and pinned off: Stripe's hosted login page would let anyone with the customer's email open
  # this portal without the API's team-membership check. Left unset, the attribute is computed, so
  # turning it on out of band would never show as drift.
  login_page = { enabled = false }

  features = {
    invoice_history       = { enabled = true }
    payment_method_update = { enabled = true }

    # At period end: the team keeps the plan it paid for until the period ends, then Stripe
    # deletes the subscription and the sync moves the team back to the free plan. Nothing is
    # prorated or refunded. The portal also lets the person undo the cancellation until then.
    subscription_cancel = {
      enabled            = true
      mode               = "at_period_end"
      proration_behavior = "none"
    }

    subscription_update = { enabled = false }
    subscription_pause  = { enabled = false }
    customer_update     = { enabled = false }
  }

  metadata = {
    lookout_portal = "api"
    environment    = each.key
    managed_by     = "opentofu:lookout-api/infra/account"
  }
}

# The signing secret is only ever written by creating this parameter, never by updating it.
# AWS provider 6.x sends KeyId on create whenever key_id is set, but on update only when key_id
# itself changes, and PutParameter without KeyId encrypts with the account's default key. An
# in-place overwrite on rotation could therefore move the secret off the parameters key. So the
# parameter is replaced whenever the endpoint is (rotation, or a change of api_version or
# connect), and the create carries the parameters key explicitly.
#
# SSM refuses to recreate a name for 30 seconds after deleting it, and the provider does not
# retry that. time_sleep.stripe_webhook_secret_release sits between the two: OpenTofu destroys
# a dependent before its dependency, so a replacement deletes this parameter, then destroys the
# sleep (waiting destroy_duration), and only then recreates the sleep and this parameter.
#
# The secret is in this root's state through the endpoint resource; it is never in this
# parameter's state.
resource "time_sleep" "stripe_webhook_secret_release" {
  for_each = local.stripe_envs

  destroy_duration = "35s"

  triggers = {
    endpoint_id = stripe_webhook_endpoint.api[each.key].id
  }
}

resource "aws_ssm_parameter" "stripe_webhook_secret" {
  for_each = local.stripe_envs

  name             = "/${each.value.name}/api/stripe-webhook-secret"
  description      = "Signing secret of the Stripe webhook endpoint ${each.value.name} receives on /webhooks/stripe. Written by OpenTofu (infra/account/stripe.tf)."
  type             = "SecureString"
  key_id           = aws_kms_alias.secrets["${each.key}/parameters"].name
  value_wo         = stripe_webhook_endpoint.api[each.key].secret
  value_wo_version = 1
  tags             = { Environment = each.key }

  depends_on = [time_sleep.stripe_webhook_secret_release]

  lifecycle {
    replace_triggered_by = [stripe_webhook_endpoint.api[each.key].id]
  }
}

# The API's restricted key (permissions in docs/self-hosting.md). Created with a write-only
# placeholder like the engine RPC URL in secrets.tf; the real value is set once by hand. The
# value_wo_version and description are ignored after creation, so no later apply writes the
# placeholder over it.
resource "aws_ssm_parameter" "stripe_api_key" {
  for_each = local.stripe_envs

  name             = "/${each.value.name}/api/stripe-api-key"
  description      = "Restricted Stripe API key for the ${each.value.name} API. Value set out of band (docs/self-hosting.md)."
  type             = "SecureString"
  key_id           = aws_kms_alias.secrets["${each.key}/parameters"].name
  value_wo         = "unset"
  value_wo_version = 1
  tags             = { Environment = each.key }

  lifecycle {
    ignore_changes = [value_wo_version, key_id, description]
  }
}
