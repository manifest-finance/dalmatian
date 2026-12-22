# Offline plan tests for api_domain.tf, the API's own address. AWS is set up as in
# roles.tftest.hcl: the real provider with fake credentials, and planning a create calls nothing.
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
  # Stripe off, so no key is needed; its tests are in stripe.tftest.hcl.
  stripe_environments     = []
  stripe_api_keys         = {}
  stripe_modes            = {}
  stripe_mode_transitions = []
}

# The committed terraform.tfvars (which tofu test loads; this run does not override api_domains or
# alert_api_ids) is an example; set explicitly here, so a deployment's own values change nothing.
run "committed_staging_address" {
  command = plan

  variables {
    environments  = { staging = { pull_request_plans = true } }
    alert_api_ids = { staging = "abcdefghij" }
    api_domains   = { staging = "api.example.com" }
  }

  assert {
    condition     = aws_acm_certificate.api["staging"].domain_name == "api.example.com" && aws_apigatewayv2_domain_name.api["staging"].domain_name == "api.example.com"
    error_message = "staging's certificate and custom domain are for api.example.com"
  }

  assert {
    condition     = aws_apigatewayv2_api_mapping.api["staging"].api_id == "abcdefghij"
    error_message = "the domain is mapped to the API in alert_api_ids, not a new one"
  }
}

run "domain_mapped_to_the_existing_api" {
  command = plan

  variables {
    alert_api_ids = { staging = "abc123defg", prod = "zzz999yyyy" }
    api_domains   = { staging = "api.example.com" }
  }

  assert {
    condition     = aws_acm_certificate.api["staging"].domain_name == "api.example.com" && aws_acm_certificate.api["staging"].validation_method == "DNS"
    error_message = "the certificate is for the domain, validated by a DNS record"
  }

  assert {
    condition = alltrue([
      for c in aws_apigatewayv2_domain_name.api["staging"].domain_name_configuration :
      c.endpoint_type == "REGIONAL" && c.security_policy == "TLS_1_2"
    ]) && length(aws_apigatewayv2_domain_name.api["staging"].domain_name_configuration) == 1
    error_message = "a regional custom domain (the HTTP API is regional) with TLS 1.2 at least"
  }

  assert {
    condition = (
      aws_apigatewayv2_api_mapping.api["staging"].api_id == "abc123defg" &&
      aws_apigatewayv2_api_mapping.api["staging"].stage == "$default" &&
      aws_apigatewayv2_api_mapping.api["staging"].api_mapping_key == null
    )
    error_message = "the whole domain maps to the API's $default stage, with no path prefix, so every route keeps its path"
  }

  assert {
    condition     = keys(aws_apigatewayv2_api_mapping.api) == ["staging"] && length(aws_acm_certificate.api) == 1
    error_message = "only environments in api_domains get an address"
  }
}

run "no_address_without_api_domains" {
  command = plan

  variables {
    alert_api_ids = { staging = "abc123defg" }
    api_domains   = {}
  }

  assert {
    condition     = length(aws_acm_certificate.api) == 0 && length(aws_apigatewayv2_domain_name.api) == 0 && length(aws_apigatewayv2_api_mapping.api) == 0
    error_message = "no certificate, domain or mapping unless api_domains names one"
  }
}

run "api_domains_needs_the_api_id" {
  command = plan

  variables {
    alert_api_ids = { staging = "abc123defg" }
    api_domains   = { prod = "api.example.com" }
  }

  expect_failures = [var.api_domains]
}

run "api_domains_only_known_environments" {
  command = plan

  variables {
    environments  = { staging = { pull_request_plans = true } }
    alert_api_ids = { staging = "abc123defg" }
    api_domains   = { qa = "api.example.com" }
  }

  expect_failures = [var.api_domains]
}

run "api_domains_rejects_a_url" {
  command = plan

  variables {
    alert_api_ids = { staging = "abc123defg" }
    api_domains   = { staging = "https://api.example.com" }
  }

  expect_failures = [var.api_domains]
}

run "api_domains_rejects_a_trailing_dot" {
  command = plan

  variables {
    alert_api_ids = { staging = "abc123defg" }
    api_domains   = { staging = "api.example.com." }
  }

  expect_failures = [var.api_domains]
}

run "api_domains_rejects_a_wildcard" {
  command = plan

  variables {
    alert_api_ids = { staging = "abc123defg" }
    api_domains   = { staging = "*.example.com" }
  }

  expect_failures = [var.api_domains]
}
