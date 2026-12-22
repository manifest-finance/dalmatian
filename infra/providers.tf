provider "aws" {
  region = var.aws_region

  # Refuses to plan or apply against any other account, so a mis-set role or profile cannot
  # touch another account.
  allowed_account_ids = [var.aws_account_id]

  default_tags {
    tags = local.tags
  }
}
