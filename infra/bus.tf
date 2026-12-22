# Lookout alert bus. The engine's notify script emits one envelope per matched
# event; it reaches the bus through the control plane's ingest route (api_gateway.tf) and a
# rule forwards everything on this dedicated bus to the delivery queue for the router.

resource "aws_cloudwatch_event_bus" "alerts" {
  name = "${local.name}-alerts"
}

# Matches every event on the bus (the bus carries nothing else), so an envelope with an
# unexpected source or detail-type still reaches the router, which rejects and logs it,
# instead of being dropped silently by the rule.
resource "aws_cloudwatch_event_rule" "alerts_to_delivery" {
  name           = "${local.name}-alerts-to-delivery"
  event_bus_name = aws_cloudwatch_event_bus.alerts.name
  event_pattern  = jsonencode({ account = [local.account_id] })
}

# EventBridge retries a failed send, then parks the event in the delivery DLQ, so a broken
# queue policy does not lose an alert.
resource "aws_cloudwatch_event_target" "delivery_queue" {
  rule           = aws_cloudwatch_event_rule.alerts_to_delivery.name
  event_bus_name = aws_cloudwatch_event_bus.alerts.name
  arn            = aws_sqs_queue.delivery.arn

  dead_letter_config {
    arn = aws_sqs_queue.delivery_dlq.arn
  }

  retry_policy {
    maximum_event_age_in_seconds = 3600
    maximum_retry_attempts       = 10
  }
}

data "aws_iam_policy_document" "delivery_queue" {
  for_each = {
    delivery     = aws_sqs_queue.delivery.arn
    delivery_dlq = aws_sqs_queue.delivery_dlq.arn
  }

  statement {
    sid       = "AlertBusRule"
    actions   = ["sqs:SendMessage"]
    resources = [each.value]

    principals {
      type        = "Service"
      identifiers = ["events.amazonaws.com"]
    }

    condition {
      test     = "ArnEquals"
      variable = "aws:SourceArn"
      values   = [aws_cloudwatch_event_rule.alerts_to_delivery.arn]
    }
  }
}

resource "aws_sqs_queue_policy" "delivery" {
  queue_url = aws_sqs_queue.delivery.id
  policy    = data.aws_iam_policy_document.delivery_queue["delivery"].json
}

resource "aws_sqs_queue_policy" "delivery_dlq" {
  queue_url = aws_sqs_queue.delivery_dlq.id
  policy    = data.aws_iam_policy_document.delivery_queue["delivery_dlq"].json
}
