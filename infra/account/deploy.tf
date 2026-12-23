# The deploy role's service permissions: what applying infra/ for one environment needs, and
# no more than the resource identifiers allow. Replaces PowerUserAccess.
#
# Scoped by name: every resource infra/ names starts with lookout-<env> (infra/main.tf
# local.name), so DynamoDB, SQS, SNS, EventBridge, Lambda, log groups, alarms, ECR and ECS are
# granted on lookout-<env>-* ARNs only. DynamoDB and SQS get control-plane actions only: no
# item or message operations.
#
# Scoped by service: VPC networking, EFS and API Gateway get AWS-assigned IDs, and their create
# calls take no resource ARN, so they are granted by action within that service.
#
# No secrets: infra/ creates no KMS keys or SSM parameters (infra/account/secrets.tf owns them),
# so this role has no SSM access and may use no KMS key but the state key. It may describe keys,
# which is how infra/ looks them up.
# Tightening them further with tag conditions needs a live apply to prove, and is the next step
# once the account exists.
#
# Split in two managed policies because a single one is capped at 6,144 characters.

locals {
  # format(local.regional, "<service>") is that service's ARN prefix in this account and region.
  regional = "arn:${data.aws_partition.current.partition}:%s:${var.aws_region}:${var.aws_account_id}"
}

data "aws_iam_policy_document" "deploy_named" {
  for_each = local.envs

  statement {
    sid     = "State"
    actions = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    # The state object and its lock (use_lockfile writes <key>.tflock).
    resources = [each.value.state_object_arn, "${each.value.state_object_arn}.tflock"]
  }

  statement {
    sid       = "StateList"
    actions   = ["s3:ListBucket"]
    resources = ["arn:${local.partition}:s3:::${var.tfstate_bucket}"]
  }

  statement {
    sid       = "StateKey"
    actions   = ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
    resources = [var.tfstate_kms_key_arn]
  }

  statement {
    sid = "Tables"
    actions = [
      "dynamodb:CreateTable",
      "dynamodb:DeleteTable",
      "dynamodb:UpdateTable",
      "dynamodb:DescribeTable",
      "dynamodb:DescribeTimeToLive",
      "dynamodb:UpdateTimeToLive",
      "dynamodb:DescribeContinuousBackups",
      "dynamodb:UpdateContinuousBackups",
      "dynamodb:DescribeContributorInsights",
      "dynamodb:DescribeKinesisStreamingDestination",
      "dynamodb:ListTagsOfResource",
      "dynamodb:TagResource",
      "dynamodb:UntagResource",
    ]
    resources = [
      "${format(local.regional, "dynamodb")}:table/${each.value.name}-*",
      "${format(local.regional, "dynamodb")}:table/${each.value.name}-*/*",
    ]
  }

  # SetQueueAttributes is how OpenTofu writes infra/'s two queue policies (bus.tf), and SQS has
  # no condition key that tells a Policy write from any other attribute, so it stays. Accepted:
  # a queue policy can grant message access on this environment's queues only, and this role
  # already ships the code that reads them; it applies only main (docs/self-hosting.md,
  # step 3), where a stack test (queue_policies_admit_only_the_alert_rule) pins both policies
  # to EventBridge's alert rule.
  # AddPermission, the other way to grant on a queue, is denied in NoData. The workload boundary
  # denies SetQueueAttributes, AddPermission and RemovePermission outright, so a queue policy
  # cannot delegate policy administration to a workload session: it stays with this role.
  statement {
    sid = "Queues"
    actions = [
      "sqs:CreateQueue",
      "sqs:DeleteQueue",
      "sqs:GetQueueAttributes",
      "sqs:SetQueueAttributes",
      "sqs:GetQueueUrl",
      "sqs:ListQueueTags",
      "sqs:TagQueue",
      "sqs:UntagQueue",
    ]
    resources = ["${format(local.regional, "sqs")}:${each.value.name}-*"]
  }

  statement {
    sid       = "Topics"
    actions   = ["sns:*"]
    resources = ["${format(local.regional, "sns")}:${each.value.name}-*"]
  }

  statement {
    sid     = "Events"
    actions = ["events:*"]
    resources = [
      "${format(local.regional, "events")}:event-bus/${each.value.name}-*",
      "${format(local.regional, "events")}:rule/${each.value.name}-*",
    ]
  }

  statement {
    sid     = "Functions"
    actions = ["lambda:*"]
    resources = [
      "${format(local.regional, "lambda")}:function:${each.value.name}-*",
      "${format(local.regional, "lambda")}:event-source-mapping:*",
    ]
  }

  # Event source mappings are created against a function, before they have an ARN.
  statement {
    sid       = "EventSourceMappings"
    actions   = ["lambda:CreateEventSourceMapping", "lambda:ListEventSourceMappings", "lambda:GetEventSourceMapping"]
    resources = ["*"]
  }

  statement {
    sid     = "LogGroups"
    actions = ["logs:*"]
    resources = concat(
      flatten([
        for g in ["/aws/lambda/${each.value.name}-", "/aws/apigateway/${each.value.name}-", "/ecs/${each.value.name}-"] : [
          "${format(local.regional, "logs")}:log-group:${g}*",
          "${format(local.regional, "logs")}:log-group:${g}*:*",
        ]
      ]),
      # ECS creates the cluster's Container Insights performance group itself; infra/ adopts that
      # one group to set its retention. No other group under the cluster prefix.
      [
        "${format(local.regional, "logs")}:log-group:/aws/ecs/containerinsights/${each.value.name}/performance",
        "${format(local.regional, "logs")}:log-group:/aws/ecs/containerinsights/${each.value.name}/performance:*",
      ],
    )
  }

  statement {
    sid       = "Alarms"
    actions   = ["cloudwatch:*"]
    resources = ["${format(local.regional, "cloudwatch")}:alarm:${each.value.name}-*"]
  }

  # The environment's ops dashboard. Dashboard ARNs carry no region.
  statement {
    sid       = "Dashboards"
    actions   = ["cloudwatch:PutDashboard", "cloudwatch:GetDashboard", "cloudwatch:DeleteDashboards"]
    resources = ["arn:${local.partition}:cloudwatch::${var.aws_account_id}:dashboard/${each.value.name}-*"]
  }


  statement {
    sid       = "Repository"
    actions   = ["ecr:*"]
    resources = ["${format(local.regional, "ecr")}:repository/${each.value.name}-*"]
  }

  statement {
    sid     = "Ecs"
    actions = ["ecs:*"]
    resources = [
      "${format(local.regional, "ecs")}:cluster/${each.value.name}",
      "${format(local.regional, "ecs")}:service/${each.value.name}/*",
      "${format(local.regional, "ecs")}:task-definition/${each.value.name}-*:*",
    ]
  }

}

data "aws_iam_policy_document" "deploy_service" {
  for_each = local.envs

  # Lists and descriptions the provider makes before it knows an ARN.
  statement {
    sid = "Describe"
    actions = [
      "ec2:Describe*",
      "ecs:CreateCluster",
      "ecs:RegisterTaskDefinition",
      "ecs:DeregisterTaskDefinition",
      "ecs:DescribeTaskDefinition",
      "ecs:ListTaskDefinitions",
      "kms:DescribeKey",
      "logs:DescribeLogGroups",
      "logs:ListTagsForResource",
      "cloudwatch:DescribeAlarms",
      "ecr:GetAuthorizationToken",
    ]
    resources = ["*"]
  }

  # HTTP API access logging to CloudWatch Logs.
  statement {
    sid = "ApiAccessLogDelivery"
    actions = [
      "logs:CreateLogDelivery",
      "logs:GetLogDelivery",
      "logs:UpdateLogDelivery",
      "logs:DeleteLogDelivery",
      "logs:ListLogDeliveries",
      "logs:PutResourcePolicy",
      "logs:DescribeResourcePolicies",
    ]
    resources = ["*"]
  }

  statement {
    sid = "Network"
    actions = [
      "ec2:CreateVpc",
      "ec2:DeleteVpc",
      "ec2:ModifyVpcAttribute",
      "ec2:CreateSubnet",
      "ec2:DeleteSubnet",
      "ec2:ModifySubnetAttribute",
      "ec2:CreateInternetGateway",
      "ec2:DeleteInternetGateway",
      "ec2:AttachInternetGateway",
      "ec2:DetachInternetGateway",
      "ec2:CreateRouteTable",
      "ec2:DeleteRouteTable",
      "ec2:CreateRoute",
      "ec2:DeleteRoute",
      "ec2:ReplaceRoute",
      "ec2:AssociateRouteTable",
      "ec2:DisassociateRouteTable",
      "ec2:CreateSecurityGroup",
      "ec2:DeleteSecurityGroup",
      "ec2:AuthorizeSecurityGroupIngress",
      "ec2:AuthorizeSecurityGroupEgress",
      "ec2:RevokeSecurityGroupIngress",
      "ec2:RevokeSecurityGroupEgress",
      "ec2:ModifySecurityGroupRules",
      "ec2:UpdateSecurityGroupRuleDescriptionsIngress",
      "ec2:UpdateSecurityGroupRuleDescriptionsEgress",
      "ec2:CreateVpcEndpoint",
      "ec2:DeleteVpcEndpoints",
      "ec2:ModifyVpcEndpoint",
      "ec2:CreateNetworkInterface",
      "ec2:DeleteNetworkInterface",
      "ec2:CreateTags",
      "ec2:DeleteTags",
    ]
    resources = ["*"]
  }

  statement {
    sid       = "FileSystem"
    actions   = ["elasticfilesystem:*"]
    resources = ["*"]
  }


  statement {
    sid       = "HttpApi"
    actions   = ["apigateway:GET", "apigateway:POST", "apigateway:PUT", "apigateway:PATCH", "apigateway:DELETE", "apigateway:TagResource", "apigateway:UntagResource"]
    resources = ["arn:${local.partition}:apigateway:${var.aws_region}::/apis", "arn:${local.partition}:apigateway:${var.aws_region}::/apis/*", "arn:${local.partition}:apigateway:${var.aws_region}::/tags/*"]
  }

  # The deploy role manages Lookout's infrastructure, not its data. Belt and braces over the
  # allowlists above: no table item, stream, backup or resource-policy operation (a write can
  # return the old item), no queue messages or AddPermission grants, no parameter values, and no
  # cryptographic use of any key but the state key.
  statement {
    sid    = "NoData"
    effect = "Deny"
    actions = [
      "dynamodb:GetItem",
      "dynamodb:BatchGetItem",
      "dynamodb:Query",
      "dynamodb:Scan",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:DeleteItem",
      "dynamodb:BatchWriteItem",
      "dynamodb:TransactGetItems",
      "dynamodb:TransactWriteItems",
      "dynamodb:ConditionCheckItem",
      "dynamodb:PartiQL*",
      "dynamodb:GetRecords",
      "dynamodb:GetShardIterator",
      "dynamodb:ExportTableToPointInTime",
      "dynamodb:RestoreTable*",
      "dynamodb:CreateBackup",
      "dynamodb:PutResourcePolicy",
      "sqs:ReceiveMessage",
      "sqs:SendMessage",
      "sqs:StartMessageMoveTask",
      "sqs:AddPermission",
      "ssm:GetParameter*",
    ]
    resources = ["*"]
  }

  statement {
    sid    = "NoKeyUseButState"
    effect = "Deny"
    actions = [
      "kms:Decrypt",
      "kms:Encrypt",
      "kms:GenerateDataKey*",
      "kms:ReEncrypt*",
      "kms:CreateGrant",
    ]
    not_resources = [var.tfstate_kms_key_arn]

    # Direct calls only. Services such as EFS use AWS managed keys on the caller's behalf when
    # they create encrypted resources; the Lookout secret keys refuse the CI roles in their own
    # key policies (secrets.tf), via a service or not.
    condition {
      test     = "Null"
      variable = "kms:ViaService"
      values   = ["true"]
    }
  }


  # The state key protects every environment's state: usable, never administrable.
  statement {
    sid         = "StateKeyIsNotAdministrable"
    effect      = "Deny"
    not_actions = ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
    resources   = [var.tfstate_kms_key_arn]
  }
}

resource "aws_iam_policy" "deploy" {
  for_each = {
    for pair in setproduct(keys(local.envs), ["named", "service"]) : "${pair[0]}/${pair[1]}" => {
      env  = pair[0]
      kind = pair[1]
    }
  }

  name        = "${local.envs[each.value.env].name}-gha-deploy-${each.value.kind}"
  description = "Service permissions of ${local.envs[each.value.env].name}-gha-deploy (${each.value.kind == "named" ? "Lookout resources by name" : "by service, where AWS assigns the identifier"})."
  policy = (each.value.kind == "named"
    ? data.aws_iam_policy_document.deploy_named[each.value.env].json
  : data.aws_iam_policy_document.deploy_service[each.value.env].json)
}

resource "aws_iam_role_policy_attachment" "deploy" {
  for_each = aws_iam_policy.deploy

  role       = aws_iam_role.deploy[split("/", each.key)[0]].name
  policy_arn = each.value.arn
}
