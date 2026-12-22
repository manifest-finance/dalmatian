# Offline plan tests with the real AWS provider: fake credentials and no API calls (plan
# creates nothing, aws_iam_policy_document is computed locally, and the one data source that
# would call AWS is overridden). Unlike mocks, this checks the policy JSON itself.
#   cd infra/account && tofu init -backend=false && tofu test

provider "aws" {
  region                      = "us-east-2"
  access_key                  = "test"
  secret_key                  = "test"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
}

override_data {
  target = data.aws_iam_openid_connect_provider.github
  values = {
    arn = "arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com"
  }
}

variables {
  aws_account_id      = "111111111111"
  aws_region          = "us-east-2"
  tfstate_bucket      = "lookout-tfstate-111111111111-us-east-2"
  tfstate_kms_key_arn = "arn:aws:kms:us-east-2:111111111111:key/00000000-0000-0000-0000-000000000000"
  environments = {
    staging = { pull_request_plans = true }
    prod    = { pull_request_plans = false }
  }
  # Explicit, so the committed terraform.tfvars (which tofu test also loads) cannot decide
  # what the tests see; runs that need API IDs set their own. Stripe likewise: its tests are
  # in stripe.tftest.hcl.
  alert_api_ids       = {}
  stripe_environments = []
  # The committed modes change during the live cutover (docs/self-hosting.md); pin the defaults.
  stripe_modes            = {}
  stripe_mode_transitions = []
  # The API address has its own tests (api_domain.tftest.hcl).
  api_domains = {}
}

run "deploy_role_cannot_elevate" {
  command = plan

  assert {
    condition = anytrue([
      for s in jsondecode(data.aws_iam_policy_document.deploy_iam["staging"].json).Statement :
      s.Effect == "Deny" && s.Action == "iam:*" &&
      contains(s.Resource, "arn:aws:iam::111111111111:role/lookout-staging-gha-*") &&
      contains(s.Resource, "arn:aws:iam::111111111111:policy/lookout-staging-gha-*") &&
      contains(s.Resource, "arn:aws:iam::111111111111:policy/lookout-staging-workload-boundary")
    ])
    error_message = "the deploy role must be denied all IAM on the CI roles and the boundary"
  }

  assert {
    condition = alltrue([
      for s in jsondecode(data.aws_iam_policy_document.deploy_iam["staging"].json).Statement :
      s.Condition.StringEquals["iam:PermissionsBoundary"] == "arn:aws:iam::111111111111:policy/lookout-staging-workload-boundary"
      if s.Sid == "BoundedWorkloadRoles"
    ])
    error_message = "creating or granting a workload role requires the boundary"
  }

  assert {
    condition = alltrue(flatten([
      for s in jsondecode(data.aws_iam_policy_document.deploy_iam["staging"].json).Statement : [
        for a in flatten([try(s.Action, [])]) :
        !contains(["iam:AttachRolePolicy", "iam:PutRolePolicy", "iam:CreateRole", "iam:PutRolePermissionsBoundary"], a)
        if s.Effect == "Allow" && !contains(["BoundedWorkloadRoles", "AttachKnownManagedPolicies"], s.Sid)
      ]
    ]))
    error_message = "permission-granting IAM actions may only appear in the bounded statement"
  }

  assert {
    condition = anytrue([
      for s in jsondecode(data.aws_iam_policy_document.deploy_iam["staging"].json).Statement :
      s.Effect == "Deny" && s.Action == "iam:DeleteRolePermissionsBoundary"
    ])
    error_message = "the deploy role must never remove a boundary"
  }

  assert {
    condition = anytrue([
      for s in jsondecode(data.aws_iam_policy_document.deploy_iam["staging"].json).Statement :
      s.Sid == "AttachKnownManagedPolicies" &&
      toset(flatten([try(s.Condition.ArnEquals["iam:PolicyARN"], [])])) == toset([
        "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy",
        "arn:aws:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole",
      ]) &&
      try(s.Condition.StringEquals["iam:PermissionsBoundary"], "") == "arn:aws:iam::111111111111:policy/lookout-staging-workload-boundary"
    ])
    error_message = "attaching a managed policy needs the boundary and one of the two policies infra/ uses"
  }

  assert {
    condition = alltrue([
      for s in jsondecode(data.aws_iam_policy_document.deploy_iam["staging"].json).Statement :
      !contains(flatten([try(s.Action, [])]), "iam:AttachRolePolicy") || s.Sid == "AttachKnownManagedPolicies"
      if s.Effect == "Allow"
    ])
    error_message = "iam:AttachRolePolicy is allowed only with the managed policy condition"
  }
}

run "deploy_role_iam_is_confined_to_the_workload_path" {
  command = plan

  assert {
    condition = alltrue([
      for s in jsondecode(data.aws_iam_policy_document.deploy_iam["staging"].json).Statement :
      s.Resource == "arn:aws:iam::111111111111:role/lookout-staging-workload/*"
      if s.Effect == "Allow" && contains(["BoundedWorkloadRoles", "ManageWorkloadRoles", "PassWorkloadRoles"], s.Sid)
    ])
    error_message = "role management and role passing are limited to the workload path"
  }

  assert {
    condition = anytrue([
      for s in jsondecode(data.aws_iam_policy_document.deploy_iam["staging"].json).Statement :
      s.Sid == "PassWorkloadRoles" &&
      toset(s.Condition.StringEquals["iam:PassedToService"]) == toset(["lambda.amazonaws.com", "ecs-tasks.amazonaws.com", "apigateway.amazonaws.com"])
    ])
    error_message = "workload roles may be passed only to Lambda, ECS tasks and API Gateway"
  }

  assert {
    condition = anytrue([
      for s in jsondecode(data.aws_iam_policy_document.deploy_iam["staging"].json).Statement :
      s.Effect == "Deny" && toset(flatten([try(s.Action, [])])) == toset(["iam:UpdateAssumeRolePolicy", "iam:PassRole"]) &&
      try(s.NotResource, "") == "arn:aws:iam::111111111111:role/lookout-staging-workload/*"
    ])
    error_message = "trust edits and role passing are denied everywhere off the workload path"
  }

  assert {
    condition = anytrue([
      for s in jsondecode(data.aws_iam_policy_document.deploy_iam["staging"].json).Statement :
      s.Effect == "Deny" && contains(flatten([try(s.Action, [])]), "sts:AssumeRole") && contains(flatten([try(s.Action, [])]), "sts:GetFederationToken")
    ])
    error_message = "the deploy role must not chain into other roles"
  }

  assert {
    condition = anytrue([
      for s in jsondecode(data.aws_iam_policy_document.deploy_iam["staging"].json).Statement :
      s.Effect == "Deny" && alltrue([for a in ["iam:*User*", "iam:CreatePolicy", "iam:*OpenIDConnectProvider*", "organizations:*", "cloudformation:*"] : contains(flatten([try(s.Action, [])]), a)])
    ])
    error_message = "identity administration and CloudFormation are explicitly denied"
  }
}

run "deploy_role_has_no_broad_managed_policy" {
  command = plan

  assert {
    condition     = toset(keys(aws_iam_role_policy_attachment.deploy)) == toset(keys(aws_iam_policy.deploy))
    error_message = "the deploy role carries only its own scoped policies (no PowerUserAccess or other AWS managed policy)"
  }

  assert {
    condition     = toset(keys(aws_iam_policy.deploy)) == toset(["staging/named", "staging/service", "prod/named", "prod/service"])
    error_message = "each environment gets a named and a service policy"
  }

  # IAM caps a managed policy at 6,144 characters, whitespace excluded.
  assert {
    condition = alltrue([
      for d in [data.aws_iam_policy_document.deploy_named, data.aws_iam_policy_document.deploy_service, data.aws_iam_policy_document.boundary] :
      alltrue([for env, doc in d : length(jsonencode(jsondecode(doc.json))) < 6144])
    ])
    error_message = "a deploy or boundary policy exceeds the managed policy size limit"
  }

  # The boundary policy adds the Keys statement at apply: two key ARNs of at most 90 characters
  # each, plus its Sid, Effect and actions, stays under 400.
  assert {
    condition     = alltrue([for env, doc in data.aws_iam_policy_document.boundary : length(jsonencode(jsondecode(doc.json))) + 400 < 6144])
    error_message = "the boundary policy with its Keys statement would exceed the managed policy size limit"
  }

  # An inline policy counts toward the role's 10,240-character inline total.
  assert {
    condition     = alltrue([for env, doc in data.aws_iam_policy_document.deploy_iam : length(jsonencode(jsondecode(doc.json))) < 10240])
    error_message = "the deploy role's inline policy exceeds the inline size limit"
  }

  # Every name-scoped grant is on lookout-staging resources, the state object or the state key.
  assert {
    condition = alltrue(flatten([
      for s in jsondecode(data.aws_iam_policy_document.deploy_named["staging"].json).Statement : [
        for r in flatten([s.Resource]) :
        strcontains(r, "lookout-staging") || strcontains(r, "lookout-tfstate-111111111111-us-east-2") || r == "arn:aws:kms:us-east-2:111111111111:key/00000000-0000-0000-0000-000000000000" || r == "*" || endswith(r, ":event-source-mapping:*")
      ]
    ]))
    error_message = "name-scoped grants must stay on Lookout staging resources"
  }

  assert {
    condition = alltrue(flatten([
      for s in jsondecode(data.aws_iam_policy_document.deploy_named["staging"].json).Statement : [
        for r in flatten([s.Resource]) : !strcontains(r, "lookout-prod")
      ]
    ]))
    error_message = "staging's name-scoped grants never name prod resources"
  }

  assert {
    condition = anytrue([
      for s in jsondecode(data.aws_iam_policy_document.deploy_service["staging"].json).Statement :
      s.Effect == "Deny" && contains(flatten([try(s.Action, [])]), "dynamodb:Scan") && contains(flatten([try(s.Action, [])]), "dynamodb:GetItem")
    ])
    error_message = "the deploy role must not read table items"
  }

  # DynamoDB and SQS: control plane only, so no item or message comes back to the deploy role.
  assert {
    condition = alltrue(flatten([
      for s in jsondecode(data.aws_iam_policy_document.deploy_named["staging"].json).Statement : [
        for a in flatten([try(s.Action, [])]) :
        !contains([
          "dynamodb:*", "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:Query",
          "dynamodb:Scan", "dynamodb:BatchWriteItem", "dynamodb:PartiQLSelect", "dynamodb:CreateBackup", "dynamodb:PutResourcePolicy",
          "sqs:*", "sqs:ReceiveMessage", "sqs:SendMessage",
        ], a) && !startswith(a, "ssm:") && !startswith(a, "kms:Create") && a != "kms:*"
      ] if s.Effect == "Allow"
    ]))
    error_message = "the deploy role gets DynamoDB and SQS control-plane actions only, and no SSM or key administration"
  }

  assert {
    condition = anytrue([
      for s in jsondecode(data.aws_iam_policy_document.deploy_service["staging"].json).Statement :
      s.Effect == "Deny" && alltrue([for a in ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:PartiQL*", "dynamodb:CreateBackup", "dynamodb:PutResourcePolicy", "sqs:ReceiveMessage", "sqs:AddPermission", "ssm:GetParameter*"] : contains(flatten([try(s.Action, [])]), a)])
    ])
    error_message = "item writes (which can return old values), backups, resource policies, messages and parameter values are denied"
  }

  assert {
    condition = anytrue([
      for s in jsondecode(data.aws_iam_policy_document.deploy_service["staging"].json).Statement :
      s.Effect == "Deny" && contains(flatten([try(s.Action, [])]), "kms:Decrypt") &&
      try(s.NotResource, "") == "arn:aws:kms:us-east-2:111111111111:key/00000000-0000-0000-0000-000000000000"
    ])
    error_message = "the deploy role may use no KMS key directly but the state key"
  }

  assert {
    condition = anytrue([
      for s in jsondecode(data.aws_iam_policy_document.deploy_service["staging"].json).Statement :
      s.Effect == "Deny" && try(s.Resource, "") == "arn:aws:kms:us-east-2:111111111111:key/00000000-0000-0000-0000-000000000000" && contains(flatten([try(s.NotAction, [])]), "kms:Decrypt")
    ])
    error_message = "the state key is usable but not administrable"
  }

  assert {
    condition = alltrue([
      for s in jsondecode(data.aws_iam_policy_document.deploy_named["staging"].json).Statement :
      !anytrue([for a in flatten([try(s.Action, [])]) : startswith(a, "cloudformation:") || startswith(a, "iam:") || a == "*" || a == "s3:*"])
    ])
    error_message = "the service policies grant no IAM, CloudFormation, s3:* or *"
  }
}

run "boundary_is_an_environment_allowlist" {
  command = plan

  assert {
    condition = alltrue(flatten([
      for s in jsondecode(data.aws_iam_policy_document.boundary["staging"].json).Statement : [
        for a in flatten([try(s.Action, [])]) :
        !endswith(a, ":*") && a != "*" && !startswith(a, "iam:") && !startswith(a, "sts:") && !startswith(a, "s3:") && !startswith(a, "cloudformation:")
      ] if s.Effect == "Allow"
    ]))
    error_message = "the boundary allows named runtime actions only: no wildcards, IAM, STS, S3 or CloudFormation"
  }

  assert {
    condition = anytrue([
      for s in jsondecode(data.aws_iam_policy_document.boundary["staging"].json).Statement :
      s.Sid == "Topics" && s.Effect == "Allow" && flatten([s.Action]) == ["sns:Publish"] &&
      flatten([s.Resource]) == ["arn:aws:sns:us-east-2:111111111111:lookout-staging-feedback"]
    ])
    error_message = "the boundary lets workloads publish to their own environment's feedback topic only, and do nothing else with SNS"
  }

  assert {
    condition = alltrue([
      for s in jsondecode(data.aws_iam_policy_document.boundary["staging"].json).Statement : try(s.NotAction, null) == null
    ])
    error_message = "the boundary has no NotAction allow"
  }

  assert {
    condition = alltrue(flatten([
      for s in jsondecode(data.aws_iam_policy_document.boundary["staging"].json).Statement : [
        for r in flatten([s.Resource]) : !strcontains(r, "lookout-prod")
      ]
    ]))
    error_message = "staging's boundary never names prod resources"
  }

  assert {
    condition = alltrue(flatten([
      for s in jsondecode(data.aws_iam_policy_document.boundary["staging"].json).Statement : [
        for r in flatten([s.Resource]) : r != "*"
      ] if s.Effect == "Allow" && s.Sid != "Unscoped"
    ]))
    error_message = "only ECR sign-in, Lambda network interfaces and Logs Insights results are unscoped"
  }

  assert {
    condition = anytrue([
      for s in jsondecode(data.aws_iam_policy_document.boundary["staging"].json).Statement :
      s.Effect == "Deny" && alltrue([for a in ["iam:*", "organizations:*", "sts:*", "cloudformation:*"] : contains(flatten([try(s.Action, [])]), a)])
    ])
    error_message = "the boundary denies identity administration, STS and CloudFormation explicitly, so resource-policy grants cannot reopen them"
  }

  assert {
    condition = anytrue([
      for s in jsondecode(data.aws_iam_policy_document.boundary["staging"].json).Statement :
      s.Effect == "Deny" &&
      contains(flatten([s.Resource]), "arn:aws:s3:::lookout-tfstate-111111111111-us-east-2/*") &&
      contains(flatten([s.Resource]), "arn:aws:kms:us-east-2:111111111111:key/00000000-0000-0000-0000-000000000000")
    ])
    error_message = "the boundary denies the state bucket and the state key"
  }

  # Keys: only this environment's two secret keys, by ARN. The ARNs are unknown at plan, so this
  # checks the statement's shape: two ARNs from aws_kms_key.secrets, no wildcard, no condition.
  assert {
    condition = alltrue(flatten([
      for s in jsondecode(data.aws_iam_policy_document.boundary["staging"].json).Statement : [
        for a in flatten([try(s.Action, [])]) : !startswith(a, "kms:")
      ] if s.Effect == "Allow"
    ]))
    error_message = "the boundary document allows no KMS action: key use is the Keys statement alone"
  }

  assert {
    condition = (
      local.boundary_keys["staging"].Effect == "Allow" &&
      toset(local.boundary_keys["staging"].Action) == toset(["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey"]) &&
      length(local.boundary_keys["staging"].Resource) == 2 &&
      !can(local.boundary_keys["staging"].Condition)
    )
    error_message = "workloads may use only their own environment's two secret keys, named by ARN"
  }

  assert {
    condition = anytrue([
      for s in jsondecode(data.aws_iam_policy_document.boundary["staging"].json).Statement :
      s.Effect == "Deny" && flatten([s.Resource]) == ["*"] &&
      alltrue([for a in ["sqs:SetQueueAttributes", "sqs:AddPermission", "sqs:RemovePermission"] : contains(flatten([try(s.Action, [])]), a)])
    ])
    error_message = "the boundary denies queue-policy administration, so no queue resource policy can delegate it to a workload"
  }

  # AlertIngest exists only once the environment's API ID is known.
  assert {
    condition = alltrue([
      for s in jsondecode(data.aws_iam_policy_document.boundary["staging"].json).Statement : try(s.Sid, "") != "AlertIngest"
    ])
    error_message = "without alert_api_ids no workload may invoke any API"
  }
}

# Lambda validates an EFS mount at CreateFunction without the file system's tags; a boundary
# that requires the tag outright refused the compiler on the first staging apply.
run "boundary_admits_efs_mounts_lambda_can_validate" {
  command = plan

  assert {
    condition = one([
      for s in jsondecode(data.aws_iam_policy_document.boundary["staging"].json).Statement : s
      if try(s.Sid, "") == "EngineFileSystem"
      ]).Condition == {
      StringEqualsIfExists = { "aws:ResourceTag/Environment" = "staging" }
    }
    error_message = "the EFS mount grant tolerates a missing tag but refuses another environment's"
  }

  assert {
    condition = toset(flatten([one([
      for s in jsondecode(data.aws_iam_policy_document.boundary["staging"].json).Statement : s
      if try(s.Sid, "") == "EngineFileSystem"
    ]).Action])) == toset(["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"])
    error_message = "workloads may mount and write, never ClientRootAccess"
  }
}

run "alert_ingest_names_the_environment_api" {
  command = plan

  variables {
    alert_api_ids = { staging = "abc123defg", prod = "zzz999yyyy" }
  }

  assert {
    condition = [
      for s in jsondecode(data.aws_iam_policy_document.boundary["staging"].json).Statement : flatten([s.Resource]) if try(s.Sid, "") == "AlertIngest"
    ] == [["arn:aws:execute-api:us-east-2:111111111111:abc123defg/*/POST/internal/alerts"]]
    error_message = "staging's engine may invoke only staging's alert route"
  }
}

run "rejects_alert_api_id_for_unknown_environment" {
  command = plan

  variables {
    environments  = { staging = { pull_request_plans = true } }
    alert_api_ids = { prod = "abc123defg" }
  }

  expect_failures = [var.alert_api_ids]
}

run "secret_keys_refuse_the_ci_roles" {
  command = plan

  assert {
    condition = alltrue([
      for env in ["staging", "prod"] :
      aws_ssm_parameter.api_secret_key[env].key_id == "alias/lookout-${env}-parameters" &&
      aws_ssm_parameter.engine_rpc_url[env].key_id == "alias/lookout-${env}-parameters"
    ])
    error_message = "the parameters name their key by alias, the form a hand write records"
  }

  assert {
    condition     = toset(keys(aws_kms_key.secrets)) == toset(["staging/channel-secrets", "staging/parameters", "prod/channel-secrets", "prod/parameters"])
    error_message = "each environment gets its channel-secrets and parameters keys here, not in infra/"
  }

  assert {
    condition = alltrue([
      for k, doc in data.aws_iam_policy_document.key : anytrue([
        for s in jsondecode(doc.json).Statement :
        s.Effect == "Deny" && s.Principal == { AWS = "*" } && try(s.NotAction, "") == "kms:DescribeKey" &&
        try(s.Condition.ArnLike["aws:PrincipalArn"], "") == "arn:aws:iam::111111111111:role/lookout-*-gha-*"
      ])
    ])
    error_message = "every secret key denies the CI roles everything but DescribeKey"
  }

  assert {
    condition = alltrue([
      for k, doc in data.aws_iam_policy_document.key : anytrue([
        for s in jsondecode(doc.json).Statement :
        s.Sid == "AdministerThroughIamExceptCiAndWorkloads" &&
        toset(s.Condition.ArnNotLike["aws:PrincipalArn"]) == toset(["arn:aws:iam::111111111111:role/lookout-*-gha-*", "arn:aws:iam::111111111111:role/lookout-*-workload/*"])
      ])
    ])
    error_message = "IAM-delegated administration excludes the CI and workload roles"
  }

  assert {
    condition = toset([
      for s in jsondecode(data.aws_iam_policy_document.key["staging/channel-secrets"].json).Statement :
      "${s.Condition.ArnEquals["aws:PrincipalArn"]} ${join(",", sort(flatten([s.Action])))}" if try(s.Condition.ArnEquals, null) != null
      ]) == toset([
      "arn:aws:iam::111111111111:role/lookout-staging-workload/lookout-staging-api kms:Decrypt,kms:Encrypt,kms:GenerateDataKey",
      "arn:aws:iam::111111111111:role/lookout-staging-workload/lookout-staging-router kms:Decrypt",
    ])
    error_message = "only the staging API and router use the staging channel-secrets key"
  }

  assert {
    condition = toset([
      for s in jsondecode(data.aws_iam_policy_document.key["staging/parameters"].json).Statement :
      "${s.Condition.ArnEquals["aws:PrincipalArn"]} ${join(",", sort(flatten([s.Action])))}" if try(s.Condition.ArnEquals, null) != null
      ]) == toset([
      "arn:aws:iam::111111111111:role/lookout-staging-workload/lookout-staging-api kms:Decrypt",
      "arn:aws:iam::111111111111:role/lookout-staging-workload/lookout-staging-engine-execution kms:Decrypt",
      "arn:aws:iam::111111111111:role/lookout-staging-workload/lookout-staging-billing-sweeper kms:Decrypt",
      "arn:aws:iam::111111111111:role/lookout-staging-workload/lookout-staging-ops-notify kms:Decrypt",
    ])
    error_message = "only the staging API, engine execution role, billing sweeper and ops notifier decrypt the staging parameters"
  }

  assert {
    condition     = aws_ssm_parameter.ops_discord_webhook["staging"].name == "/lookout-staging/ops/discord-webhook" && aws_ssm_parameter.ops_discord_webhook["staging"].type == "SecureString" && aws_ssm_parameter.ops_discord_webhook["staging"].value_wo_version == 1
    error_message = "the ops Discord webhook is a SecureString placeholder written once through value_wo"
  }

  assert {
    condition     = aws_ssm_parameter.api_secret_key["staging"].value_wo_version == 1 && aws_ssm_parameter.engine_rpc_url["staging"].value_wo_version == 1 && aws_ssm_parameter.api_secret_key["staging"].type == "SecureString"
    error_message = "secret parameters are SecureString, written once through value_wo, never stored in state"
  }
}

run "plan_role_is_narrow_and_staging_only" {
  command = plan

  assert {
    condition     = keys(aws_iam_role.plan) == ["staging"]
    error_message = "only staging gets a pull request plan role"
  }

  assert {
    condition = toset(flatten([
      for s in jsondecode(data.aws_iam_policy_document.plan["staging"].json).Statement :
      flatten([try(s.Action, [])])
    ])) == toset(["s3:GetObject", "s3:ListBucket", "kms:Decrypt", "ec2:DescribeAvailabilityZones", "kms:DescribeKey", "dynamodb:DescribeTable", "logs:DescribeLogGroups", "logs:ListTagsForResource"])
    error_message = "the plan role may read its state, list AZs, describe keys, describe its tables and read log group metadata, nothing else"
  }

  assert {
    condition = toset(flatten([one([
      for s in jsondecode(data.aws_iam_policy_document.plan["staging"].json).Statement : s
      if try(s.Sid, "") == "PlanLogGroupTags"
    ]).Resource])) == toset(["arn:aws:logs:us-east-2:111111111111:log-group:/aws/ecs/containerinsights/lookout-staging/performance", "arn:aws:logs:us-east-2:111111111111:log-group:/aws/ecs/containerinsights/lookout-staging/performance:*"])
    error_message = "the plan role reads tags of the adopted Container Insights group only"
  }

  assert {
    condition = one([
      for s in jsondecode(data.aws_iam_policy_document.plan["staging"].json).Statement : s
      if try(s.Sid, "") == "PlanTables"
    ]).Resource == "arn:aws:dynamodb:us-east-2:111111111111:table/lookout-staging-*"
    error_message = "the plan role describes only staging's tables"
  }

  assert {
    condition = anytrue([
      for s in jsondecode(data.aws_iam_policy_document.plan["staging"].json).Statement :
      s.Action == "s3:GetObject" && s.Resource == "arn:aws:s3:::lookout-tfstate-111111111111-us-east-2/lookout-api/staging.tfstate"
    ])
    error_message = "the plan role reads the staging state object only"
  }

  assert {
    condition     = jsondecode(data.aws_iam_policy_document.trust["staging/plan"].json).Statement[0].Condition.StringEquals["token.actions.githubusercontent.com:sub"] == "repo:example-org@1/dalmatian-api@1:pull_request"
    error_message = "the plan role trusts pull requests of this repository, by its immutable subject"
  }

  assert {
    condition     = jsondecode(data.aws_iam_policy_document.trust["prod/deploy"].json).Statement[0].Condition.StringEquals["token.actions.githubusercontent.com:sub"] == "repo:example-org@1/dalmatian-api@1:environment:prod"
    error_message = "the prod deploy role trusts only the prod GitHub environment, by its immutable subject"
  }
}

run "suspending_pull_request_plans_keeps_every_environment" {
  command = plan

  variables {
    suspend_pull_request_plans = true
  }

  assert {
    condition     = length(aws_iam_role.plan) == 0 && length(aws_iam_role_policy.plan) == 0
    error_message = "suspend_pull_request_plans removes every plan role and its policy"
  }

  assert {
    condition     = !contains(keys(data.aws_iam_policy_document.trust), "staging/plan")
    error_message = "no pull request trust remains while plans are suspended"
  }

  assert {
    condition     = toset(keys(aws_iam_role.deploy)) == toset(["staging", "prod"]) && length(aws_ssm_parameter.api_secret_key) == 2
    error_message = "suspending plans leaves every environment's deploy role and secrets in the plan"
  }
}

run "rejects_prod_pull_request_plans" {
  command = plan

  variables {
    environments = {
      prod = { pull_request_plans = true }
    }
  }

  expect_failures = [var.environments]
}

# Adoption itself reads AWS on import, so offline tests check only its input.
run "rejects_malformed_adopted_key_id" {
  command = plan

  variables {
    adopt_existing_secrets = { staging = { channel_secrets_key_id = "alias/lookout-staging-channel-secrets", parameters_key_id = "00000000-0000-0000-0000-000000000000" } }
  }

  expect_failures = [var.adopt_existing_secrets]
}

# GitHub issues immutable subjects for this repository; the classic owner/name form would
# never match a token, so it is refused rather than applied.
run "rejects_classic_subject_prefix" {
  command = plan

  variables {
    github_subject_prefix = "repo:example-org/dalmatian-api"
  }

  expect_failures = [var.github_subject_prefix]
}

# The deploy role manages its environment's dashboards and the Container Insights log group
# ECS creates, and nothing beyond; workloads may query only the API's log group.
run "telemetry_grants_are_scoped" {
  command = plan

  assert {
    condition = anytrue([
      for st in jsondecode(data.aws_iam_policy_document.deploy_named["staging"].json).Statement :
      st.Sid == "Dashboards" && flatten([st.Resource]) == ["arn:aws:cloudwatch::111111111111:dashboard/lookout-staging-*"]
    ])
    error_message = "the deploy role's dashboard grant must be on lookout-staging-* dashboards only"
  }

  assert {
    condition = anytrue([
      for st in jsondecode(data.aws_iam_policy_document.deploy_named["staging"].json).Statement :
      st.Sid == "LogGroups" &&
      contains(flatten([st.Resource]), "arn:aws:logs:us-east-2:111111111111:log-group:/aws/ecs/containerinsights/lookout-staging/performance") &&
      length([for r in flatten([st.Resource]) : r if strcontains(r, "containerinsights")]) == 2 &&
      alltrue([for r in flatten([st.Resource]) : !strcontains(r, "containerinsights") || startswith(r, "arn:aws:logs:us-east-2:111111111111:log-group:/aws/ecs/containerinsights/lookout-staging/performance")])
    ])
    error_message = "the deploy role must reach the staging Container Insights performance group, and no other group under the cluster"
  }

  assert {
    condition = anytrue([
      for st in jsondecode(data.aws_iam_policy_document.boundary["staging"].json).Statement :
      st.Sid == "UsageQuery" &&
      toset(flatten([st.Action])) == toset(["logs:StartQuery", "logs:GetQueryResults"]) &&
      alltrue([for r in flatten([st.Resource]) : startswith(r, "arn:aws:logs:us-east-2:111111111111:log-group:/aws/lambda/lookout-staging-api")])
    ])
    error_message = "workloads may start Logs Insights queries and read their results on the staging API log group only"
  }

  assert {
    condition = alltrue([
      for st in jsondecode(data.aws_iam_policy_document.boundary["staging"].json).Statement :
      !contains(flatten([st.Action]), "logs:GetQueryResults") || st.Sid == "UsageQuery"
    ])
    error_message = "logs:GetQueryResults must be scoped to the API log group, never granted on *"
  }
}
