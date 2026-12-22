# Account and environment. All three come from the GitHub environment (TF_VAR_*) or the
# environment's tfvars; none is hardcoded in resources.

variable "aws_account_id" {
  description = "The Lookout AWS account this stack deploys into. The provider refuses any other."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.aws_account_id))
    error_message = "aws_account_id must be a 12-digit AWS account ID."
  }
}

variable "aws_region" {
  description = "Region for every resource in the stack."
  type        = string
}

variable "environment" {
  description = "Deployment environment. Resource names are prefixed lookout-<environment>."
  type        = string

  validation {
    condition     = contains(["staging", "prod"], var.environment)
    error_message = "environment must be staging or prod."
  }
}

# GitHub OIDC

variable "github_repository" {
  description = "owner/name of the repository this stack is deployed from (tags only; the CI roles are in infra/account)."
  type        = string
  default     = "example-org/dalmatian-api"
}

# Lambda bundles

variable "bundle_root" {
  description = "Directory holding the esbuild outputs, one subdirectory per function (api, compiler, router), each with index.mjs. infra/scripts/bundles.sh fills it."
  type        = string
  default     = ".build/bundles"
}

variable "lambda_log_retention_days" {
  type    = number
  default = 30
}

variable "api_reserved_concurrency" {
  description = "Reserved concurrency of the API function: -1 for unreserved, 0 to pause it."
  type        = number
  default     = -1

  validation {
    condition     = var.api_reserved_concurrency >= -1 && floor(var.api_reserved_concurrency) == var.api_reserved_concurrency
    error_message = "api_reserved_concurrency must be -1 (unreserved) or a whole number of 0 or more."
  }
}

# Control plane configuration (src/config.ts in the API). Non-secret values only.

variable "networks" {
  description = "Networks the control plane accepts (LOOKOUT_NETWORKS). v1 runs one compiler and engine, so this must be exactly [var.engine_network] (terraform_data.network_guard)."
  type        = list(string)
  default     = ["ethereum_mainnet"]
}

variable "billing_return_url" {
  description = "The https page Stripe Checkout and the Billing Portal send a person back to (LOOKOUT_BILLING_RETURN_URL). The API serves that page itself at /billing/return. Null leaves billing off: the upgrade routes answer 503 and the portal 500."
  type        = string
  default     = null
  validation {
    condition     = var.billing_return_url == null || can(regex("^https://[^?#]+$", var.billing_return_url))
    error_message = "billing_return_url must be an https URL with no query or fragment."
  }
}

variable "checkout_paused" {
  description = "Refuse every new checkout (LOOKOUT_CHECKOUT_PAUSED): POST /upgrade answers 503 \"billing is not configured on this deployment\", the message the CLI reads as no upgrade started, before any store write or Stripe call. The billing portal, GET /upgrade, the webhook and the sweeper keep running, so an existing subscriber can still cancel."
  type        = bool
  default     = false
  nullable    = false
}

# The Stripe mode the API and the duplicate-cleanup sweeper run in (LOOKOUT_STRIPE_MODE). It must match the
# environment's stripe_modes entry in infra/account/terraform.tfvars, whose objects and keys are of that mode. With it
# set, both refuse an API key of the other mode, and the webhook answers 500 to an event of the other mode so Stripe
# retries it. Changing it changes both functions' environment, so the deploy replaces every warm container and none
# keeps a key or signing secret it read in the old mode (docs/self-hosting.md).
variable "stripe_mode" {
  description = "The Stripe mode the API and the billing sweeper run in (LOOKOUT_STRIPE_MODE): test or live. Must match stripe_modes in infra/account (docs/self-hosting.md)."
  type        = string
  default     = "test"
  validation {
    condition     = contains(["test", "live"], var.stripe_mode)
    error_message = "stripe_mode must be \"test\" or \"live\"."
  }
}

# The address people and agents are given for this API (LOOKOUT_OAUTH_ISSUER). The engine's alert URL and the Stripe
# webhook endpoint stay on the execute-api address whatever this is: neither is ever shown to anyone, and moving them
# would put alert delivery and payments at risk for nothing.
variable "public_api_url" {
  description = "This API's public https origin (LOOKOUT_OAUTH_ISSUER): the discovery document's issuer and the address the MCP resource, /connect, start.md and llms.txt name. Null is the HTTP API's execute-api address. A custom domain (infra/account api_domains) must be live before it is named here, and must map to this API."
  type        = string
  default     = null
  validation {
    condition     = var.public_api_url == null || can(regex("^https://[a-z0-9]([a-z0-9.-]*[a-z0-9])?$", var.public_api_url))
    error_message = "public_api_url must be an https origin with a lowercase host and nothing after it: no port, path, trailing slash, query or fragment."
  }
}

variable "mcp_authkit_domain" {
  description = "The AuthKit origin that signs people in to the MCP endpoint (LOOKOUT_MCP_AUTHKIT_DOMAIN). Null leaves the MCP paths off. The WorkOS settings it needs are in docs/self-hosting.md."
  type        = string
  default     = null
  validation {
    condition     = var.mcp_authkit_domain == null || can(regex("^https://[^/?#\\s]+$", var.mcp_authkit_domain))
    error_message = "mcp_authkit_domain must be an https origin, with no path."
  }
}

variable "plan_ttl_seconds" {
  description = "How long a plan stays applicable (LOOKOUT_PLAN_TTL_SECONDS); DynamoDB TTL removes it after."
  type        = number
  default     = 3600
}

variable "max_unclaimed_teams" {
  description = "The total cap on unclaimed teams (LOOKOUT_MAX_UNCLAIMED_TEAMS). 0 turns POST /v1/signup off."
  type        = number
  default     = 0
  validation {
    condition     = var.max_unclaimed_teams >= 0 && var.max_unclaimed_teams == floor(var.max_unclaimed_teams)
    error_message = "max_unclaimed_teams must be a non-negative integer."
  }
}

variable "signups_per_address" {
  description = "Sign-ups one source address may make per window (LOOKOUT_SIGNUPS_PER_ADDRESS)."
  type        = number
  default     = 3
  validation {
    condition     = var.signups_per_address >= 1 && var.signups_per_address == floor(var.signups_per_address)
    error_message = "signups_per_address must be a positive integer; turn sign-up off with max_unclaimed_teams = 0."
  }
}

variable "signup_window_seconds" {
  description = "The fixed per-address sign-up window, counted from the epoch, so 86400 is the UTC day (LOOKOUT_SIGNUP_WINDOW_SECONDS)."
  type        = number
  default     = 86400
  validation {
    condition     = var.signup_window_seconds >= 1 && var.signup_window_seconds == floor(var.signup_window_seconds)
    error_message = "signup_window_seconds must be a positive integer."
  }
}

variable "auth" {
  description = <<-EOT
    Token verification for the API (src/config.ts). workos_client_id alone configures the
    verifier and the discovery endpoints from WorkOS User Management; the
    explicit fields override what it derives. oauth_client_id is the client id the discovery
    document names for a public client (the CLI); workos_client_id supplies it when it is
    empty, and it is omitted when neither is set. The discovery document's issuer
    (LOOKOUT_OAUTH_ISSUER) is not part of it: it is this API's own URL, var.public_api_url. Empty strings are left unset. The plan fails unless the result is complete
    (terraform_data.auth_guard), because the API refuses to start otherwise.
  EOT
  type = object({
    workos_client_id              = optional(string, "")
    workos_api_url                = optional(string, "")
    jwt_issuer                    = optional(string, "")
    jwks_url                      = optional(string, "")
    jwt_audience                  = optional(string, "")
    jwt_client_id                 = optional(string, "")
    jwt_org_claim                 = optional(string, "")
    jwt_email_claim               = optional(string, "")
    oauth_device_authorization_ep = optional(string, "")
    oauth_token_endpoint          = optional(string, "")
    oauth_client_id               = optional(string, "")
  })
  default = {}
}

# Engine

variable "engine_image_ref" {
  description = "Tag (the engine commit SHA the image was built from) or digest (sha256:<hex>) of the engine image in this environment's engine ECR repository. Empty means no engine task runs and the engine alarm is not created."
  type        = string
  default     = ""

  validation {
    condition     = var.engine_image_ref == "" || can(regex("^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$", var.engine_image_ref)) || can(regex("^sha256:[0-9a-f]{64}$", var.engine_image_ref))
    error_message = "engine_image_ref must be empty, an image tag, or a digest sha256:<64 hex>; not a full image URI."
  }
}

variable "engine_reload_interval_secs" {
  description = "How often the engine polls the snapshots directory's CURRENT pointer for a new compiled version (MONITOR_RELOAD_INTERVAL_SECS)."
  type        = number
  default     = 5

  validation {
    condition     = var.engine_reload_interval_secs >= 1 && floor(var.engine_reload_interval_secs) == var.engine_reload_interval_secs
    error_message = "engine_reload_interval_secs must be a whole number of seconds, at least 1."
  }
}

variable "engine_status_interval_secs" {
  description = "How often the engine rewrites its status file (MONITOR_STATUS_INTERVAL_SECS). The API's staleness threshold follows it (status.tf, engine_stale_seconds)."
  type        = number
  default     = 30

  validation {
    condition     = var.engine_status_interval_secs >= 1 && floor(var.engine_status_interval_secs) == var.engine_status_interval_secs
    error_message = "engine_status_interval_secs must be a whole number of seconds, at least 1."
  }
}

variable "engine_network" {
  description = "The chain the one shared engine monitors and the compiler compiles; var.networks must match it."
  type        = string
  default     = "ethereum_mainnet"
}

variable "engine_cpu" {
  type    = number
  default = 1024
}

variable "engine_memory" {
  type    = number
  default = 2048
}

variable "engine_cpu_architecture" {
  description = "X86_64 or ARM64; must match the engine image."
  type        = string
  default     = "X86_64"

  validation {
    condition     = contains(["X86_64", "ARM64"], var.engine_cpu_architecture)
    error_message = "engine_cpu_architecture must be X86_64 or ARM64."
  }
}

variable "engine_posix_uid" {
  description = "UID/GID the engine container runs as; the EFS access points create their roots owned by it."
  type        = number
  default     = 1000
}

variable "engine_environment" {
  description = "Extra non-secret environment variables for the engine container."
  type        = map(string)
  default     = {}
}

# Network

variable "vpc_cidr" {
  type    = string
  default = "10.40.0.0/16"
}

# Data protection

variable "deletion_protection" {
  description = "Deletion protection on every DynamoDB table. On for every environment; the engine file system and the secret parameters use prevent_destroy instead."
  type        = bool
  default     = true
}

# Ops alarms

variable "feedback_email" {
  description = "Email subscribed to the feedback topic (feedback.tf). Empty leaves the topic without subscribers: submissions are stored but reach no one."
  type        = string
  default     = ""
}

variable "feedback_pm_email" {
  description = "Second email subscribed to the feedback topic (feedback.tf). Empty adds no subscriber."
  type        = string
  default     = ""
}

variable "alarm_email" {
  description = "Email subscribed to the ops alarm topic. Empty leaves the topic without subscribers."
  type        = string
  default     = ""
}

variable "ops_discord_enabled" {
  description = "Subscribe the ops-notify Lambda to the ops alarm topic, posting every alarm state change to #alerts. Set it only once an administrator has written the Discord webhook into /lookout-<env>/ops/discord-webhook (docs/self-hosting.md); until then the parameter holds \"unset\" and every post would fail."
  type        = bool
  default     = false
}

variable "usage_rollup_enabled" {
  description = "Schedule the daily usage rollup (usage.tf). Set it only once an administrator has applied the workload boundary's UsageQuery statement (infra/account/roles.tf); until then every run would be refused."
  type        = bool
  default     = false
}

variable "ops_dashboard_enabled" {
  description = "Create the ops dashboard, lookout-<env>-ops (dashboard.tf), and link it from each Discord post. Set it only once an administrator has applied the deploy role's dashboard grant (infra/account/deploy.tf); until then the deploy role is refused."
  type        = bool
  default     = false
}

variable "container_insights_retention_managed" {
  description = "Import the Container Insights performance log group ECS created with 1 day's retention and keep it var.lambda_log_retention_days (dashboard.tf). Set it only once an administrator has applied the deploy role's Container Insights log grant (infra/account/deploy.tf) and the group exists; the plan must show one import and one in-place update. Turning it off again leaves the group and its logs in place (skip_destroy)."
  type        = bool
  default     = false
}
