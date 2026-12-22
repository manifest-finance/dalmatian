# The account root's inputs that describe the environments. Keep them in this file so that every apply of
# infra/account plans the whole account: leaving an environment out destroys its roles, keys and parameters.
# The account ID, region and state bucket come from the command line (docs/self-hosting.md).

# Every environment in this account.
environments = {
  staging = { pull_request_plans = false }
}

# Per environment, the ID of its HTTP API once the stack has applied (the stack output control_api_id).
# Without it the engine has no permission to post alerts.
alert_api_ids = {}

# Per environment, the host name its HTTP API also answers at (README.md, "The API address").
api_domains = {}

# Environments whose Stripe account this root manages (stripe.tf). Adding one means every later apply of this
# root needs that environment's key in TF_VAR_stripe_api_keys.
stripe_environments = []

# Per environment, the Stripe mode its account runs in: "test" for a sandbox, "live" for real money. Unlisted
# environments are test, except prod. Changing it is a cutover, not an edit: docs/self-hosting.md, "Stripe mode".
stripe_modes = {}

# Environments whose Stripe mode record takes stripe_modes when it is replaced. Empty except during that cutover.
stripe_mode_transitions = []
