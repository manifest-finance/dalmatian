// Team tokens: Dalmatian-issued bearer tokens for agents and CI, scoped to one team.
// A token is
// lkt_<id>_<secret>: 16 random bytes of id in hex and 32 random bytes of secret
// in base64url. Only the SHA-256 of the secret is stored; the value is shown once.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const TOKEN_PREFIX = "lkt_";
export const MAX_LIVE_TOKENS_PER_TEAM = 50;
export const MAX_TOKEN_NAME_LENGTH = 64;
export const DEFAULT_TOKEN_DAYS = 90;
export const MAX_TOKEN_DAYS = 365;
/** Printable, no leading or trailing space, no control characters. */
export const TOKEN_NAME = /^[!-~](?:[ -~]*[!-~])?$/;

/** A token id: 16 random bytes in hex. Anything else names no token. */
export const TOKEN_ID = /^[0-9a-f]{32}$/;
const FORMAT = /^lkt_([0-9a-f]{32})_([A-Za-z0-9_-]{43})$/;

/** The principal a token's identity carries, and that its team lists as a member. */
export const tokenPrincipal = (id: string) => `token:${id}`;
export const isTokenIdentity = (identityId: string) => identityId.startsWith("token:");

export interface TokenRecord {
  id: string;
  team: string;
  name: string;
  /** SHA-256 of the secret, hex. */
  secretHash: string;
  /** The identity id of the person who issued it (the JWT `sub`, or the static token's user). */
  createdBy: string;
  /** Epoch milliseconds. */
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
}

export const hashSecret = (secret: string) => createHash("sha256").update(secret, "utf8").digest("hex");

export function newToken(): { id: string; secret: string; value: string } {
  const id = randomBytes(16).toString("hex");
  const secret = randomBytes(32).toString("base64url");
  return { id, secret, value: `${TOKEN_PREFIX}${id}_${secret}` };
}

export function parseToken(value: string): { id: string; secret: string } | null {
  const m = FORMAT.exec(value);
  return m ? { id: m[1], secret: m[2] } : null;
}

/** Whether `secret` matches the stored hash, compared in constant time. */
export function secretMatches(secret: string, secretHash: string): boolean {
  const a = Buffer.from(hashSecret(secret), "hex");
  const b = Buffer.from(secretHash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The API's view of a token: never the secret or its hash. */
export const tokenView = (t: TokenRecord) => ({
  id: t.id,
  name: t.name,
  created_by: t.createdBy,
  created_at: new Date(t.createdAt).toISOString(),
  expires_at: new Date(t.expiresAt).toISOString(),
});
