// The error code to HTTP status table, as in the mock (mock/server.ts STATUS).
export type ErrorCode =
  | "internal"
  | "unauthorized"
  | "not_found"
  | "stale_revision"
  | "plan_required"
  | "prune_required"
  | "validation_failed"
  | "unsupported_network"
  | "quota_exceeded"
  | "already_subscribed"
  | "upgrade_in_progress"
  | "forbidden"
  | "team_not_empty"
  | "rate_limited"
  | "confirmation_required"
  | "last_owner"
  | "subscription_active";

export const STATUS: Record<ErrorCode, number> = {
  internal: 500,
  unauthorized: 401,
  not_found: 404,
  stale_revision: 412,
  plan_required: 409,
  prune_required: 409,
  validation_failed: 422,
  unsupported_network: 422,
  quota_exceeded: 403,
  already_subscribed: 409,
  upgrade_in_progress: 409,
  forbidden: 403,
  team_not_empty: 409,
  rate_limited: 429,
  confirmation_required: 400,
  last_owner: 409,
  subscription_active: 409,
};

export class ApiError extends Error {
  constructor(
    public code: ErrorCode,
    message: string,
    public details?: object,
    /** Response headers the refusal carries (Retry-After), and a status other than the code's (a 503 internal). */
    public opts: { headers?: Record<string, string>; status?: number } = {},
  ) {
    super(message);
  }
}

export function errorBody(e: ApiError): { error: { code: ErrorCode; message: string; details?: object } } {
  return { error: { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) } };
}
