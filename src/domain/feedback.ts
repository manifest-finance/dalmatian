// Feedback, bug reports and feature requests: the request body, the credential scan and the limits.
// The mock applies the same rules (lookout-skills mock/feedback.ts); CREDENTIAL_SHAPES is kept identical there.
import { randomBytes } from "node:crypto";
import { Ajv2020 } from "ajv/dist/2020.js";
import { ApiError } from "../errors.js";

/** The types a person sends after saying yes, bounded by MAX_FEEDBACK_PER_DAY. A gap is recorded by their agent unasked. */
export const PERSON_FEEDBACK_TYPES = ["feedback", "bug", "feature"] as const;
export const FEEDBACK_TYPES = [...PERSON_FEEDBACK_TYPES, "gap"] as const;
export type FeedbackType = (typeof FEEDBACK_TYPES)[number];

/**
 * Feedback, bug and feature submissions one team may send per UTC day. Gaps do not count (MAX_GAP_EMAILS_PER_DAY),
 * except an unclaimed team's, which do.
 */
export const MAX_FEEDBACK_PER_DAY = 20;
/**
 * Gaps (something a person asked for that Dalmatian cannot do) are never refused for volume and never expire; only the
 * email is bounded: the first this many of a team's UTC day are emailed, later ones are stored only. An unclaimed
 * team's gaps are the exception: bounded and expiring as its other feedback is, and never emailed.
 */
export const MAX_GAP_EMAILS_PER_DAY = 50;
export const MAX_MESSAGE_LENGTH = 4000;
export const CONTEXT_LIMITS = { monitor: 64, command: 500, client: 64 } as const;
export type FeedbackContext = Partial<Record<keyof typeof CONTEXT_LIMITS, string>>;
/**
 * How long a stored submission other than a gap is kept before DynamoDB's TTL removes it. Gaps are kept, except an
 * unclaimed team's.
 */
export const FEEDBACK_RETENTION_DAYS = 180;

export interface FeedbackRecord {
  id: string;
  team: string;
  type: FeedbackType;
  message: string;
  context: FeedbackContext;
  /** The identity id: a user id, or token:<id> for a team token. */
  submittedBy: string;
  /** The person's email when the identity carries one; empty for a team token. */
  email: string;
  createdAt: number;
}

export const newFeedbackId = () => randomBytes(16).toString("hex");
/** The UTC day a submission counts against, as YYYY-MM-DD. */
export const feedbackDay = (at: number) => new Date(at).toISOString().slice(0, 10);

/**
 * Credential shapes a submission must not carry. A match refuses the whole submission, naming the field and the
 * kind, never the value. Transaction hashes and addresses are not on the list: bug reports need them, and a raw
 * 32-byte hex private key cannot be told apart from a transaction hash.
 */
export const CREDENTIAL_SHAPES: { kind: string; re: RegExp }[] = [
  { kind: "a Dalmatian team token", re: /lkt_[0-9a-f]{32}_[A-Za-z0-9_-]{20,}/ },
  { kind: "a Discord webhook URL", re: /discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]{20,}/i },
  { kind: "a Slack webhook URL", re: /hooks\.slack\.com\/(?:services|workflows|triggers)\/[\w/-]{20,}/i },
  { kind: "a private key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { kind: "an AWS access key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: "a GitHub token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/ },
  { kind: "a GitLab token", re: /\bglpat-[A-Za-z0-9_-]{20,}/ },
  { kind: "a Stripe key", re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|\bwhsec_[A-Za-z0-9]{16,}/ },
  { kind: "an Anthropic or OpenAI API key", re: /\bsk-(?:ant-)?[A-Za-z0-9_-]{32,}/ },
  { kind: "a Slack token", re: /\bxox[abpors]-[A-Za-z0-9-]{10,}/ },
  { kind: "a JSON Web Token", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { kind: "a bearer token", re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i },
  { kind: "an RPC URL with its key", re: /(?:alchemy\.com\/v2|infura\.io\/v3|quiknode\.pro)\/[A-Za-z0-9_-]{16,}/i },
];

/** The refusal for the first credential shape found in the named fields, or null. Never quotes the text. */
export function credentialProblem(fields: Record<string, string>): string | null {
  for (const [field, text] of Object.entries(fields)) {
    const hit = CREDENTIAL_SHAPES.find((s) => s.re.test(text));
    if (hit) {
      return `body/${field} appears to contain ${hit.kind}; remove it and send again (never include secrets in feedback)`;
    }
  }
  return null;
}

const ONE_LINE = "^[^\\x00-\\x1f\\x7f]+$";
const schema = {
  type: "object",
  required: ["type", "message"],
  additionalProperties: false,
  properties: {
    type: { enum: FEEDBACK_TYPES },
    // Line breaks and tabs are allowed, other control characters are not, and the message is not only whitespace.
    message: {
      type: "string",
      minLength: 1,
      maxLength: MAX_MESSAGE_LENGTH,
      pattern: "^(?=[\\s\\S]*\\S)[^\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f]+$",
    },
    context: {
      type: "object",
      additionalProperties: false,
      properties: Object.fromEntries(
        Object.entries(CONTEXT_LIMITS).map(([k, max]) => [
          k,
          { type: "string", minLength: 1, maxLength: max, pattern: ONE_LINE },
        ]),
      ),
    },
  },
};
const ajv = new Ajv2020({ allErrors: true, strict: true });
const validate = ajv.compile(schema);

export interface FeedbackBody {
  type: FeedbackType;
  message: string;
  context: FeedbackContext;
}

/** POST /feedback: the contract's FeedbackCreate, then the credential scan over every text field. */
export function parseFeedbackBody(body: unknown): FeedbackBody {
  if (body === undefined) throw new ApiError("validation_failed", "a JSON request body is required");
  if (!validate(body)) throw new ApiError("validation_failed", ajv.errorsText(validate.errors, { dataVar: "body" }));
  const b = body as { type: FeedbackType; message: string; context?: FeedbackContext };
  const context = { ...b.context };
  const problem = credentialProblem({
    message: b.message,
    ...Object.fromEntries(Object.entries(context).map(([k, v]) => [`context/${k}`, v as string])),
  });
  if (problem) throw new ApiError("validation_failed", problem);
  return { type: b.type, message: b.message, context };
}
