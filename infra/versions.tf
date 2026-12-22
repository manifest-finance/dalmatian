terraform {
  # use_lockfile on the S3 backend needs 1.10+.
  required_version = ">= 1.11.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.28"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.7"
    }
  }

  # Partial configuration: bucket, key, region and kms_key_id are passed at init time
  # (-backend-config), from the GitHub environment's variables in CI or from the commands in
  # docs/self-hosting.md locally. Nothing account-specific is committed here. Locking is a
  # <key>.tflock object beside the state (use_lockfile), so there is no DynamoDB lock table.
  backend "s3" {
    encrypt      = true
    use_lockfile = true
  }
}
