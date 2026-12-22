# One Node.js Lambda built from an esbuild bundle directory (index.mjs, handler
# index.handler), with its own role, inline policy and log group. Shared by the API, the
# rule compiler and the router.

terraform {
  required_providers {
    aws = {
      source = "hashicorp/aws"
    }
    archive = {
      source = "hashicorp/archive"
    }
  }
}

variable "name" {
  description = "Function name, also used for the role and log group."
  type        = string
}

variable "description" {
  type    = string
  default = ""
}

variable "source_dir" {
  description = "esbuild output directory holding index.mjs."
  type        = string
}

variable "timeout" {
  type = number
}

variable "memory_size" {
  type    = number
  default = 256
}

variable "environment" {
  type      = map(string)
  default   = {}
  sensitive = true
}

variable "policy_json" {
  description = "Inline policy for the function's role, beyond logging."
  type        = string
}

variable "permissions_boundary" {
  description = "Permissions boundary ARN for the function's role (required by the deploy role)."
  type        = string
}

variable "role_path" {
  description = "IAM path of the function's role. The deploy role may manage roles only on the workload path."
  type        = string
}

variable "log_retention_days" {
  type = number
}

variable "reserved_concurrency" {
  description = "-1 for unreserved."
  type        = number
  default     = -1
}

variable "vpc" {
  description = "Subnets and security groups when the function must reach VPC resources (EFS)."
  type = object({
    subnet_ids         = list(string)
    security_group_ids = list(string)
  })
  default = null
}

variable "efs_access_point_arn" {
  type    = string
  default = null
}

variable "efs_mount_path" {
  description = "Must start with /mnt/."
  type        = string
  default     = null
}

data "aws_partition" "current" {}

data "archive_file" "bundle" {
  type        = "zip"
  source_dir  = var.source_dir
  output_path = "${path.root}/.build/${var.name}.zip"
}

resource "aws_cloudwatch_log_group" "this" {
  name              = "/aws/lambda/${var.name}"
  retention_in_days = var.log_retention_days
}

data "aws_iam_policy_document" "assume" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "this" {
  name                 = var.name
  path                 = var.role_path
  assume_role_policy   = data.aws_iam_policy_document.assume.json
  permissions_boundary = var.permissions_boundary
}

data "aws_iam_policy_document" "logs" {
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.this.arn}:*"]
  }
}

resource "aws_iam_role_policy" "logs" {
  name   = "logs"
  role   = aws_iam_role.this.id
  policy = data.aws_iam_policy_document.logs.json
}

resource "aws_iam_role_policy" "this" {
  name   = "function"
  role   = aws_iam_role.this.id
  policy = var.policy_json
}

# ENI management for a function in a VPC.
resource "aws_iam_role_policy_attachment" "vpc" {
  count      = var.vpc == null ? 0 : 1
  role       = aws_iam_role.this.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_lambda_function" "this" {
  function_name                  = var.name
  description                    = var.description
  role                           = aws_iam_role.this.arn
  runtime                        = "nodejs22.x"
  architectures                  = ["arm64"]
  handler                        = "index.handler"
  filename                       = data.archive_file.bundle.output_path
  source_code_hash               = data.archive_file.bundle.output_base64sha256
  timeout                        = var.timeout
  memory_size                    = var.memory_size
  reserved_concurrent_executions = var.reserved_concurrency

  environment {
    variables = var.environment
  }

  dynamic "vpc_config" {
    for_each = var.vpc == null ? [] : [var.vpc]
    content {
      subnet_ids         = vpc_config.value.subnet_ids
      security_group_ids = vpc_config.value.security_group_ids
    }
  }

  dynamic "file_system_config" {
    for_each = var.efs_access_point_arn == null ? [] : [1]
    content {
      arn              = var.efs_access_point_arn
      local_mount_path = var.efs_mount_path
    }
  }

  depends_on = [
    aws_cloudwatch_log_group.this,
    aws_iam_role_policy.logs,
    aws_iam_role_policy.this,
    aws_iam_role_policy_attachment.vpc,
  ]
}

output "function_name" {
  value = aws_lambda_function.this.function_name
}

output "function_arn" {
  value = aws_lambda_function.this.arn
}

output "invoke_arn" {
  value = aws_lambda_function.this.invoke_arn
}

output "role_name" {
  value = aws_iam_role.this.name
}

# Names only: lets tests check what is (and is not) in the environment without its values.
output "environment_keys" {
  value = nonsensitive(sort(keys(var.environment)))
}

# What the function is given, read back from the function resource, so tests check the effective
# wiring rather than the module inputs. The environment stays sensitive.
output "environment" {
  value     = try(aws_lambda_function.this.environment[0].variables, {})
  sensitive = true
}

output "file_system" {
  value = [for f in aws_lambda_function.this.file_system_config : { arn = f.arn, local_mount_path = f.local_mount_path }]
}

output "role_path" {
  value = aws_iam_role.this.path
}

output "role_permissions_boundary" {
  value = aws_iam_role.this.permissions_boundary
}

output "role_arn" {
  value = aws_iam_role.this.arn
}

output "reserved_concurrency" {
  value = aws_lambda_function.this.reserved_concurrent_executions
}
