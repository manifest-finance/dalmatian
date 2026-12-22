terraform {
  # Ephemeral resources, ephemeral variables and write-only attributes (secrets.tf, stripe.tf)
  # need 1.11+.
  required_version = ">= 1.11.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.28"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.7"
    }
    # time_sleep holds a deleted SSM name for its 30 s release before recreating it (stripe.tf).
    time = {
      source  = "hashicorp/time"
      version = "~> 0.14"
    }
    # Stripe's official provider. 0.3.1 exports the webhook endpoint's signing
    # secret; 0.1.3 did not.
    stripe = {
      source  = "stripe/stripe"
      version = "~> 0.3.1"
    }
  }

  # Partial configuration, like infra/: bucket, region and kms_key_id are passed at init
  # (docs/self-hosting.md). Key: lookout-api/account.tfstate.
  backend "s3" {
    encrypt      = true
    use_lockfile = true
  }
}
