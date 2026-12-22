output "api_endpoint" {
  description = "Base URL of the control plane HTTP API."
  value       = aws_apigatewayv2_api.control.api_endpoint
}

output "public_api_url" {
  description = "The address people and agents are given for this API (LOOKOUT_OAUTH_ISSUER): var.public_api_url, or api_endpoint when that is unset."
  value       = local.public_api_url
}

output "control_api_id" {
  description = "infra/account's alert_api_ids value for this environment (docs/self-hosting.md)."
  value       = aws_apigatewayv2_api.control.id
}

output "alert_ingest_url" {
  description = "LOOKOUT_ALERT_URL for the engine's notify script (IAM-authorized)."
  value       = local.alert_ingest_url
}

output "alert_bus_name" {
  value = aws_cloudwatch_event_bus.alerts.name
}

output "tables" {
  value = { for k, t in local.tables : k => t.name }
}

output "queues" {
  value = {
    apply        = aws_sqs_queue.apply.url
    apply_dlq    = aws_sqs_queue.apply_dlq.url
    delivery     = aws_sqs_queue.delivery.url
    delivery_dlq = aws_sqs_queue.delivery_dlq.url
  }
}

output "functions" {
  value = {
    api      = module.api.function_name
    compiler = module.compiler.function_name
    router   = module.router.function_name
  }
}

output "engine_ecr_repository_url" {
  value = aws_ecr_repository.engine.repository_url
}

output "api_secret_key_parameter" {
  value = local.api_secret_key_parameter.name
}

output "engine_rpc_url_parameter" {
  description = "SSM parameter whose value must be set once (docs/self-hosting.md)."
  value       = local.engine_rpc_url_parameter.name
}

output "channel_secrets_kms_key_arn" {
  value = data.aws_kms_key.channel_secrets.arn
}

output "ops_alarm_topic_arn" {
  value = aws_sns_topic.ops.arn
}


