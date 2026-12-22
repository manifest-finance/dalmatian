# The API's own address (api_domains): per environment, a public ACM certificate, an API Gateway
# custom domain and a mapping of that domain to the stack's existing HTTP API (alert_api_ids), so
# the API answers at, for example, https://api.example.com as well as at its execute-api
# address. Nothing here touches the API itself: the execute-api address keeps working, because
# a custom domain does not switch it off (disable_execute_api_endpoint, set false in the stack's
# infra/api_gateway.tf), and every command, team token, engine alert and Stripe delivery that
# names it carries on.
#
# Here rather than in infra/ because the deploy role may touch only /apis (deploy.tf), and custom
# domains live under /domainnames. An administrator applies this root, as for every change to it.
#
# DNS is not managed here, so OpenTofu does not create the records. The apply is in two
# steps (infra/account/README.md, "The API address"): the certificate first, alone, whose validation record
# (output api_certificate_validation_records) the administrator adds at the DNS provider; then the
# rest, once ACM has issued the certificate, which gives the CNAME for the name itself
# (output api_domain_records). Both records are DNS-only, never proxied: the API limits
# anonymous sign-ups per source address, and through a proxying DNS provider every user
# would arrive from the proxy's addresses and share one allowance.

resource "aws_acm_certificate" "api" {
  for_each = var.api_domains

  domain_name       = each.value
  validation_method = "DNS"

  # A replaced certificate is issued before the old one is released, so the domain is never left
  # without one.
  lifecycle {
    create_before_destroy = true
  }
}

# Waits until ACM has issued the certificate, which it does once the validation record is in
# your DNS provider. There is no validation_record_fqdns, because OpenTofu does not create that record.
# API Gateway refuses a custom domain whose certificate is not issued yet.
resource "aws_acm_certificate_validation" "api" {
  for_each = var.api_domains

  certificate_arn = aws_acm_certificate.api[each.key].arn

  timeouts {
    create = "2h"
  }
}

resource "aws_apigatewayv2_domain_name" "api" {
  for_each = var.api_domains

  domain_name = each.value

  domain_name_configuration {
    certificate_arn = aws_acm_certificate_validation.api[each.key].certificate_arn
    endpoint_type   = "REGIONAL"
    security_policy = "TLS_1_2"
  }
}

# The whole domain, no path prefix, to the stack's $default stage: every route answers at the same
# path under either address.
resource "aws_apigatewayv2_api_mapping" "api" {
  for_each = var.api_domains

  api_id      = var.alert_api_ids[each.key]
  domain_name = aws_apigatewayv2_domain_name.api[each.key].id
  stage       = "$default"
}
