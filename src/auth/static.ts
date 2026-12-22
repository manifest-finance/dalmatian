// Static bearer tokens for CI jobs and agent members (LOOKOUT_TOKEN). Each token
// maps to one fixed identity. Tokens are compared by SHA-256 digest in constant
// time, so neither their length nor a prefix leaks through timing.
import { createHash, timingSafeEqual } from "node:crypto";
import { userPrincipal, type Identity, type TokenVerifier } from "./verifier.js";

export interface StaticToken {
  token: string;
  user: { id: string; email: string };
  /** Extra membership principals beyond the user's own, such as "org:org_123". */
  principals?: string[];
}

const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();

export class StaticTokenVerifier implements TokenVerifier {
  private readonly entries: { digest: Buffer; identity: Identity }[];

  constructor(tokens: StaticToken[]) {
    for (const t of tokens) if (!t.token) throw new Error("a static token must not be empty");
    this.entries = tokens.map((t) => ({
      digest: digest(t.token),
      identity: {
        id: t.user.id,
        email: t.user.email,
        principals: [userPrincipal(t.user.id), ...(t.principals ?? [])],
      },
    }));
  }

  async verify(token: string): Promise<Identity | null> {
    const d = digest(token);
    let found: Identity | null = null;
    // Compare against every entry so the time taken does not reveal which matched.
    for (const e of this.entries) if (timingSafeEqual(d, e.digest)) found = e.identity;
    return found;
  }
}
