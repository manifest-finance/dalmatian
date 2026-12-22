# Service quotas this account needs, as code. Lambda concurrency is a regional
# quota (GlobalQuota false): this resource sets it for the account in var.aws_region only, and
# every environment of this account in that Region shares it. It lives in this root because an
# administrator applies it and it is not one environment's.
#
# Lambda concurrent executions (L-B99A9384). A new account starts at 10, which the router
# alone can take (its SQS maximum_concurrency is 10). A throttled ingest invocation fails the alert before it reaches
# EventBridge; the notify script retries only for a few seconds, then the alert is lost with
# nothing the tenant can see. The ingest also reserves part of this quota (infra/lambda.tf).
# 1000 is AWS's default for this quota.
#
# What the provider does (hashicorp/aws 6.74.0, the locked version; behaviour from its
# internal/service/servicequotas/service_quota.go):
#   create   compares value with the effective quota (the applied value, else AWS's default):
#            equal adopts it with no request, higher files an increase request, lower fails.
#            It does not tolerate an open request: one already open for this quota fails the
#            create ("Only one open service quota increase request is allowed per quota").
#   refresh  while its own request is PENDING or CASE_OPENED, reports the requested value, so a
#            clean plan does not mean AWS approved. Once the request is APPROVED, DENIED or
#            CASE_CLOSED it forgets the request and reports the effective value.
#   drift    effective value below 1000 (denied, or granted less): the plan updates the resource
#            and the apply files a new increase request. Above 1000 (raised outside this code):
#            the plan shows a decrease, and its apply asks AWS for an "increase" to a lower
#            value, which cannot succeed; raise the value here to match instead.
#   destroy  removes the resource from state only. The quota keeps its value and any open
#            request stays open, which blocks a re-create until AWS closes it.
# Before an apply that touches this resource, check the effective value and open requests:
#   aws service-quotas get-service-quota \
#     --service-code lambda --quota-code L-B99A9384 --region <region> --query Quota.Value
#   aws service-quotas list-requested-service-quota-change-history-by-quota \
#     --service-code lambda --quota-code L-B99A9384 --region <region>

resource "aws_servicequotas_service_quota" "lambda_concurrent_executions" {
  service_code = "lambda"
  quota_code   = "L-B99A9384"
  value        = 1000
}
