# Apply queue: the API enqueues a message when a team's monitors change; the rule compiler
# consumes it and writes a new snapshot for the network. FIFO with the network as the message
# group, so snapshot writes for one chain never run concurrently or out of order (each
# compile reads the whole store, so a later message supersedes an earlier one).
resource "aws_sqs_queue" "apply_dlq" {
  name                      = "${local.name}-apply-dlq.fifo"
  fifo_queue                = true
  message_retention_seconds = 1209600 # 14 days, the SQS maximum
  sqs_managed_sse_enabled   = true
}

resource "aws_sqs_queue" "apply" {
  name                        = "${local.name}-apply.fifo"
  fifo_queue                  = true
  content_based_deduplication = true
  visibility_timeout_seconds  = 6 * local.function_timeouts.compiler # AWS guidance for SQS sources
  message_retention_seconds   = 345600                               # 4 days
  sqs_managed_sse_enabled     = true
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.apply_dlq.arn
    maxReceiveCount     = 5
  })
}

resource "aws_sqs_queue_redrive_allow_policy" "apply_dlq" {
  queue_url = aws_sqs_queue.apply_dlq.id
  redrive_allow_policy = jsonencode({
    redrivePermission = "byQueue"
    sourceQueueArns   = [aws_sqs_queue.apply.arn]
  })
}

# Delivery queue: the alert bus forwards every event here, and the router re-sends a
# delivery that hit a channel's rate limit or a transient error with a delay, so one team's
# 429s retry on their own instead of holding a batch (per-tenant isolation).
# Five failed receives park the message in the DLQ.
resource "aws_sqs_queue" "delivery_dlq" {
  name                      = "${local.name}-delivery-dlq"
  message_retention_seconds = 1209600
  sqs_managed_sse_enabled   = true
}

resource "aws_sqs_queue" "delivery" {
  name                       = "${local.name}-delivery"
  visibility_timeout_seconds = 6 * local.function_timeouts.router
  message_retention_seconds  = 345600
  sqs_managed_sse_enabled    = true
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.delivery_dlq.arn
    maxReceiveCount     = 5
  })
}

resource "aws_sqs_queue_redrive_allow_policy" "delivery_dlq" {
  queue_url = aws_sqs_queue.delivery_dlq.id
  redrive_allow_policy = jsonencode({
    redrivePermission = "byQueue"
    sourceQueueArns   = [aws_sqs_queue.delivery.arn]
  })
}
