# Feedback, bug reports and feature requests. POST /v1/teams/{team}/feedback stores each
# submission in the teams table and publishes it here; the topic's subscribers are how the team sees it.
# An email subscription today; a Discord or GitHub-issue subscriber can be added later without touching
# the API.
#
# Unencrypted like the ops topic: the messages are already free of credentials (the API refuses a
# submission that looks like it carries one), and SSE would need a key policy for each subscriber.

resource "aws_sns_topic" "feedback" {
  name = "${local.name}-feedback"
}

# SNS sends a confirmation email that must be accepted before anything is delivered.
resource "aws_sns_topic_subscription" "feedback_email" {
  count     = var.feedback_email == "" ? 0 : 1
  topic_arn = aws_sns_topic.feedback.arn
  protocol  = "email"
  endpoint  = var.feedback_email
}

# An optional second subscriber. A separate resource and variable, so the engineering
# subscription above keeps its address (feedback_email[0]) and is never replaced by this one.
resource "aws_sns_topic_subscription" "feedback_pm_email" {
  count     = var.feedback_pm_email == "" ? 0 : 1
  topic_arn = aws_sns_topic.feedback.arn
  protocol  = "email"
  endpoint  = var.feedback_pm_email
}

# A publish that fails leaves the submission stored but unseen: the API logs it (src/app.ts) and this
# says so. Until infra/account's workload boundary allows sns:Publish (rollout), every publish
# fails this way.
resource "aws_cloudwatch_log_metric_filter" "feedback_not_sent" {
  name           = "${local.name}-feedback-not-sent"
  log_group_name = "/aws/lambda/${module.api.function_name}"
  pattern        = "{ $.msg = \"feedback notification failed\" }"

  metric_transformation {
    name          = "FeedbackNotSent"
    namespace     = "Lookout/${local.name}"
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "feedback_not_sent" {
  alarm_name          = "${local.name}-feedback-not-sent"
  alarm_description   = "POST /feedback stored a submission but could not publish it to ${aws_sns_topic.feedback.name}. Read the API log line \"feedback notification failed\" for the reason and the feedback_id; the submission is in the teams table under pk FEEDBACK#<team>."
  namespace           = "Lookout/${local.name}"
  metric_name         = aws_cloudwatch_log_metric_filter.feedback_not_sent.metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
}
