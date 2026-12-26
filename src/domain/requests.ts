// Request body validation. The contract declares plan and apply `monitors` as bare
// objects and leaves the envelopes open, so these schemas are stricter than
// api/openapi.yaml: required fields, types, size limits and no unknown keys.
// Each monitor's own rules stay in validate() (domain/monitors.ts), which runs
// later so that stale_revision and plan_required keep their precedence.
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import { destinationProblem } from "../alerts/sinks/destination.js";
import { ApiError } from "../errors.js";
import { CHANNEL_NAME, MAX_CHANNEL_NAME_LENGTH, MAX_TEAM_SLUG_LENGTH, TEAM_SLUG } from "./limits.js";
import { paidPlan, type PaidPlan } from "./plans.js";
import { CHANNEL_TYPES } from "./schema.js";
import { MAX_INVITE_LABEL_LENGTH, MAX_TEAM_NAME_LENGTH, PRINTABLE, ROLES, type Role } from "./teams.js";
import { MAX_TOKEN_DAYS, MAX_TOKEN_NAME_LENGTH, TOKEN_NAME } from "./tokens.js";

export const MAX_MONITORS_PER_REQUEST = 1000;

const ajv = new Ajv2020({ allErrors: true, strict: true });

const monitors = { type: "array", maxItems: MAX_MONITORS_PER_REQUEST, items: { type: "object" } };

const planSchema = {
  type: "object",
  required: ["base_revision", "monitors", "lookback"],
  additionalProperties: false,
  properties: {
    base_revision: { type: "integer", minimum: 0 },
    monitors,
    // Same shape as the `since` query parameter: a whole number of hours or days.
    lookback: { type: "string", pattern: "^[1-9][0-9]{0,3}[hd]$" },
  },
};

const applySchema = {
  type: "object",
  required: ["plan_id", "monitors", "prune"],
  additionalProperties: false,
  properties: {
    plan_id: { type: "string", minLength: 1, maxLength: 128 },
    monitors,
    prune: { type: "boolean" },
  },
};

const channelSchema = {
  type: "object",
  required: ["name", "type", "secret"],
  additionalProperties: false,
  properties: {
    // The same bounds the stores enforce (domain/limits.ts).
    name: { type: "string", minLength: 1, maxLength: MAX_CHANNEL_NAME_LENGTH, pattern: CHANNEL_NAME.source },
    type: { enum: CHANNEL_TYPES },
    // Discord, Slack and generic webhooks are all https URLs: printable ASCII, no spaces.
    // parseChannelBody also parses it as a URL with a host. 2048 characters keep the
    // ciphertext under MAX_SECRET_CIPHERTEXT_BYTES.
    secret: { type: "string", minLength: 1, maxLength: 2048, pattern: "^https://[!-~]+$" },
  },
};

const tokenSchema = {
  type: "object",
  required: ["name"],
  additionalProperties: false,
  properties: {
    name: { type: "string", minLength: 1, maxLength: MAX_TOKEN_NAME_LENGTH, pattern: TOKEN_NAME.source },
    expires_in_days: { type: "integer", minimum: 1, maximum: MAX_TOKEN_DAYS },
  },
};

// The body carries the team token, so the message names no value (ajv's errors never echo one).
const claimSchema = {
  type: "object",
  required: ["token"],
  additionalProperties: false,
  properties: { token: { type: "string", maxLength: 256 } },
};

const upgradeSchema = {
  type: "object",
  required: ["plan"],
  additionalProperties: false,
  properties: { plan: { type: "string", minLength: 1, maxLength: 64 } },
};

// Team management.
const teamName = { type: "string", minLength: 1, maxLength: MAX_TEAM_NAME_LENGTH, pattern: PRINTABLE.source };
const role = { enum: ROLES };
const teamCreateSchema = {
  type: "object",
  required: ["name"],
  additionalProperties: false,
  properties: { name: teamName, slug: { type: "string", maxLength: MAX_TEAM_SLUG_LENGTH, pattern: TEAM_SLUG.source } },
};
const teamUpdateSchema = {
  type: "object",
  required: ["name"],
  additionalProperties: false,
  properties: { name: teamName },
};
const memberUpdateSchema = { type: "object", required: ["role"], additionalProperties: false, properties: { role } };
const inviteCreateSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    role,
    label: { type: "string", minLength: 1, maxLength: MAX_INVITE_LABEL_LENGTH, pattern: PRINTABLE.source },
  },
};
// The code's shape is checked by parseInvite; an overlong value is refused here so it never reaches a key.
const inviteAcceptSchema = {
  type: "object",
  required: ["code"],
  additionalProperties: false,
  properties: { code: { type: "string", minLength: 1, maxLength: 256 } },
};
const teamDeleteSchema = {
  type: "object",
  additionalProperties: false,
  properties: { cancel_subscription: { type: "boolean" } },
};
// DELETE /v1/me. confirm is optional here so that a missing one is refused as confirmation_required.
const accountDeleteSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    confirm: { type: "string", maxLength: 256 },
    cancel_subscription: { type: "boolean" },
  },
};

// POST /channels/{name}/test: optional, and then only the monitor the message names. The name is looked up
// among the team's monitors, so the bound only keeps an absurd value out of the message.
const channelTestSchema = {
  type: "object",
  additionalProperties: false,
  properties: { monitor: { type: "string", minLength: 1, maxLength: 256 } },
};

const compiled = {
  teamDelete: ajv.compile(teamDeleteSchema),
  channelTest: ajv.compile(channelTestSchema),
  accountDelete: ajv.compile(accountDeleteSchema),
  teamCreate: ajv.compile(teamCreateSchema),
  teamUpdate: ajv.compile(teamUpdateSchema),
  memberUpdate: ajv.compile(memberUpdateSchema),
  inviteCreate: ajv.compile(inviteCreateSchema),
  inviteAccept: ajv.compile(inviteAcceptSchema),
  plan: ajv.compile(planSchema),
  apply: ajv.compile(applySchema),
  channel: ajv.compile(channelSchema),
  token: ajv.compile(tokenSchema),
  upgrade: ajv.compile(upgradeSchema),
  claim: ajv.compile(claimSchema),
};

export interface PlanBody {
  base_revision: number;
  monitors: Record<string, unknown>[];
  lookback: string;
}
export interface ApplyBody {
  plan_id: string;
  monitors: Record<string, unknown>[];
  prune: boolean;
}
export interface ChannelBody {
  name: string;
  type: (typeof CHANNEL_TYPES)[number];
  secret: string;
}

function check<T>(v: ValidateFunction, body: unknown): T {
  if (body === undefined) throw new ApiError("validation_failed", "a JSON request body is required");
  if (!v(body)) throw new ApiError("validation_failed", ajv.errorsText(v.errors, { dataVar: "body" }));
  return body as T;
}

export interface TokenBody {
  name: string;
  expires_in_days?: number;
}

export const parsePlanBody = (body: unknown) => check<PlanBody>(compiled.plan, body);
export const parseTeamCreateBody = (body: unknown) => check<{ name: string; slug?: string }>(compiled.teamCreate, body);
export const parseTeamUpdateBody = (body: unknown) => check<{ name: string }>(compiled.teamUpdate, body);
/** DELETE /v1/teams/{team}. The body is optional: none reads as an empty one, which cancels nothing. */
export const parseTeamDeleteBody = (body: unknown) =>
  check<{ cancel_subscription?: boolean }>(compiled.teamDelete, body ?? {});
/** DELETE /v1/me. No body reads as an empty one, so a missing confirm is refused as confirmation_required. */
export const parseAccountDeleteBody = (body: unknown) =>
  check<{ confirm?: string; cancel_subscription?: boolean }>(compiled.accountDelete, body ?? {});
export const parseMemberUpdateBody = (body: unknown) => check<{ role: Role }>(compiled.memberUpdate, body);
export const parseInviteCreateBody = (body: unknown) =>
  check<{ role?: Role; label?: string }>(compiled.inviteCreate, body);
export const parseInviteAcceptBody = (body: unknown) => check<{ code: string }>(compiled.inviteAccept, body);
export const parseApplyBody = (body: unknown) => check<ApplyBody>(compiled.apply, body);
export const parseClaimBody = (body: unknown) => check<{ token: string }>(compiled.claim, body);
export const parseTokenBody = (body: unknown) => check<TokenBody>(compiled.token, body);
/** POST /channels/{name}/test: no body is the same as {}. */
export const parseChannelTestBody = (body: unknown): { monitor?: string } =>
  body === undefined ? {} : check<{ monitor?: string }>(compiled.channelTest, body);
/** POST /upgrade: the plan must be a paid plan in the catalogue. */
export function parseUpgradeBody(body: unknown): PaidPlan {
  const { plan } = check<{ plan: string }>(compiled.upgrade, body);
  const p = paidPlan(plan);
  if (!p)
    throw new ApiError("validation_failed", `body/plan: ${JSON.stringify(plan)} is not a plan that can be bought`);
  return p;
}
export function parseChannelBody(body: unknown): ChannelBody {
  const b = check<ChannelBody>(compiled.channel, body);
  let url: URL | null = null;
  try {
    url = new URL(b.secret);
  } catch {
    url = null;
  }
  // The message never repeats the secret.
  if (!url || url.protocol !== "https:" || !url.hostname) {
    throw new ApiError("validation_failed", "body/secret must be an https URL with a host");
  }
  // The alert path's destination policy, on the URL alone: Discord and Slack
  // channels must be those providers' webhooks, and a generic webhook must not
  // name a non-public host or address. Delivery checks again, including DNS,
  // and at connect time (src/alerts/sinks/destination.ts).
  const problem = destinationProblem(b.type, b.secret);
  if (problem) throw new ApiError("validation_failed", `body/secret: ${problem}`);
  return b;
}
