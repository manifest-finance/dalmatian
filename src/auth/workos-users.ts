// The sign-in identities DELETE /v1/me removes. WorkOS User Management holds them; the API reaches it with
// a WorkOS API key, read from SSM for each deletion, so a deployment without one still serves every other route and a
// replaced key is used at once.

/** What account deletion needs from the identity provider. */
export interface IdentityDirectory {
  /**
   * Whether the provider has the user, asked before the route's first write. Throws when it cannot say: no key, a
   * key it refuses, no answer. False means deleted already, or a key for another environment; the route tells the two
   * apart by what is still stored for the person.
   */
  hasUser(userId: string): Promise<boolean>;
  /** Deletes the user. A user the provider no longer has counts as deleted, so a retry succeeds. */
  deleteUser(userId: string): Promise<void>;
}

/** WorkOS user ids: user_ and an opaque id. Anything else (a static token's id) is never sent to WorkOS. */
export const WORKOS_USER_ID = /^user_[0-9A-Za-z]+$/;

/** How long one WorkOS call may take, inside the API Lambda's own timeout. */
export const WORKOS_TIMEOUT_MS = 5_000;

/**
 * The key as `read` gives it, without the space or line break a copied key often ends with, and refused unless what is
 * left can go into a header. fetch names a header value it refuses in its error, and errors are logged; this error
 * never contains the key.
 */
export function workosApiKey(read: () => Promise<string>): () => Promise<string> {
  return async () => {
    const key = (await read()).trim();
    if (!/^[\x21-\x7e]+$/.test(key)) {
      throw new Error("the WorkOS API key is empty or holds a character no key has (a space, a line break)");
    }
    return key;
  };
}

export class WorkosHttpDirectory implements IdentityDirectory {
  private readonly apiKey: () => Promise<string>;

  constructor(
    private readonly opts: {
      apiKey: () => Promise<string>;
      /** LOOKOUT_WORKOS_API_URL or https://api.workos.com, with no trailing slash. */
      baseUrl: string;
    },
  ) {
    this.apiKey = workosApiKey(opts.apiKey);
  }

  async hasUser(userId: string): Promise<boolean> {
    return this.call("GET", userId);
  }

  async deleteUser(userId: string): Promise<void> {
    // 404: already gone, which is what a retry after a lost response finds. hasUser has shown before that this key
    // reaches the environment the user is in.
    await this.call("DELETE", userId);
  }

  /** True for a 2xx, false for a 404; any other answer throws, naming only its status. */
  private async call(method: "GET" | "DELETE", userId: string): Promise<boolean> {
    if (!WORKOS_USER_ID.test(userId)) throw new Error("not a WorkOS user id");
    const res = await fetch(`${this.opts.baseUrl}/user_management/users/${userId}`, {
      method,
      headers: { authorization: `Bearer ${await this.apiKey()}` },
      redirect: "error",
      signal: AbortSignal.timeout(WORKOS_TIMEOUT_MS),
    });
    await res.body?.cancel();
    if (!res.ok && res.status !== 404) throw new Error(`WorkOS answered ${method} for a user with HTTP ${res.status}`);
    return res.ok;
  }
}
