// Verifies team tokens (lkt_...) against the token store on every request, with a
// consistent read and no cache, so a revocation takes effect on the next request.
import { parseToken, secretMatches, tokenPrincipal, TOKEN_PREFIX } from "../domain/tokens.js";
import type { TokenStore } from "../store/types.js";
import type { Identity, TokenVerifier } from "./verifier.js";

export class TeamTokenVerifier implements TokenVerifier {
  constructor(
    private readonly store: TokenStore,
    private readonly now: () => number = Date.now,
  ) {}

  async verify(token: string): Promise<Identity | null> {
    if (!token.startsWith(TOKEN_PREFIX)) return null;
    const parsed = parseToken(token);
    if (!parsed) return null;
    const t = await this.store.getToken(parsed.id);
    if (!t || t.revokedAt !== null || t.expiresAt <= this.now() || !secretMatches(parsed.secret, t.secretHash)) {
      return null;
    }
    const principal = tokenPrincipal(t.id);
    return { id: principal, email: "", principals: [principal] };
  }
}
