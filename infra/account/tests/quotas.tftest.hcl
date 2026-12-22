# Offline plan test for quotas.tf, with the real AWS provider set up as in roles.tftest.hcl:
# planning the create makes no AWS call.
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
  }
  alert_api_ids       = {}
  stripe_environments = []
  # The committed modes change during the live cutover (docs/self-hosting.md); pin the defaults.
  stripe_modes            = {}
  stripe_mode_transitions = []
  # The API address has its own tests (api_domain.tftest.hcl).
  api_domains = {}
}

run "lambda_concurrency_quota_is_requested" {
  command = plan

  assert {
    condition = (
      aws_servicequotas_service_quota.lambda_concurrent_executions.service_code == "lambda" &&
      aws_servicequotas_service_quota.lambda_concurrent_executions.quota_code == "L-B99A9384"
    )
    error_message = "the quota must be Lambda concurrent executions (lambda, L-B99A9384)"
  }

  assert {
    condition     = aws_servicequotas_service_quota.lambda_concurrent_executions.value == 1000
    error_message = "request 1000 concurrent executions, the research note's value and AWS's default"
  }
}
