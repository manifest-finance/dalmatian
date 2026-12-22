// How a stored feedback submission reaches the Dalmatian team: one message on the feedback SNS topic,
// whose subscriptions (an email address today) are infrastructure, not code. The submission is already stored when
// this runs, so a failed publish is logged for the alarm in infra/feedback.tf and the caller still gets 201.
import { PublishCommand, SNSClient } from "@aws-sdk/client-sns";
import { MAX_GAP_EMAILS_PER_DAY, type FeedbackRecord } from "../domain/feedback.js";

export interface FeedbackNotifier {
  /** Sends one notification for the submission, or throws. A note, when given, is added after the message. */
  notify(record: FeedbackRecord, note?: string): Promise<void>;
}

const LABEL = { bug: "Bug report", feature: "Feature request", feedback: "Feedback", gap: "Feature gap" } as const;
/** SNS refuses a subject over 100 characters or with control characters; the team slug is the only variable part. */
const SUBJECT_MAX = 100;

/** The email subject: what kind, from which team. */
export function feedbackSubject(r: FeedbackRecord): string {
  return `[Dalmatian] ${LABEL[r.type]} from ${r.team}`.slice(0, SUBJECT_MAX);
}

/**
 * The plain-text body. The message is quoted as the submitter wrote it; it is user input, so a reader treats it as
 * data. It has already passed the credential scan.
 */
export function feedbackText(r: FeedbackRecord, note?: string): string {
  const ctx = Object.entries(r.context).map(([k, v]) => `${k}: ${v}`);
  return [
    `${LABEL[r.type]} ${r.id}`,
    `team: ${r.team}`,
    `from: ${r.submittedBy}${r.email ? ` (${r.email})` : ""}`,
    `at: ${new Date(r.createdAt).toISOString()}`,
    ...ctx,
    "",
    r.message,
    "",
    ...(note === undefined ? [] : [note, ""]),
    "Sent through POST /v1/teams/{team}/feedback. Stored in the teams table under pk FEEDBACK#<team>.",
  ].join("\n");
}

/** Added to the email for the last gap of a team's UTC day that is emailed (MAX_GAP_EMAILS_PER_DAY). */
export function lastGapEmailNote(team: string): string {
  return `${team} has reached ${MAX_GAP_EMAILS_PER_DAY} emailed feature gaps today (UTC). Later gaps from this team today are stored but not emailed; read them from the teams table under pk FEEDBACK#${team}.`;
}

export class SnsFeedbackNotifier implements FeedbackNotifier {
  constructor(
    private topicArn: string,
    private sns: SNSClient = new SNSClient({}),
  ) {}
  async notify(r: FeedbackRecord, note?: string): Promise<void> {
    await this.sns.send(
      new PublishCommand({
        TopicArn: this.topicArn,
        Subject: feedbackSubject(r),
        Message: feedbackText(r, note),
        MessageAttributes: {
          type: { DataType: "String", StringValue: r.type },
          team: { DataType: "String", StringValue: r.team },
        },
      }),
    );
  }
}

const SAFE_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SAFE_REQUEST_ID = /^[A-Za-z0-9-]{1,64}$/;

/**
 * What the log may say about a failed notification. The notifier holds the whole submission and a provider's error
 * message can quote any of it, so the message is never logged: only the error's class name (AWS SDK errors carry
 * the service's error code there, such as AuthorizationErrorException), the HTTP status and the AWS request id,
 * each kept only when it has the shape of one.
 */
export function notifyFailure(e: unknown): { reason: string; http_status?: number; request_id?: string } {
  const err = (e ?? {}) as { name?: unknown; $metadata?: { httpStatusCode?: unknown; requestId?: unknown } };
  const out: { reason: string; http_status?: number; request_id?: string } = {
    reason: typeof err.name === "string" && SAFE_NAME.test(err.name) ? err.name : "unknown",
  };
  const status = err.$metadata?.httpStatusCode;
  if (Number.isInteger(status) && (status as number) >= 100 && (status as number) <= 599)
    out.http_status = status as number;
  const id = err.$metadata?.requestId;
  if (typeof id === "string" && SAFE_REQUEST_ID.test(id)) out.request_id = id;
  return out;
}

/** Tests and local runs: keeps what would have been sent. */
export class MemoryFeedbackNotifier implements FeedbackNotifier {
  readonly sent: FeedbackRecord[] = [];
  /** The note sent with each entry of `sent`, at the same index. */
  readonly notes: (string | undefined)[] = [];
  failWith: Error | null = null;
  async notify(r: FeedbackRecord, note?: string): Promise<void> {
    if (this.failWith) throw this.failWith;
    this.sent.push(structuredClone(r));
    this.notes.push(note);
  }
}
