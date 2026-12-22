# HTTP API for the control plane. Every public route goes to the API Lambda (payload 2.0,
# src/lambda.ts); the Lambda does its own routing and auth (TokenVerifier). One extra route
# is the engine's alert ingest.

# Its execute-api address (https://<id>.execute-api.<region>.amazonaws.com) is in every installed
# command, CI job, Claude connector and team's notes, in the engine's alert URL and in the Stripe
# webhook endpoint (infra/account/stripe.tf). The address holds the API's ID, so it lasts only as
# long as this resource: never replace or destroy it, and never turn the execute-api endpoint off.
# The public name (var.public_api_url, infra/account/api_domain.tf) is a custom domain mapped to
# this API beside that address, not instead of it. The CLI refuses redirects, so the old address
# must keep answering itself.
resource "aws_apigatewayv2_api" "control" {
  name          = "${local.name}-api"
  protocol_type = "HTTP"
  description   = "Lookout control plane"

  disable_execute_api_endpoint = false

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_cloudwatch_log_group" "api_access" {
  name              = "/aws/apigateway/${local.name}-api"
  retention_in_days = var.lambda_log_retention_days
}

resource "aws_apigatewayv2_stage" "default" {
  api_id      = aws_apigatewayv2_api.control.id
  name        = "$default"
  auto_deploy = true

  default_route_settings {
    throttling_burst_limit = 200
    throttling_rate_limit  = 100
  }

  # The engine's alerts get throttle settings of their own. AWS does not document whether the
  # default settings above are counted per route or across the stage, so without this a busy public
  # API might use up the ingest's allowance. The numbers match the default: the engine runs one
  # notify script per match, one after another within a block, and stays far below them.
  route_settings {
    route_key              = local.ingest_route_key
    throttling_burst_limit = 200
    throttling_rate_limit  = 100
  }

  # API Gateway refuses settings for a route that does not exist yet.
  depends_on = [aws_apigatewayv2_route.ingest]

  access_log_settings {
    destination_arn = aws_cloudwatch_log_group.api_access.arn
    format = jsonencode({
      requestId      = "$context.requestId"
      ip             = "$context.identity.sourceIp"
      method         = "$context.httpMethod"
      path           = "$context.path"
      routeKey       = "$context.routeKey"
      status         = "$context.status"
      latencyMs      = "$context.responseLatency"
      integrationErr = "$context.integrationErrorMessage"
      # Why the gateway itself refused a request (e.g. a 403 before any integration ran), and the
      # IAM caller it authenticated, empty when the SigV4 signature did not verify.
      errorType = "$context.error.responseType"
      caller    = "$context.identity.userArn"
    })
  }
}

resource "aws_apigatewayv2_integration" "api" {
  api_id                 = aws_apigatewayv2_api.control.id
  integration_type       = "AWS_PROXY"
  integration_uri        = module.api.invoke_arn
  payload_format_version = "2.0"
  timeout_milliseconds   = 30000
}

resource "aws_apigatewayv2_route" "default" {
  api_id    = aws_apigatewayv2_api.control.id
  route_key = "$default"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_lambda_permission" "api_gateway" {
  statement_id  = "AllowHttpApi"
  action        = "lambda:InvokeFunction"
  function_name = module.api.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.control.execution_arn}/*/*"
}

# --- Alert ingest ---
# The notify script POSTs one envelope per matched event to LOOKOUT_ALERT_URL. This route
# invokes the ingest Lambda (lambda.tf, module "ingest"), which puts the request body on the
# alert bus as the event detail. It is IAM-authorized: only the engine task role may invoke it,
# so the notify script must sign its request with the task role's credentials (SigV4, service
# execute-api). No shared secret or token authorizer.
#
# Why a Lambda and not the EventBridge-PutEvents service integration: that integration makes
# API Gateway assume a role (credentials_arn), and on an HTTP API that assume carries neither
# aws:SourceAccount nor aws:SourceArn. A plain StringEquals on
# aws:SourceAccount refuses every assume, and a plain ArnLike on aws:SourceArn does the same
# (500 API_CONFIGURATION_ERROR). With the keys absent, the role's trust was the
# service principal alone, so any API Gateway API in any account could name it. A Lambda
# integration needs no role: API Gateway invokes the function under the resource-based
# permission below, whose source ARN pins this API and this route.

resource "aws_apigatewayv2_integration" "ingest" {
  api_id                 = aws_apigatewayv2_api.control.id
  integration_type       = "AWS_PROXY"
  integration_uri        = module.ingest.invoke_arn
  payload_format_version = "2.0"
  # Past the function's own timeout (local.function_timeouts.ingest) and inside the notify
  # script's 5s wait.
  timeout_milliseconds = 4500

  # The route must never point at the function before API Gateway may invoke it.
  depends_on = [aws_lambda_permission.ingest]

  # Moving off the EventBridge-PutEvents subtype replaces the integration, and API Gateway
  # refuses to delete one a route still targets: create the new one, repoint the route, then
  # delete the old.
  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_lambda_permission" "ingest" {
  statement_id  = "AllowAlertIngestRoute"
  action        = "lambda:InvokeFunction"
  function_name = module.ingest.function_name
  principal     = "apigateway.amazonaws.com"
  # <api execution ARN>/<stage>/<method>/<path>: any stage of this API, only the ingest route.
  source_arn = "${aws_apigatewayv2_api.control.execution_arn}/*/POST/internal/alerts"
}

locals {
  ingest_route_key = "POST /internal/alerts"
  alert_ingest_url = "${aws_apigatewayv2_api.control.api_endpoint}/internal/alerts"
  # The address people and agents are given (var.public_api_url); the alert URL above stays on
  # the execute-api address.
  public_api_url = var.public_api_url != null ? var.public_api_url : aws_apigatewayv2_api.control.api_endpoint
}

resource "aws_apigatewayv2_route" "ingest" {
  api_id             = aws_apigatewayv2_api.control.id
  route_key          = local.ingest_route_key
  target             = "integrations/${aws_apigatewayv2_integration.ingest.id}"
  authorization_type = "AWS_IAM"
}
