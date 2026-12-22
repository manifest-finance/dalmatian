# Production. Non-secret settings only. The account ID, region, state bucket and state key ARN
# are not here: pass them on the command line (docs/self-hosting.md).

environment = "prod"

# Keep on for anything that holds real teams. To delete or replace a table, turn it off in a change of its own first.
deletion_protection = true

# Your repository, for resource tags and links.
github_repository = "example-org/dalmatian-api"

# Sign-in. Left empty on purpose, so every plan stops at terraform_data.auth_guard until you set it: either a WorkOS
# client id, or another issuer's jwt_issuer, jwks_url, audience and OAuth endpoints (variables.tf, auth).
auth = {
  # workos_client_id = "client_REPLACE_ME"
}

# The MCP endpoint's AuthKit domain. Unset leaves the MCP paths off.
# mcp_authkit_domain = "https://your-project.authkit.app"

# The address people are given for the API. Unset uses the API Gateway address.
# public_api_url = "https://api.example.com"

# Tag or digest of an engine image in this environment's ECR repository. Empty runs no engine.
engine_image_ref = ""

# Total cap on unclaimed teams opened without sign-in. 0 turns sign-up off.
max_unclaimed_teams = 0

# Ops alarm and feedback subscribers. SNS sends each a confirmation email that must be accepted. Empty means none.
alarm_email    = ""
feedback_email = ""

# Billing. Unset billing_return_url leaves checkout off. stripe_mode must equal this environment's entry in
# infra/account/terraform.tfvars.
# billing_return_url = "https://api.example.com/billing/return"
stripe_mode = "live"

# Optional extras, each described in variables.tf.
ops_dashboard_enabled = false
usage_rollup_enabled  = false
ops_discord_enabled   = false
