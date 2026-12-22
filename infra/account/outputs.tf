output "deploy_role_arns" {
  description = "Set each as the GitHub environment variable AWS_DEPLOY_ROLE_ARN of that environment."
  value       = { for env, r in aws_iam_role.deploy : env => r.arn }
}

output "plan_role_arns" {
  description = "Set as the repository variable <ENV>_PLAN_ROLE_ARN (staging only)."
  value       = { for env, r in aws_iam_role.plan : env => r.arn }
}

output "workload_boundary_arns" {
  value = { for env, p in aws_iam_policy.boundary : env => p.arn }
}

output "stripe_webhook_endpoints" {
  description = "Per environment in stripe_environments, the Stripe webhook endpoint ID and URL. The signing secret is in /lookout-<env>/api/stripe-webhook-secret, not here."
  value       = { for env, e in stripe_webhook_endpoint.api : env => { id = e.id, url = e.url } }
}

output "stripe_lookup_keys" {
  description = "Per environment and plan, the price lookup_key the API's catalogue must name."
  value       = { for k, p in stripe_price.plan : k => p.lookup_key }
}

output "stripe_billing_portal_configurations" {
  description = "Per environment in stripe_environments, the ID of the Billing Portal configuration the API opens. The API finds it by its metadata, not by this ID."
  value       = { for env, c in stripe_billing_portal_configuration.api : env => c.id }
}

# The two DNS records per environment in api_domains (README.md, "The API address"). Both
# DNS-only (grey cloud), never proxied: sign-ups are limited per source address, and
# behind a DNS provider's proxy every user would share the proxy's addresses.

output "api_certificate_validation_records" {
  description = "Per environment in api_domains, the CNAME that proves the domain to ACM. Add it at your DNS provider, unproxied, and leave it there: ACM renews the certificate through it."
  value = {
    for env, c in aws_acm_certificate.api : env => [
      for o in c.domain_validation_options : {
        type    = o.resource_record_type
        name    = o.resource_record_name
        content = o.resource_record_value
        proxied = false
      }
    ]
  }
}

output "api_domain_records" {
  description = "Per environment in api_domains, the CNAME that points the name at the API Gateway custom domain. Add it at your DNS provider, unproxied, after the second apply."
  value = {
    for env, d in aws_apigatewayv2_domain_name.api : env => {
      type    = "CNAME"
      name    = d.domain_name
      content = d.domain_name_configuration[0].target_domain_name
      proxied = false
    }
  }
}
