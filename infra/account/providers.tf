provider "aws" {
  region              = var.aws_region
  allowed_account_ids = [var.aws_account_id]

  default_tags {
    tags = {
      Project    = "lookout"
      ManagedBy  = "opentofu"
      Repository = var.github_repository
      Stack      = "account"
    }
  }
}

# One Stripe account per environment, in that environment's mode (stripe_modes: a sandbox in test
# mode, the live account in live mode), each with its own key from the ephemeral stripe_api_keys. Configured for every environment, a
# superset of stripe_environments, so an environment removed from that list keeps a provider
# to destroy its objects with. An environment with no key gets a placeholder, which is only safe
# while that environment has no Stripe objects in state. Turning an applied environment off
# still refreshes and destroys its objects with this provider, and validation no longer asks for
# its key once it leaves stripe_environments: the administrator must keep passing its real key
# in stripe_api_keys until that teardown apply has succeeded (docs/self-hosting.md, "Switching an
# environment to live mode", step 2). stripe.tf explains the rest.
#
# The key is passed only when stripe_modes agrees with the mode the environment's objects were
# recorded in (module.stripe_mode). Otherwise that record's postcondition fails the plan, and
# reading the record makes the provider wait for it, so the provider is never configured with the
# other mode's key, even for objects being destroyed because the environment left
# stripe_environments.
provider "stripe" {
  alias    = "env"
  for_each = var.environments
  api_key  = module.stripe_mode.recorded[each.key] == local.stripe_modes[each.key] ? lookup(var.stripe_api_keys, each.key, "sk_test_unused") : "sk_test_unused"
}
