# CI identities and their guardrails, per environment. This root is applied by an account
# administrator (docs/self-hosting.md), never by the pipeline: the identity the
# pipeline deploys with must not be able to administer its own permissions.
#
#   per environment <env>                trusted from / attached to                 can
#   lookout-<env>-gha-deploy (role)      jobs in the GitHub environment <env>       apply infra/ for <env>
#   lookout-<env>-gha-plan   (role)      pull_request workflows (staging only)      read <env>'s state, list AZs, describe tables and log groups
#   lookout-<env>-workload-boundary      every role infra/ creates                  caps them below IAM and STS
#
# What the deploy role may do (deploy.tf holds the service permissions):
#   - Lookout's own resources, by name where the service names them (DynamoDB and SQS control
#     plane only, SNS, EventBridge, Lambda, CloudWatch Logs and alarms, ECR, ECS) and by service
#     namespace where AWS assigns the identifier (VPC networking, EFS, API Gateway). There is no
#     PowerUserAccess, so CloudFormation, S3 beyond its state object, and every other service are
#     out of reach.
#   - No secrets: the KMS keys and SecureString parameters are in secrets.tf, applied here by an
#     administrator, and their key policies give the CI roles DescribeKey only.
#   - IAM only on roles under the path /lookout-<env>-workload/. Creating such a role or changing
#     its permissions requires the workload boundary on it (iam:PermissionsBoundary), and the
#     only managed policies it may attach are the two infra/ uses (iam:PolicyARN). The path is
#     fixed when a role is created, so the only roles there are ones this role created bounded,
#     unless an administrator puts one there: the account must hold no unbounded role on that
#     path.
#   - iam:PassRole only for those roles and only to Lambda, ECS tasks and API Gateway.
#
# Explicit denies, which no Allow reopens: all IAM on the CI roles and policies and the
# boundary; removing any boundary; trust edits and role passing outside the workload path;
# users, groups, policies, identity providers and other identity administration; Organizations,
# Account, Identity Center; CloudFormation; role chaining (sts:AssumeRole and friends); table
# item, message and parameter-value operations; and direct use of any KMS key but the state key.
#
# The boundary is an allowlist of each environment's runtime resources (DynamoDB items, queue
# messages, topic publishes, its parameters and keys, EFS mounts, image pulls, logs), so an inline policy the
# deploy role writes onto a workload role cannot reach another environment, the state bucket or
# key, CloudFormation or IAM. Those are also denied in the boundary explicitly, so a grant made
# directly to a workload role session in a resource policy cannot reopen them.
#
# Inherent, and accepted: the deploy role ships the code that runs as the workload roles, so it
# can always make Lookout's own code read Lookout's own data. These controls keep it from doing
# so directly, and from reaching anything beyond that environment's runtime resources.
#
# What it does not isolate: in a shared account, staging's deploy role reaches prod's resources
# where the scoping is by service namespace rather than name. A separate prod account is the
# isolation (docs, "Prod").
#
# The plan role is deliberately narrow. Anyone who can push a branch can change the workflow
# in a pull request and use the role however they like, so it can read only its own state
# object, list availability zones, describe keys and tables, and read log group metadata (names,
# retention, the adopted Container Insights group's tags): no log events, no ReadOnlyAccess (Lambda environments,
# SSM values, DynamoDB items), no other state. That state holds no secret values: the secrets
# are write-only SSM parameters in this root's state, which the plan role cannot read.

data "aws_partition" "current" {}

data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

locals {
  partition = data.aws_partition.current.partition
  iam       = "arn:${data.aws_partition.current.partition}:iam::${var.aws_account_id}"

  envs = {
    for env, cfg in var.environments : env => {
      name               = "lookout-${env}"
      pull_request_plans = cfg.pull_request_plans
      state_object_arn   = "arn:${local.partition}:s3:::${var.tfstate_bucket}/lookout-api/${env}.tfstate"
      boundary_arn       = "${local.iam}:policy/lookout-${env}-workload-boundary"
      # Must match infra/main.tf local.workload_role_path.
      workload_role_path = "/lookout-${env}-workload/"
      workload_role_arns = "${local.iam}:role/lookout-${env}-workload/*"
      protected_arns = [
        "${local.iam}:role/lookout-${env}-gha-*",
        "${local.iam}:policy/lookout-${env}-gha-*",
        "${local.iam}:policy/lookout-${env}-workload-boundary",
      ]
    }
  }

  # suspend_pull_request_plans removes every plan role without editing the environment map.
  # It is for a migration only (variables.tf), to keep pull requests away from old state.
  plan_envs = { for env, e in local.envs : env => e if e.pull_request_plans && !var.suspend_pull_request_plans }

  # The only managed policies infra/ attaches (infra/engine.tf, infra/modules/lambda-function).
  attachable_policy_arns = [
    "arn:${data.aws_partition.current.partition}:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy",
    "arn:${data.aws_partition.current.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole",
  ]

  # Identity administration no Lookout identity has a reason to perform.
  identity_administration = [
    "iam:*User*",
    "iam:*Group*",
    "iam:*AccessKey*",
    "iam:*LoginProfile*",
    "iam:*MFADevice*",
    "iam:*SSHPublicKey*",
    "iam:*ServiceSpecificCredential*",
    "iam:*SigningCertificate*",
    "iam:*ServerCertificate*",
    "iam:*OpenIDConnectProvider*",
    "iam:*SAMLProvider*",
    "iam:*AccountAlias*",
    "iam:*AccountPasswordPolicy*",
    "iam:CreatePolicy",
    "iam:CreatePolicyVersion",
    "iam:DeletePolicy",
    "iam:DeletePolicyVersion",
    "iam:SetDefaultPolicyVersion",
    "iam:CreateInstanceProfile",
    "iam:AddRoleToInstanceProfile",
    "organizations:*",
    "account:*",
    "sso:*",
    "sso-directory:*",
    "identitystore:*",
  ]

  role_chaining = [
    "sts:AssumeRole",
    "sts:AssumeRoleWithSAML",
    "sts:AssumeRoleWithWebIdentity",
    "sts:AssumeRoot",
    "sts:GetFederationToken",
    "sts:GetSessionToken",
  ]
}

# --- Workload permissions boundary ---
# An allowlist per environment: the runtime services infra/'s workloads use, on that
# environment's resources only. A workload role can never do more than this, whatever inline
# policy the deploy role gives it, so deploying a role cannot reach other environments, the
# state bucket, CloudFormation or IAM. (Deploying code that already reads Lookout's own data
# is inherent to the deploy role; see the header.)

data "aws_iam_policy_document" "boundary" {
  for_each = local.envs

  statement {
    sid = "Tables"
    actions = [
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:DeleteItem",
      "dynamodb:Query",
      "dynamodb:Scan",
      "dynamodb:BatchGetItem",
      "dynamodb:BatchWriteItem",
      "dynamodb:TransactWriteItems",
      "dynamodb:TransactGetItems",
      "dynamodb:ConditionCheckItem",
      "dynamodb:DescribeTable",
    ]
    resources = [
      "${format(local.regional, "dynamodb")}:table/${each.value.name}-*",
      "${format(local.regional, "dynamodb")}:table/${each.value.name}-*/*",
    ]
  }

  statement {
    sid = "Queues"
    actions = [
      "sqs:SendMessage",
      "sqs:ReceiveMessage",
      "sqs:DeleteMessage",
      "sqs:ChangeMessageVisibility",
      "sqs:GetQueueAttributes",
      "sqs:GetQueueUrl",
    ]
    resources = ["${format(local.regional, "sqs")}:${each.value.name}-*"]
  }

  statement {
    sid       = "AlertBus"
    actions   = ["events:PutEvents"]
    resources = ["${format(local.regional, "events")}:event-bus/${each.value.name}-*"]
  }

  # The API publishes feedback submissions to its environment's feedback topic, and to
  # nothing else: the ops topic and any later topic stay out of reach of every workload.
  statement {
    sid       = "Topics"
    actions   = ["sns:Publish"]
    resources = ["${format(local.regional, "sns")}:${each.value.name}-feedback"]
  }

  # The engine's alert route on this environment's own API only. API Gateway assigns the API ID
  # when the stack first applies, so it reaches this root as alert_api_ids after that apply
  # (docs/self-hosting.md); until then no workload may invoke any API.
  dynamic "statement" {
    for_each = contains(keys(var.alert_api_ids), each.key) ? [var.alert_api_ids[each.key]] : []

    content {
      sid       = "AlertIngest"
      actions   = ["execute-api:Invoke"]
      resources = ["${format(local.regional, "execute-api")}:${statement.value}/*/POST/internal/alerts"]
    }
  }

  statement {
    sid     = "Logs"
    actions = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
    resources = flatten([
      for g in ["/aws/lambda/${each.value.name}-", "/ecs/${each.value.name}-"] : [
        "${format(local.regional, "logs")}:log-group:${g}*",
        "${format(local.regional, "logs")}:log-group:${g}*:*",
      ]
    ])
  }

  # The daily usage rollup runs one Logs Insights query over the API's log
  # group and reads its results. Both actions take the log group as their resource (AWS Service
  # Authorization Reference, CloudWatch Logs). logs:StopQuery takes no resource and is in Unscoped.
  statement {
    sid     = "UsageQuery"
    actions = ["logs:StartQuery", "logs:GetQueryResults"]
    resources = [
      "${format(local.regional, "logs")}:log-group:/aws/lambda/${each.value.name}-api",
      "${format(local.regional, "logs")}:log-group:/aws/lambda/${each.value.name}-api:*",
    ]
  }

  statement {
    sid       = "Parameters"
    actions   = ["ssm:GetParameter", "ssm:GetParameters"]
    resources = ["${format(local.regional, "ssm")}:parameter/${each.value.name}/*"]
  }

  # IfExists: Lambda checks the execution role's mount permission at CreateFunction without the
  # file system's tags in the request context, so a plain StringEquals denies every function
  # with an EFS access point (AccessDeniedException "does not have permission to mount file
  # system"). Where the tag is present it must still name this environment, so a file system
  # tagged for another environment stays out of reach. The workload identity policies name the
  # file system and access point exactly.
  statement {
    sid       = "EngineFileSystem"
    actions   = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"]
    resources = ["arn:${local.partition}:elasticfilesystem:${var.aws_region}:${var.aws_account_id}:file-system/*"]

    condition {
      test     = "StringEqualsIfExists"
      variable = "aws:ResourceTag/Environment"
      values   = [each.key]
    }
  }

  statement {
    sid       = "EngineImage"
    actions   = ["ecr:BatchCheckLayerAvailability", "ecr:GetDownloadUrlForLayer", "ecr:BatchGetImage"]
    resources = ["${format(local.regional, "ecr")}:repository/${each.value.name}-*"]
  }

  # ECR sign-in, Lambda's VPC network interfaces and stopping a Logs Insights query take no
  # resource ARN. StopQuery cancels a query by its ID and returns no log data.
  statement {
    sid = "Unscoped"
    actions = [
      "ecr:GetAuthorizationToken",
      "logs:StopQuery",
      "ec2:CreateNetworkInterface",
      "ec2:DescribeNetworkInterfaces",
      "ec2:DescribeSubnets",
      "ec2:DeleteNetworkInterface",
      "ec2:AssignPrivateIpAddresses",
      "ec2:UnassignPrivateIpAddresses",
    ]
    resources = ["*"]
  }

  # Explicit, so a resource policy that names a workload role session directly cannot grant
  # these: a boundary's implicit deny does not stop a same-account resource-policy grant.
  statement {
    sid       = "DenyIdentityRoleChainingAndCloudFormation"
    effect    = "Deny"
    actions   = ["iam:*", "organizations:*", "account:*", "sts:*", "sso:*", "identitystore:*", "cloudformation:*"]
    resources = ["*"]
  }

  # Queue policies are the deploy role's to write (deploy.tf, Queues), never a workload's: no
  # resource-policy grant on a queue can hand a workload session policy administration.
  statement {
    sid       = "DenyQueuePolicyAdministration"
    effect    = "Deny"
    actions   = ["sqs:SetQueueAttributes", "sqs:AddPermission", "sqs:RemovePermission"]
    resources = ["*"]
  }

  statement {
    sid     = "DenyState"
    effect  = "Deny"
    actions = ["s3:*", "kms:*"]
    resources = [
      "arn:${local.partition}:s3:::${var.tfstate_bucket}",
      "arn:${local.partition}:s3:::${var.tfstate_bucket}/*",
      var.tfstate_kms_key_arn,
    ]
  }
}

# This environment's two secret keys (secrets.tf), by exact ARN. Kept out of the document
# above because the ARNs exist only after apply: that document stays fully known at plan, which
# is what the offline tests read, and this statement is its own value they can check.
locals {
  boundary_keys = {
    for env in keys(local.envs) : env => {
      Sid      = "Keys"
      Effect   = "Allow"
      Action   = ["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey"]
      Resource = [for kind in ["channel-secrets", "parameters"] : aws_kms_key.secrets["${env}/${kind}"].arn]
    }
  }
}

# An IAM policy's description cannot change in place (the provider replaces the policy), and
# every workload role names this policy as its boundary. Earlier revisions used other
# descriptions, so the description is ignored after creation: a migrated account keeps its old
# text and the policy document updates in place (docs/self-hosting.md).
resource "aws_iam_policy" "boundary" {
  for_each = local.envs

  name        = "${each.value.name}-workload-boundary"
  description = "Permissions boundary for every role infra/ creates in ${each.key}: ${each.key}'s runtime resources only."
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = concat(jsondecode(data.aws_iam_policy_document.boundary[each.key].json).Statement, [local.boundary_keys[each.key]])
  })

  lifecycle {
    ignore_changes = [description]
  }
}

# --- Trust ---

data "aws_iam_policy_document" "trust" {
  for_each = merge(
    { for env, e in local.envs : "${env}/deploy" => "${var.github_subject_prefix}:environment:${env}" },
    { for env, e in local.plan_envs : "${env}/plan" => "${var.github_subject_prefix}:pull_request" },
  )

  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [data.aws_iam_openid_connect_provider.github.arn]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = [each.value]
    }
  }
}

# --- Deploy ---

resource "aws_iam_role" "deploy" {
  for_each = local.envs

  name                 = "${each.value.name}-gha-deploy"
  description          = "GitHub Actions applies of infra/ for ${each.key} (${var.github_repository})"
  assume_role_policy   = data.aws_iam_policy_document.trust["${each.key}/deploy"].json
  max_session_duration = 3600
}

data "aws_iam_policy_document" "deploy_iam" {
  for_each = local.envs

  # Granting or changing a workload role's permissions requires the boundary on that role.
  statement {
    sid = "BoundedWorkloadRoles"
    actions = [
      "iam:CreateRole",
      "iam:PutRolePermissionsBoundary",
      "iam:DetachRolePolicy",
      "iam:PutRolePolicy",
      "iam:DeleteRolePolicy",
    ]
    resources = [each.value.workload_role_arns]

    condition {
      test     = "StringEquals"
      variable = "iam:PermissionsBoundary"
      values   = [each.value.boundary_arn]
    }
  }

  # Attaching a managed policy also requires it to be one of the two infra/ uses.
  statement {
    sid       = "AttachKnownManagedPolicies"
    actions   = ["iam:AttachRolePolicy"]
    resources = [each.value.workload_role_arns]

    condition {
      test     = "StringEquals"
      variable = "iam:PermissionsBoundary"
      values   = [each.value.boundary_arn]
    }

    condition {
      test     = "ArnEquals"
      variable = "iam:PolicyARN"
      values   = local.attachable_policy_arns
    }
  }

  # Operations that cannot widen what a bounded role may do. Trust edits stay on the workload
  # path, where every role carries the boundary.
  statement {
    sid = "ManageWorkloadRoles"
    actions = [
      "iam:GetRole",
      "iam:ListRolePolicies",
      "iam:GetRolePolicy",
      "iam:ListAttachedRolePolicies",
      "iam:ListInstanceProfilesForRole",
      "iam:ListRoleTags",
      "iam:TagRole",
      "iam:UntagRole",
      "iam:UpdateRole",
      "iam:UpdateRoleDescription",
      "iam:UpdateAssumeRolePolicy",
      "iam:DeleteRole",
    ]
    resources = [each.value.workload_role_arns]
  }

  statement {
    sid       = "PassWorkloadRoles"
    actions   = ["iam:PassRole"]
    resources = [each.value.workload_role_arns]

    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["lambda.amazonaws.com", "ecs-tasks.amazonaws.com", "apigateway.amazonaws.com"]
    }
  }

  # ECS and EFS create their service-linked roles on first use in an account.
  statement {
    sid       = "ServiceLinkedRoles"
    actions   = ["iam:CreateServiceLinkedRole"]
    resources = ["${local.iam}:role/aws-service-role/*"]

    condition {
      test     = "StringEquals"
      variable = "iam:AWSServiceName"
      values   = ["ecs.amazonaws.com", "elasticfilesystem.amazonaws.com", "backup.amazonaws.com"]
    }
  }

  statement {
    sid       = "ReadPolicies"
    actions   = ["iam:GetPolicy", "iam:GetPolicyVersion"]
    resources = concat(local.attachable_policy_arns, [each.value.boundary_arn])
  }

  # Explicit denies win over every Allow: the CI identities and the boundary are out of reach.
  statement {
    sid       = "ProtectCiIdentities"
    effect    = "Deny"
    actions   = ["iam:*"]
    resources = each.value.protected_arns
  }

  statement {
    sid       = "NeverRemoveBoundaries"
    effect    = "Deny"
    actions   = ["iam:DeleteRolePermissionsBoundary"]
    resources = ["*"]
  }

  statement {
    sid           = "TrustAndPassOnlyOnTheWorkloadPath"
    effect        = "Deny"
    actions       = ["iam:UpdateAssumeRolePolicy", "iam:PassRole"]
    not_resources = [each.value.workload_role_arns]
  }

  statement {
    sid       = "NoIdentityAdministration"
    effect    = "Deny"
    actions   = concat(local.identity_administration, ["cloudformation:*"])
    resources = ["*"]
  }

  statement {
    sid       = "NoRoleChaining"
    effect    = "Deny"
    actions   = local.role_chaining
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "deploy_iam" {
  for_each = local.envs

  name   = "bounded-workload-roles"
  role   = aws_iam_role.deploy[each.key].id
  policy = data.aws_iam_policy_document.deploy_iam[each.key].json
}

# --- Plan (pull requests) ---
# Plans run with -lock=false -refresh=false: they read the
# environment's state and evaluate infra/'s data sources (availability zones, key lookups).

resource "aws_iam_role" "plan" {
  for_each = local.plan_envs

  name                 = "${each.value.name}-gha-plan"
  description          = "GitHub Actions pull request plans of infra/ for ${each.key} (${var.github_repository})"
  assume_role_policy   = data.aws_iam_policy_document.trust["${each.key}/plan"].json
  max_session_duration = 3600
}

data "aws_iam_policy_document" "plan" {
  for_each = local.plan_envs

  statement {
    sid       = "ReadState"
    actions   = ["s3:GetObject"]
    resources = [each.value.state_object_arn]
  }

  # Unconditioned: init lists workspace prefixes. It reveals key names, not contents.
  statement {
    sid       = "ListState"
    actions   = ["s3:ListBucket"]
    resources = ["arn:${local.partition}:s3:::${var.tfstate_bucket}"]
  }

  statement {
    sid       = "DecryptState"
    actions   = ["kms:Decrypt"]
    resources = [var.tfstate_kms_key_arn]
  }

  # infra/'s data sources: availability zones and the two secret keys, looked up by alias.
  statement {
    sid       = "DataSources"
    actions   = ["ec2:DescribeAvailabilityZones", "kms:DescribeKey"]
    resources = ["*"]
  }

  # The AWS provider describes each DynamoDB table while planning it, even with -refresh=false.
  # Table metadata only: no item, stream or backup reads.
  statement {
    sid       = "PlanTables"
    actions   = ["dynamodb:DescribeTable"]
    resources = ["${format(local.regional, "dynamodb")}:table/${each.value.name}-*"]
  }

  # Importing the Container Insights performance group (infra/dashboard.tf) reads it while planning,
  # even with -refresh=false. DescribeLogGroups takes no narrower resource than every group in the
  # region, and returns names, retention and sizes, never log events. ListTagsForResource is scoped
  # to the one adopted group.
  statement {
    sid       = "PlanLogGroupImport"
    actions   = ["logs:DescribeLogGroups"]
    resources = ["${format(local.regional, "logs")}:log-group:*"]
  }

  statement {
    sid     = "PlanLogGroupTags"
    actions = ["logs:ListTagsForResource"]
    resources = [
      "${format(local.regional, "logs")}:log-group:/aws/ecs/containerinsights/${each.value.name}/performance",
      "${format(local.regional, "logs")}:log-group:/aws/ecs/containerinsights/${each.value.name}/performance:*",
    ]
  }
}

resource "aws_iam_role_policy" "plan" {
  for_each = local.plan_envs

  name   = "plan"
  role   = aws_iam_role.plan[each.key].id
  policy = data.aws_iam_policy_document.plan[each.key].json
}
