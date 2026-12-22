# Offline plan tests for stripe.tf. The Stripe provider is the real one with a placeholder key:
# planning a create makes no Stripe call, so this checks the configuration the provider would
# send, not a mock of it. AWS is set up as in roles.tftest.hcl.
#   cd infra/account && tofu init -backend=false && tofu test

provider "aws" {
  region                      = "us-east-2"
  access_key                  = "test"
  secret_key                  = "test"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
}

override_data {
  target = data.aws_iam_openid_connect_provider.github
  values = {
    arn = "arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com"
  }
}

variables {
  aws_account_id      = "111111111111"
  aws_region          = "us-east-2"
  tfstate_bucket      = "lookout-tfstate-111111111111-us-east-2"
  tfstate_kms_key_arn = "arn:aws:kms:us-east-2:111111111111:key/00000000-0000-0000-0000-000000000000"
  environments = {
    staging = { pull_request_plans = true }
    prod    = { pull_request_plans = false }
  }
  alert_api_ids       = { staging = "abc123defg", prod = "zzz999yyyy" }
  stripe_environments = []
  stripe_api_keys     = {}
  # Pinned to their defaults: tofu test also loads terraform.tfvars, whose modes change during the
  # live cutover (docs/self-hosting.md).
  stripe_modes            = {}
  stripe_mode_transitions = []
  # The API address has its own tests (api_domain.tftest.hcl).
  api_domains = {}
}

run "no_stripe_objects_until_an_environment_is_named" {
  command = plan

  assert {
    condition = (length(stripe_product.plan) + length(stripe_price.plan) + length(stripe_webhook_endpoint.api)
      + length(stripe_billing_portal_configuration.api)
      + length(stripe_file.product_image) + length(stripe_file_link.product_image) + length(terraform_data.stripe_product_image)
    + length(aws_ssm_parameter.stripe_webhook_secret) + length(aws_ssm_parameter.stripe_api_key)) == 0
    error_message = "with no stripe_environments, nothing Stripe-related is planned and no key is needed"
  }
}

run "staging_catalogue_and_endpoint" {
  command = plan

  variables {
    stripe_environments = ["staging"]
    stripe_api_keys     = { staging = "rk_test_placeholder" }
  }

  assert {
    condition     = keys(stripe_price.plan) == ["staging/pro"] && keys(stripe_webhook_endpoint.api) == ["staging"]
    error_message = "staging alone gets the pro price and one endpoint; prod gets nothing"
  }

  assert {
    condition = (
      stripe_price.plan["staging/pro"].lookup_key == "lookout_pro_monthly" &&
      stripe_price.plan["staging/pro"].currency == "usd" &&
      stripe_price.plan["staging/pro"].unit_amount == 9900 &&
      stripe_price.plan["staging/pro"].recurring[0].interval == "month"
    )
    # transfer_lookup_key is write-only in provider 0.3.1 (read from configuration at create,
    # cleared from plan and state), so the plan cannot show it.
    error_message = "the price is monthly and carries the lookup_key the API finds it by"
  }

  assert {
    condition     = stripe_product.plan["staging/pro"].tax_code == "txcd_10103001" && stripe_product.plan["staging/pro"].metadata.lookout_plan == "pro"
    error_message = "the product carries a tax code (Managed Payments needs one) and names its plan"
  }

  assert {
    # Checkout and the portal show these; the lookup_key above stays lookout_pro_monthly.
    condition     = stripe_product.plan["staging/pro"].name == "Dalmatian Pro" && stripe_product.plan["staging/pro"].description == "Dalmatian smart contract monitoring, Pro plan: 100 monitors."
    error_message = "the product is named for Dalmatian (usedalmatian.com)"
  }

  assert {
    condition     = stripe_webhook_endpoint.api["staging"].url == "https://abc123defg.execute-api.us-east-2.amazonaws.com/webhooks/stripe"
    error_message = "the endpoint is staging's own HTTP API, /webhooks/stripe"
  }

  assert {
    condition = toset(stripe_webhook_endpoint.api["staging"].enabled_events) == toset([
      "checkout.session.completed", "checkout.session.expired",
      "checkout.session.async_payment_succeeded", "checkout.session.async_payment_failed",
      "customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted",
      "customer.subscription.paused", "customer.subscription.resumed",
      "invoice.paid", "invoice.payment_failed",
      "refund.updated", "refund.failed",
    ]) && length(stripe_webhook_endpoint.api["staging"].enabled_events) == 13
    error_message = "the endpoint subscribes exactly the handler's events, never '*'"
  }

  assert {
    condition = (
      aws_ssm_parameter.stripe_webhook_secret["staging"].name == "/lookout-staging/api/stripe-webhook-secret" &&
      aws_ssm_parameter.stripe_webhook_secret["staging"].type == "SecureString" &&
      aws_ssm_parameter.stripe_webhook_secret["staging"].key_id == "alias/lookout-staging-parameters" &&
      aws_ssm_parameter.stripe_api_key["staging"].name == "/lookout-staging/api/stripe-api-key" &&
      aws_ssm_parameter.stripe_api_key["staging"].type == "SecureString" &&
      aws_ssm_parameter.stripe_api_key["staging"].key_id == "alias/lookout-staging-parameters"
    )
    error_message = "both API parameters are SecureStrings on staging's parameters key, under /lookout-staging/api/, which the API role may read"
  }
}

# The portal: cancel, card update and invoice history; no plan switching until pricing
# exists. The API finds this configuration by lookout_portal = "api" (src/billing/stripe.ts).
run "staging_billing_portal_configuration" {
  command = plan

  variables {
    stripe_environments = ["staging"]
    stripe_api_keys     = { staging = "rk_test_placeholder" }
  }

  assert {
    condition     = keys(stripe_billing_portal_configuration.api) == ["staging"]
    error_message = "staging alone gets one portal configuration"
  }

  assert {
    condition = (
      stripe_billing_portal_configuration.api["staging"].active == true &&
      stripe_billing_portal_configuration.api["staging"].metadata.lookout_portal == "api" &&
      stripe_billing_portal_configuration.api["staging"].metadata.environment == "staging"
    )
    error_message = "the configuration is active and carries the metadata the API finds it by"
  }

  assert {
    condition = (
      stripe_billing_portal_configuration.api["staging"].features.subscription_cancel.enabled == true &&
      stripe_billing_portal_configuration.api["staging"].features.subscription_cancel.mode == "at_period_end" &&
      stripe_billing_portal_configuration.api["staging"].features.subscription_cancel.proration_behavior == "none" &&
      stripe_billing_portal_configuration.api["staging"].features.payment_method_update.enabled == true &&
      stripe_billing_portal_configuration.api["staging"].features.invoice_history.enabled == true
    )
    error_message = "the portal cancels at period end without proration, updates the card and shows invoices"
  }

  assert {
    condition = (
      stripe_billing_portal_configuration.api["staging"].features.subscription_update.enabled == false &&
      stripe_billing_portal_configuration.api["staging"].features.subscription_pause.enabled == false &&
      stripe_billing_portal_configuration.api["staging"].features.customer_update.enabled == false
    )
    error_message = "no plan switching, pausing or customer-detail edits"
  }

  assert {
    condition     = stripe_billing_portal_configuration.api["staging"].business_profile.headline == "Dalmatian: contract monitoring, set up by your coding agent"
    error_message = "the portal shows the Dalmatian headline"
  }

  # terms_of_service_url and privacy_policy_url are deliberately unset (no published pages yet).
  # Both are optional and computed in provider 0.3.1, so an unset one is unknown at plan and
  # cannot be asserted here.

  assert {
    condition     = stripe_billing_portal_configuration.api["staging"].login_page.enabled == false
    error_message = "no hosted login page: a portal opens only through the API's team-membership check, never by customer email"
  }
}

# The products' image is uploaded to the environment's own Stripe account and published
# with a file link, because Stripe needs a public URL. The link's URL
# exists only after apply, so it is overridden here to check the wiring.
run "staging_product_image" {
  command = plan

  variables {
    stripe_environments = ["staging"]
    stripe_api_keys     = { staging = "rk_test_placeholder" }
    stripe_plans = {
      pro  = { name = "Dalmatian Pro", description = "Pro", lookup_key = "lookout_pro_monthly", currency = "usd", unit_amount = 4900, interval = "month", tax_code = "txcd_10103001" }
      team = { name = "Dalmatian Team", description = "Team", lookup_key = "lookout_team_monthly", currency = "usd", unit_amount = 9900, interval = "month", tax_code = "txcd_10103001" }
    }
  }

  override_resource {
    target = stripe_file.product_image
    values = {
      id = "file_mock"
    }
  }

  override_resource {
    target = stripe_file_link.product_image
    values = {
      url = "https://files.stripe.com/links/mock"
    }
  }

  assert {
    condition     = keys(stripe_file.product_image) == ["staging"] && keys(stripe_file_link.product_image) == ["staging"]
    error_message = "one image file and one link per environment, shared by every plan"
  }

  assert {
    # business_logo is one of the purposes Stripe allows a file link for.
    condition     = stripe_file.product_image["staging"].purpose == "business_logo"
    error_message = "the image is uploaded as business_logo, so it can carry a public file link"
  }

  assert {
    # expires_at is left unset in stripe.tf (the link never expires); it is computed, so the
    # override fills it and a plan cannot show it.
    condition     = stripe_file_link.product_image["staging"].file == "file_mock" && stripe_file_link.product_image["staging"].metadata.lookout_asset == "product_image"
    error_message = "the link points at the environment's uploaded file and is marked as the product image"
  }

  assert {
    condition = alltrue([
      for k in ["staging/pro", "staging/team"] : stripe_product.plan[k].images == tolist(["https://files.stripe.com/links/mock"])
    ])
    error_message = "every plan's product shows the environment's image link, and nothing else"
  }

  assert {
    condition     = terraform_data.stripe_product_image["staging"].input == filesha256("${path.module}/../../docs/assets/dalmatian-icon-512.png")
    error_message = "the image's hash is tracked, so a changed image replaces the file even though its path is write-only"
  }
}

run "a_second_plan_gets_its_own_price" {
  command = plan

  variables {
    stripe_environments = ["staging"]
    stripe_api_keys     = { staging = "rk_test_placeholder" }
    stripe_plans = {
      pro  = { name = "Dalmatian Pro", description = "Pro", lookup_key = "lookout_pro_monthly", currency = "usd", unit_amount = 4900, interval = "month", tax_code = "txcd_10103001" }
      team = { name = "Dalmatian Team", description = "Team", lookup_key = "lookout_team_monthly", currency = "usd", unit_amount = 9900, interval = "month", tax_code = "txcd_10103001" }
    }
  }

  assert {
    condition     = toset(keys(stripe_price.plan)) == toset(["staging/pro", "staging/team"]) && length(stripe_webhook_endpoint.api) == 1
    error_message = "one product and price per plan, one endpoint per environment"
  }
}

run "rejects_an_environment_without_its_api_id" {
  command = plan

  variables {
    alert_api_ids       = {}
    stripe_environments = ["staging"]
    stripe_api_keys     = { staging = "rk_test_placeholder" }
  }

  expect_failures = [var.stripe_environments]
}

run "rejects_an_environment_without_its_key" {
  command = plan

  variables {
    stripe_environments = ["staging"]
  }

  expect_failures = [var.stripe_api_keys]
}

run "rejects_an_unknown_environment" {
  command = plan

  variables {
    environments        = { staging = { pull_request_plans = true } }
    alert_api_ids       = { staging = "abc123defg" }
    stripe_environments = ["prod"]
    stripe_api_keys     = { prod = "rk_live_placeholder" }
  }

  expect_failures = [var.stripe_environments]
}

run "rejects_a_live_key_for_staging" {
  command = plan

  variables {
    stripe_environments = ["staging"]
    stripe_api_keys     = { staging = "rk_live_placeholder" }
  }

  expect_failures = [var.stripe_api_keys]
}

run "rejects_a_test_key_for_prod" {
  command = plan

  variables {
    stripe_api_keys = { prod = "rk_test_placeholder" }
  }

  expect_failures = [var.stripe_api_keys]
}

# Stripe mode (stripe_modes): the key must be a restricted key of the environment's mode. Test is
# the default for staging, so the committed terraform.tfvars changes nothing until it says live.
run "staging_defaults_to_test_mode" {
  command = plan

  variables {
    stripe_environments = ["staging"]
    stripe_api_keys     = { staging = "rk_test_placeholder" }
  }

  assert {
    condition     = module.stripe_mode.recorded == { staging = "test", prod = "live" }
    error_message = "with no stripe_modes entry, staging's objects are recorded as test mode; prod, which is off, as live"
  }
}

# With staging recorded as live (the record replaced while it was off, tests/stripe_mode_switch.tftest.hcl),
# switching it on in live mode plans the same objects as in test mode.
run "live_mode_accepts_a_live_restricted_key" {
  command = plan

  variables {
    stripe_modes        = { staging = "live" }
    stripe_environments = ["staging"]
    stripe_api_keys     = { staging = "rk_live_placeholder" }
  }

  override_module {
    target  = module.stripe_mode
    outputs = { recorded = { staging = "live", prod = "live" } }
  }

  assert {
    condition     = keys(stripe_price.plan) == ["staging/pro"] && keys(stripe_webhook_endpoint.api) == ["staging"] && keys(stripe_billing_portal_configuration.api) == ["staging"]
    error_message = "in live mode staging plans the same catalogue, endpoint and portal"
  }
}

# Off and in stripe_mode_transitions, staging records whatever stripe_modes says. This is what the
# replacement of the record takes once the teardown is verified (docs/self-hosting.md).
run "a_transition_records_the_stripe_mode" {
  command = plan

  variables {
    stripe_modes            = { staging = "live" }
    stripe_mode_transitions = ["staging"]
  }

  assert {
    condition     = module.stripe_mode.recorded == { staging = "live", prod = "live" }
    error_message = "an environment in stripe_mode_transitions is recorded in its stripe_modes mode"
  }
}

# Off but not in stripe_mode_transitions, staging records the default, test: on the first plan its
# sandbox objects may still be in state, so a flip to live in that plan is refused
# (tests/stripe_mode_first_record.tftest.hcl; OpenTofu cannot expect a module's failure here).
run "an_environment_that_is_off_records_the_default_mode" {
  command = plan

  assert {
    condition     = module.stripe_mode.recorded == { staging = "test", prod = "live" }
    error_message = "an environment outside stripe_environments and stripe_mode_transitions is recorded in the default mode"
  }
}

run "rejects_a_transition_for_an_unknown_environment" {
  command = plan

  variables {
    stripe_mode_transitions = ["qa"]
  }

  expect_failures = [var.stripe_mode_transitions]
}

run "live_mode_rejects_a_test_key" {
  command = plan

  variables {
    stripe_modes        = { staging = "live" }
    stripe_environments = ["staging"]
    stripe_api_keys     = { staging = "rk_test_placeholder" }
  }

  override_module {
    target  = module.stripe_mode
    outputs = { recorded = { staging = "live", prod = "live" } }
  }

  expect_failures = [var.stripe_api_keys]
}

run "test_mode_named_explicitly_rejects_a_live_key" {
  command = plan

  variables {
    stripe_modes        = { staging = "test" }
    stripe_environments = ["staging"]
    stripe_api_keys     = { staging = "rk_live_placeholder" }
  }

  expect_failures = [var.stripe_api_keys]
}

run "rejects_a_secret_key_in_test_mode" {
  command = plan

  variables {
    stripe_environments = ["staging"]
    stripe_api_keys     = { staging = "sk_test_placeholder" }
  }

  expect_failures = [var.stripe_api_keys]
}

run "rejects_a_secret_key_in_live_mode" {
  command = plan

  variables {
    stripe_modes        = { staging = "live" }
    stripe_environments = ["staging"]
    stripe_api_keys     = { staging = "sk_live_placeholder" }
  }

  override_module {
    target  = module.stripe_mode
    outputs = { recorded = { staging = "live", prod = "live" } }
  }

  expect_failures = [var.stripe_api_keys]
}

run "rejects_an_unknown_stripe_mode" {
  command = plan

  variables {
    stripe_modes = { staging = "sandbox" }
  }

  expect_failures = [var.stripe_modes]
}

run "rejects_a_stripe_mode_for_an_unknown_environment" {
  command = plan

  variables {
    environments  = { staging = { pull_request_plans = true } }
    alert_api_ids = { staging = "abc123defg" }
    stripe_modes  = { prod = "live" }
  }

  expect_failures = [var.stripe_modes]
}

run "rejects_test_mode_for_prod" {
  command = plan

  variables {
    stripe_modes = { prod = "test" }
  }

  expect_failures = [var.stripe_modes]
}

# The default catalogue is a sandbox placeholder; prod must not inherit it.
run "rejects_prod_until_it_has_a_catalogue" {
  command = plan

  variables {
    stripe_environments = ["prod"]
    stripe_api_keys     = { prod = "rk_live_placeholder" }
  }

  expect_failures = [var.stripe_environments]
}

# Rotation must keep the secret on the parameters key. The provider sends KeyId only on create
# (or when key_id changes), so every write of the secret is a create: the parameter is replaced
# with the endpoint, after a sleep longer than SSM's 30 s same-name release.
run "webhook_secret_is_only_written_by_a_create_on_the_parameters_key" {
  command = plan

  variables {
    stripe_environments = ["staging"]
    stripe_api_keys     = { staging = "rk_test_placeholder" }
  }

  override_resource {
    target = stripe_webhook_endpoint.api
    values = {
      id = "we_mock"
    }
  }

  assert {
    condition     = aws_ssm_parameter.stripe_webhook_secret["staging"].key_id == "alias/lookout-staging-parameters" && aws_ssm_parameter.stripe_webhook_secret["staging"].value_wo_version == 1
    error_message = "the secret parameter names the parameters key on create, and its write-only version is fixed, so no update ever rewrites the value without KeyId"
  }

  assert {
    condition     = time_sleep.stripe_webhook_secret_release["staging"].triggers.endpoint_id == "we_mock"
    error_message = "the name-release sleep is replaced with the endpoint, so a rotation waits between deleting and recreating the parameter"
  }

  assert {
    condition     = tonumber(trimsuffix(time_sleep.stripe_webhook_secret_release["staging"].destroy_duration, "s")) > 30
    error_message = "the sleep outlasts SSM's 30 s same-name recreation window"
  }
}

run "rejects_a_shared_lookup_key" {
  command = plan

  variables {
    stripe_plans = {
      pro  = { name = "Dalmatian Pro", description = "Pro", lookup_key = "lookout_monthly", currency = "usd", unit_amount = 4900, interval = "month", tax_code = "txcd_10103001" }
      team = { name = "Dalmatian Team", description = "Team", lookup_key = "lookout_monthly", currency = "usd", unit_amount = 9900, interval = "month", tax_code = "txcd_10103001" }
    }
  }

  expect_failures = [var.stripe_plans]
}
