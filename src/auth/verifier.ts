// Bearer token verification. The API only validates tokens; issuing them (the
// device flow, agent tokens) belongs to the identity provider, per the contract.

/** Who is calling, and which principals grant them team membership. */
export interface Identity {
  /** Stable user id, returned as `user.id` by /v1/me. */
  id: string;
  email: string;
  /**
   * Membership principals, such as "user:<id>" and "org:<org_id>". A team lists
   * the principals that belong to it; the caller is a member when any matches.
   */
  principals: string[];
}

export interface TokenVerifier {
  /** Resolves the identity behind a token, or null when the token is not valid. */
  verify(token: string): Promise<Identity | null>;
}

export const userPrincipal = (id: string) => `user:${id}`;
export const orgPrincipal = (orgId: string) => `org:${orgId}`;

/** Tries each verifier in turn and returns the first identity. */
export class ChainVerifier implements TokenVerifier {
  constructor(private readonly verifiers: TokenVerifier[]) {}
  async verify(token: string): Promise<Identity | null> {
    for (const v of this.verifiers) {
      const id = await v.verify(token);
      if (id) return id;
    }
    return null;
  }
}
