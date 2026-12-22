// JWT access tokens from a hosted identity provider, shaped for WorkOS AuthKit:
// tokens are signed with keys from a JWKS URL, `iss` is the configured issuer,
// `sub` is the user id and `org_id` is the WorkOS organization, which maps to
// team membership through the "org:<org_id>" principal.
//
// A token must be bound to this API: by `aud` when the provider sets one, or by
// the `client_id` claim, which WorkOS access tokens carry instead of `aud`.
// At least one is required, so a
// token another application obtained from the same issuer is refused.
//
// In a WorkOS user access token, `iss` is
// https://api.workos.com/user_management/<client_id>, there is no `aud` and no
// email (a JWT template can add one; the claim name is configurable), and
// `org_id` is present once the session is in an organization.
import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import { orgPrincipal, userPrincipal, type Identity, type TokenVerifier } from "./verifier.js";

export interface JwtVerifierOptions {
  issuer: string;
  /** JWKS endpoint; for WorkOS AuthKit, https://<authkit_domain>/oauth2/jwks. */
  jwksUrl: string;
  /** Expected `aud`, when the provider sets one. This or clientId is required. */
  audience?: string;
  /** Expected `client_id` claim (the WorkOS client). This or audience is required. */
  clientId?: string;
  algorithms?: string[];
  /** Claim holding the organization id; WorkOS uses `org_id`. */
  orgClaim?: string;
  /** Claim holding the email address; absent from WorkOS tokens unless a JWT template adds it. */
  emailClaim?: string;
  /** Refuse a token WorkOS issued to an AI agent acting as itself (`sub_profile` "ai_agent"), not to a person. */
  refuseAgents?: boolean;
  /** Key source override, for tests. Defaults to the remote JWKS at jwksUrl. */
  keys?: JWTVerifyGetKey;
  clockToleranceSeconds?: number;
}

export class JwtVerifier implements TokenVerifier {
  private readonly keys: JWTVerifyGetKey;

  constructor(private readonly opts: JwtVerifierOptions) {
    if (!opts.audience && !opts.clientId) throw new Error("JwtVerifier needs an audience or a client id");
    this.keys = opts.keys ?? createRemoteJWKSet(new URL(opts.jwksUrl));
  }

  async verify(token: string): Promise<Identity | null> {
    // A static token is not a JWT; skip the key fetch for anything without three parts.
    if (token.split(".").length !== 3) return null;
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, this.keys, {
        issuer: this.opts.issuer,
        audience: this.opts.audience,
        algorithms: this.opts.algorithms ?? ["RS256"],
        clockTolerance: this.opts.clockToleranceSeconds ?? 30,
        requiredClaims: ["sub", "exp"],
      }));
    } catch (e) {
      // An unusable JWKS is our failure, not a bad token: let it surface as internal. jose reports an answer that is
      // not 200 or not JSON with its generic code, which it uses for nothing else.
      const jwksFailed = ["ERR_JWKS_TIMEOUT", "ERR_JWKS_INVALID", errors.JOSEError.code];
      if (e instanceof errors.JOSEError && !jwksFailed.includes(e.code)) return null;
      throw e;
    }
    if (this.opts.clientId && payload.client_id !== this.opts.clientId) return null;
    if (this.opts.refuseAgents && payload.sub_profile === "ai_agent") return null;
    const sub = payload.sub!;
    const email = payload[this.opts.emailClaim ?? "email"];
    const org = payload[this.opts.orgClaim ?? "org_id"];
    const principals = [userPrincipal(sub)];
    if (typeof org === "string" && org) principals.push(orgPrincipal(org));
    return { id: sub, email: typeof email === "string" ? email : "", principals };
  }
}
