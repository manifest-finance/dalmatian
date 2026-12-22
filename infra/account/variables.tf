variable "aws_account_id" {
  description = "The Lookout AWS account. The provider refuses any other."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.aws_account_id))
    error_message = "aws_account_id must be a 12-digit AWS account ID."
  }
}

variable "aws_region" {
  type = string
}

variable "github_repository" {
  description = "owner/name of the repository whose workflows may assume the CI roles."
  type        = string
  default     = "example-org/dalmatian-api"
}

variable "github_subject_prefix" {
  description = <<-EOT
    Start of the OIDC sub claim GitHub issues for this repository. The repository uses
    immutable subject claims, so this is repo:<owner>@<owner id>/<name>@<repository id>. The
    names in it change when the owner or the repository is renamed, and the CI roles then refuse
    every run until this is updated and infra/account is applied. It must equal sub_claim_prefix from
    gh api repos/<owner>/<name>/actions/oidc/customization/sub (docs/self-hosting.md).
  EOT
  type        = string
  default     = "repo:example-org@1/dalmatian-api@1"

  validation {
    condition     = can(regex("^repo:[^@/:]+@[0-9]+/[^@/:]+@[0-9]+$", var.github_subject_prefix))
    error_message = "github_subject_prefix must be an immutable subject prefix, repo:<owner>@<owner id>/<name>@<repository id>."
  }
}

variable "tfstate_bucket" {
  description = "The account's state bucket (docs/self-hosting.md)."
  type        = string
}

variable "tfstate_kms_key_arn" {
  description = "The state bucket's KMS key (docs/self-hosting.md)."
  type        = string
}

variable "environments" {
  description = "Environments deployed into this account. pull_request_plans creates the role pull request workflows assume; only staging should have it."
  type = map(object({
    pull_request_plans = bool
  }))
  default = {
    staging = { pull_request_plans = true }
  }

  validation {
    condition     = alltrue([for k in keys(var.environments) : contains(["staging", "prod"], k)])
    error_message = "environments are staging and/or prod."
  }

  validation {
    condition     = !try(var.environments["prod"].pull_request_plans, false)
    error_message = "prod must not have a pull request plan role."
  }
}

variable "suspend_pull_request_plans" {
  description = "Migration only: when true, no environment gets a pull request plan role, whatever environments says. Leave false otherwise."
  type        = bool
  default     = false
}

variable "alert_api_ids" {
  description = "Per environment, the ID of the stack's HTTP API (infra/ output control_api_id), once the stack has applied. Lets that environment's engine invoke its alert route and no other API."
  type        = map(string)
  default     = {}

  validation {
    condition     = alltrue([for env, id in var.alert_api_ids : contains(keys(var.environments), env) && can(regex("^[a-z0-9]{10}$", id))])
    error_message = "alert_api_ids maps an environment in environments to a 10-character API Gateway API ID."
  }
}

variable "adopt_existing_secrets" {
  description = "Migration only: per environment, the key IDs of the channel-secrets and parameters keys an earlier revision of infra/ created. Imports those keys, their aliases and both parameters instead of creating new ones. Leave empty otherwise."
  type = map(object({
    channel_secrets_key_id = string
    parameters_key_id      = string
  }))
  default = {}

  validation {
    condition = alltrue([
      for env, ids in var.adopt_existing_secrets : contains(keys(var.environments), env) && alltrue([
        for id in [ids.channel_secrets_key_id, ids.parameters_key_id] : can(regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", id))
      ])
    ])
    error_message = "adopt_existing_secrets maps an environment in environments to two KMS key IDs (UUIDs)."
  }
}

# Stripe (stripe.tf, docs/self-hosting.md)

variable "stripe_environments" {
  description = "Environments whose Stripe account this root manages (products, prices, webhook endpoint, the two API parameters). Each needs an alert_api_ids entry and a key in stripe_api_keys."
  type        = set(string)
  default     = []

  validation {
    condition     = alltrue([for env in var.stripe_environments : contains(keys(var.environments), env)])
    error_message = "stripe_environments may name only environments in environments."
  }

  # Prod has no catalogue of its own yet; lift this only together with a prod
  # catalogue that cannot fall back to the sandbox one.
  validation {
    condition     = !contains(var.stripe_environments, "prod")
    error_message = "prod cannot be in stripe_environments yet: stripe_plans is the sandbox catalogue until live billing is set up."
  }

  validation {
    condition     = alltrue([for env in var.stripe_environments : contains(keys(var.alert_api_ids), env)])
    error_message = "every environment in stripe_environments needs its HTTP API ID in alert_api_ids: the webhook URL is built from it."
  }
}

# Per environment, which Stripe mode its account runs in: "test" (a sandbox, nothing is charged)
# or "live" (real money). Every key in stripe_api_keys must be a restricted key of that mode. An environment left out is "test", except prod,
# which is always "live". Changing an environment's mode is not an update: test and live are
# separate Stripe accounts, so the old mode's objects are torn down first and the new mode's
# created fresh (docs/self-hosting.md).
variable "stripe_modes" {
  description = "Per environment, the Stripe mode its account runs in: test (sandbox) or live. Unlisted environments are test, except prod, which is always live. Decides whether rk_test_ or rk_live_ keys are accepted (docs/self-hosting.md)."
  type        = map(string)
  default     = {}

  validation {
    condition     = alltrue([for env, mode in var.stripe_modes : contains(["test", "live"], mode)])
    error_message = "stripe_modes values must be \"test\" or \"live\"."
  }

  validation {
    condition     = alltrue([for env in keys(var.stripe_modes) : contains(keys(var.environments), env)])
    error_message = "stripe_modes may name only environments in environments."
  }

  validation {
    condition     = lookup(var.stripe_modes, "prod", "live") == "live"
    error_message = "prod's Stripe mode is always live."
  }
}

# Environments whose Stripe mode record (stripe.tf, module.stripe_mode) takes stripe_modes, not
# the default mode, when it is created or replaced. Empty except for the step that records the new mode after the teardown is verified:
# listing an environment here is what lets a plan record a mode its objects in state were not
# created in, so it is listed only once the state holds none of them. Only environments outside
# stripe_environments; the change that switches one on again takes it out.
variable "stripe_mode_transitions" {
  description = "Environments whose Stripe mode record takes stripe_modes when created or replaced: only for the record step of docs/self-hosting.md, after a verified teardown. Empty otherwise, and always empty on the first account apply that creates the record, which must be a plain test-mode apply."
  type        = set(string)
  default     = []

  validation {
    condition     = alltrue([for env in var.stripe_mode_transitions : contains(keys(var.environments), env)])
    error_message = "stripe_mode_transitions may name only environments in environments."
  }
}

variable "stripe_api_keys" {
  description = <<-EOT
    Per environment in stripe_environments, the Stripe key OpenTofu manages that account's
    catalogue and webhook endpoint with: a restricted key with the permissions docs/self-hosting.md
    lists under "Restricted keys". Ephemeral: never stored in state or a saved plan, so it is
    passed on every plan and apply, for example
    TF_VAR_stripe_api_keys='{staging="rk_test_..."}'. Each must be a restricted key of the
    environment's mode in stripe_modes: rk_test_ in test mode, rk_live_ in live mode. Not the
    API's own key, which is the /lookout-<env>/api/stripe-api-key parameter.
  EOT
  type        = map(string)
  default     = {}
  sensitive   = true
  ephemeral   = true

  validation {
    condition     = alltrue([for env in var.stripe_environments : contains(keys(var.stripe_api_keys), env)])
    error_message = "every environment in stripe_environments needs its key in stripe_api_keys (TF_VAR_stripe_api_keys)."
  }

  # Restricted keys only (docs/self-hosting.md): never the account's secret key.
  validation {
    condition     = alltrue([for env, key in var.stripe_api_keys : can(regex("^rk_(test|live)_[A-Za-z0-9]+$", key))])
    error_message = "stripe_api_keys values must be Stripe restricted keys (rk_test_... or rk_live_...), not secret keys."
  }

  # The mode is stripe_modes' entry, defaulted as that variable describes. A key of the other mode
  # would point the environment's provider at a different Stripe account than its state describes.
  validation {
    condition = alltrue([
      for env, key in var.stripe_api_keys :
      startswith(key, "rk_${lookup(var.stripe_modes, env, env == "prod" ? "live" : "test")}_")
    ])
    error_message = "each stripe_api_keys value must be a restricted key of its environment's mode in stripe_modes: rk_test_ in test mode (the default), rk_live_ in live mode (always for prod)."
  }
}

variable "stripe_plans" {
  description = <<-EOT
    The paid plans, one Stripe product and recurring price each. lookup_key is what the API's
    plan catalogue (src/domain/plans.ts) names; the price ID never leaves Stripe. Amounts are
    in the currency's smallest unit. Pro is US$99 a month, the launch price.
    stripe_environments still refuses prod until a prod catalogue exists.
  EOT
  type = map(object({
    name        = string
    description = string
    lookup_key  = string
    currency    = string
    unit_amount = number
    interval    = string
    tax_code    = string
  }))
  default = {
    pro = {
      name        = "Dalmatian Pro"
      description = "Dalmatian smart contract monitoring, Pro plan: 100 monitors."
      lookup_key  = "lookout_pro_monthly"
      currency    = "usd"
      unit_amount = 9900
      interval    = "month"
      # Software as a service, business use. Managed Payments needs an eligible code on every
      # product (Merchant of record).
      tax_code = "txcd_10103001"
    }
  }

  validation {
    condition = alltrue([
      for id, p in var.stripe_plans :
      can(regex("^[a-z][a-z0-9_]{0,63}$", id)) &&
      can(regex("^[a-z0-9_]{1,200}$", p.lookup_key)) &&
      can(regex("^[a-z]{3}$", p.currency)) &&
      p.unit_amount > 0 && floor(p.unit_amount) == p.unit_amount &&
      contains(["day", "week", "month", "year"], p.interval) &&
      can(regex("^txcd_[0-9]{8}$", p.tax_code))
    ])
    error_message = "each plan needs a lowercase id, a lookup_key of [a-z0-9_], a 3-letter lowercase currency, a positive whole unit_amount, an interval of day, week, month or year, and a txcd_ tax code."
  }

  validation {
    condition     = length(distinct([for p in values(var.stripe_plans) : p.lookup_key])) == length(var.stripe_plans)
    error_message = "each plan needs its own lookup_key."
  }
}

# The API's own address (api_domain.tf, README.md "The API address").

variable "api_domains" {
  description = "Per environment, the host name its HTTP API also answers at (for example api.usedalmatian.com): an ACM certificate, an API Gateway custom domain and a mapping to the API in alert_api_ids. The execute-api address keeps working beside it. Each needs its API ID in alert_api_ids."
  type        = map(string)
  default     = {}

  validation {
    condition     = alltrue([for env, name in var.api_domains : contains(keys(var.environments), env)])
    error_message = "api_domains may name only environments in environments."
  }

  validation {
    condition     = alltrue([for env, name in var.api_domains : contains(keys(var.alert_api_ids), env)])
    error_message = "every environment in api_domains needs its HTTP API ID in alert_api_ids: the domain is mapped to that API."
  }

  # A lowercase host name of at least two labels: no scheme, path, port, trailing dot or wildcard.
  validation {
    condition     = alltrue([for env, name in var.api_domains : can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$", name))])
    error_message = "api_domains values must be lowercase host names such as api.usedalmatian.com, with no scheme, path, port, trailing dot or wildcard."
  }
}
