# The control plane's tables must match src/store/dynamo-tables.ts (keys, indexes, and TTL
# on plans.expires_at, teams.ttl and alerts.expires_at); tests/stack.tftest.hcl checks the shapes. All on-demand.

# Team items: team record, members, channels, monitors and the revision counter, under
# pk/sk. The by-principal index maps a principal (user or org) to its teams.
resource "aws_dynamodb_table" "teams" {
  name                        = "${local.name}-teams"
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "pk"
  range_key                   = "sk"
  deletion_protection_enabled = var.deletion_protection

  attribute {
    name = "pk"
    type = "S"
  }

  attribute {
    name = "sk"
    type = "S"
  }

  attribute {
    name = "gsi1pk"
    type = "S"
  }

  attribute {
    name = "gsi1sk"
    type = "S"
  }

  global_secondary_index {
    name            = "by-principal"
    projection_type = "KEYS_ONLY"

    key_schema {
      attribute_name = "gsi1pk"
      key_type       = "HASH"
    }

    key_schema {
      attribute_name = "gsi1sk"
      key_type       = "RANGE"
    }
  }

  # Billing attempt rows carry ttl, 90 days after a terminal state; feedback items and their daily
  # counters carry it too, except other teams' gap items, which are kept; an unclaimed team's
  # gaps expire like its feedback. The sign-up counters per IP and window carry it as well.
  ttl {
    attribute_name = "ttl"
    enabled        = true
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }
}

# Plans from POST /plan, applied by revision; expired plans are removed by TTL.
resource "aws_dynamodb_table" "plans" {
  name                        = "${local.name}-plans"
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "plan_id"
  deletion_protection_enabled = var.deletion_protection

  attribute {
    name = "plan_id"
    type = "S"
  }

  ttl {
    attribute_name = "expires_at"
    enabled        = true
  }

  server_side_encryption {
    enabled = true
  }
}

# Alert history, written by the router on delivery and read by /status and /alerts. An alert
# expires 90 days after its own time (src/domain/alert-retention.ts). The date of each
# monitor's latest alert is an item of its own with no expires_at, so it outlives the alert.
resource "aws_dynamodb_table" "alerts" {
  name                        = "${local.name}-alerts"
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "team"
  range_key                   = "sk"
  deletion_protection_enabled = var.deletion_protection

  attribute {
    name = "team"
    type = "S"
  }

  attribute {
    name = "sk"
    type = "S"
  }

  attribute {
    name = "team_monitor"
    type = "S"
  }

  global_secondary_index {
    name            = "by-monitor"
    projection_type = "ALL"

    key_schema {
      attribute_name = "team_monitor"
      key_type       = "HASH"
    }

    key_schema {
      attribute_name = "sk"
      key_type       = "RANGE"
    }
  }

  ttl {
    attribute_name = "expires_at"
    enabled        = true
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }
}

# Router dedupe and per-channel delivery progress (evt# items), keyed
# pk/sk so one event's progress items share a partition. Items expire by TTL on expires_at.
# The alert-path change owns the item layout; this table only fixes the key names and TTL.
resource "aws_dynamodb_table" "deliveries" {
  name                        = "${local.name}-deliveries"
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "pk"
  range_key                   = "sk"
  deletion_protection_enabled = var.deletion_protection

  attribute {
    name = "pk"
    type = "S"
  }

  attribute {
    name = "sk"
    type = "S"
  }

  ttl {
    attribute_name = "expires_at"
    enabled        = true
  }

  server_side_encryption {
    enabled = true
  }
}

locals {
  # Name and ARN only: the whole resource objects carry deprecated GSI attributes, and
  # referencing them warns.
  tables = {
    for k, t in {
      teams      = aws_dynamodb_table.teams
      plans      = aws_dynamodb_table.plans
      alerts     = aws_dynamodb_table.alerts
      deliveries = aws_dynamodb_table.deliveries
    } : k => { name = t.name, arn = t.arn }
  }

  # Table ARN plus its index ARNs, for IAM.
  table_arns = {
    for k, t in local.tables : k => [t.arn, "${t.arn}/index/*"]
  }
}
