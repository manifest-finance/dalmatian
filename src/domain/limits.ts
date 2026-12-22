// Storage limits shared by plan, apply and every store. Every value written to the
// DynamoDB team item is bounded here, and the stores enforce the bounds themselves
// (putTeam, addChannel, applyMonitors), so no caller can grow the item past them.
//
// DynamoDB caps an item at 400 KiB (409,600 bytes), counting each attribute's name
// plus its value: a string is its UTF-8 bytes, a number at most 21 bytes, a map 3
// bytes plus 1 per entry plus its entries' names and values. Worst case for the team
// item (TEAM_ITEM_WORST_CASE_BYTES computes the same sum from the constants):
//
//   pk        "pk"       2 + "TEAM#" 5 + slug 64            =      71
//   sk        "sk"       2 + "TEAM" 4                       =       6
//   slug      "slug"     4 + 64                             =      68
//   name      "name"     4 + 256                            =     260
//   plan      "plan"     4 + 64                             =      68
//   limit     "limit"    5 + number 21                      =      26
//   revision  "revision" 8 + number 21                      =      29
//   live_tokens "live_tokens" 11 + number 21                =      32
//   monitors  "monitors" 8 + 280 KiB JSON (286,720)         = 286,728
//   channels  "channels" 8 + map 3 + 25 x channel           = 104,586
//     channel = entry 1 + name 64 + map 3 + 2 entries
//               + "type" 4 + "discord" 7 + "secret" 6 + 4,096   = 4,183
//   total                                                     391,874
//
// That leaves 17,726 bytes (about 17 KiB, 4.3%) under 409,600. Members are separate
// items, so team size does not grow with membership. The monitor JSON cap bounds
// every monitor field together (names, events, expressions, checks); the per-field
// limits in monitors.ts LIMITS keep each one sane on top of that.
//
// The channel cap also bounds the apply condition, which names each referenced
// channel: 25 channels keep it near 1 KiB, well inside DynamoDB's 4 KiB expression limit.
import { CHANNEL_TYPES } from "./schema.js";

export const MAX_CHANNELS_PER_TEAM = 25;
/** Why a channel is refused. The channel page (src/mcp/connect.ts) tells these two apart from a bad URL. */
export const channelExists = (name: string) => `channel ${name} already exists`;
export const CHANNELS_FULL = `a team can have at most ${MAX_CHANNELS_PER_TEAM} channels`;
/** An encrypted channel secret; a 2048-character https URL encrypts to under 3 KiB with either cipher. */
export const MAX_SECRET_CIPHERTEXT_BYTES = 4096;
export const MAX_MONITOR_SET_BYTES = 280 * 1024;
export const MAX_TEAM_SLUG_LENGTH = 64;
export const MAX_TEAM_NAME_BYTES = 256;
export const MAX_TEAM_PLAN_BYTES = 64;
export const MAX_TEAM_LIMIT = 1_000_000;
export const MAX_CHANNEL_NAME_LENGTH = 64;
export const DYNAMODB_ITEM_BYTES = 400 * 1024;

export const TEAM_SLUG = /^[a-z0-9][a-z0-9-]*$/;
export const CHANNEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const NUMBER_BYTES = 21;
const str = (name: string, valueBytes: number) => name.length + valueBytes;
const longestType = Math.max(...CHANNEL_TYPES.map((t) => t.length));
const CHANNEL_WORST_BYTES =
  1 + MAX_CHANNEL_NAME_LENGTH + 3 + 2 + str("type", longestType) + str("secret", MAX_SECRET_CIPHERTEXT_BYTES);

/** The largest team item the bounds admit, by DynamoDB's item-size rules. */
export const TEAM_ITEM_WORST_CASE_BYTES =
  str("pk", "TEAM#".length + MAX_TEAM_SLUG_LENGTH) +
  str("sk", "TEAM".length) +
  str("slug", MAX_TEAM_SLUG_LENGTH) +
  str("name", MAX_TEAM_NAME_BYTES) +
  str("plan", MAX_TEAM_PLAN_BYTES) +
  str("limit", NUMBER_BYTES) +
  str("revision", NUMBER_BYTES) +
  str("live_tokens", NUMBER_BYTES) +
  str("monitors", MAX_MONITOR_SET_BYTES) +
  str("channels", 3 + MAX_CHANNELS_PER_TEAM * CHANNEL_WORST_BYTES);

/** A value a store refuses to write because it is outside the bounds above. */
export class StorageLimitError extends Error {}

const bytes = (s: string) => Buffer.byteLength(s, "utf8");

/** Bytes the normalised monitor set takes when stored. */
export const monitorSetBytes = (monitors: unknown[]): number => bytes(JSON.stringify(monitors));

export function assertTeamFields(t: { slug: string; name: string; plan: string; limit: number | null }): void {
  if (typeof t.slug !== "string" || t.slug.length > MAX_TEAM_SLUG_LENGTH || !TEAM_SLUG.test(t.slug)) {
    throw new StorageLimitError(`team slug must match ${TEAM_SLUG} and be at most ${MAX_TEAM_SLUG_LENGTH} characters`);
  }
  if (typeof t.name !== "string" || !t.name || bytes(t.name) > MAX_TEAM_NAME_BYTES) {
    throw new StorageLimitError(`team name must be 1 to ${MAX_TEAM_NAME_BYTES} bytes`);
  }
  if (typeof t.plan !== "string" || !t.plan || bytes(t.plan) > MAX_TEAM_PLAN_BYTES) {
    throw new StorageLimitError(`team plan must be 1 to ${MAX_TEAM_PLAN_BYTES} bytes`);
  }
  if (t.limit !== null && !(Number.isInteger(t.limit) && t.limit >= 0 && t.limit <= MAX_TEAM_LIMIT)) {
    throw new StorageLimitError(`team limit must be null or an integer from 0 to ${MAX_TEAM_LIMIT}`);
  }
}

export function assertChannelFields(c: { name: string; type: string }, encryptedSecret: string): void {
  if (typeof c.name !== "string" || c.name.length > MAX_CHANNEL_NAME_LENGTH || !CHANNEL_NAME.test(c.name)) {
    throw new StorageLimitError(
      `channel name must match ${CHANNEL_NAME} and be at most ${MAX_CHANNEL_NAME_LENGTH} characters`,
    );
  }
  if (!(CHANNEL_TYPES as string[]).includes(c.type)) throw new StorageLimitError(`unknown channel type`);
  if (typeof encryptedSecret !== "string" || bytes(encryptedSecret) > MAX_SECRET_CIPHERTEXT_BYTES) {
    throw new StorageLimitError(`channel secret ciphertext must be at most ${MAX_SECRET_CIPHERTEXT_BYTES} bytes`);
  }
}
