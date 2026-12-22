// Generic https webhook client. New for Dalmatian. One JSON POST per event;
// consumers group repeats and resolves by the ids in the payload (render.ts).
//
// Delivery is at least once: a receiver can see an event twice (a response or
// state write lost after the receiver accepted it). Every delivery of one event
// carries the same `x-dalmatian-event-id` header and payload `id`, which is the
// receiver's dedupe key. Payload fields other than the ids are untrusted
// display data copied from on-chain events.
import { assertPublicWebhook, dnsResolver, guardedFetch, type Resolver } from "./destination.js";
import { signatureHeaders } from "../../secrets/webhook-secret.js";
import { postJson, realSleep, type CallOptions, type Sleep } from "./http.js";

export class WebhookClient {
  private readonly fetchFn: typeof fetch;

  /**
   * Without `fetchFn`, requests go through guardedFetch with the same resolver,
   * so the address connected to is one the destination policy admitted.
   */
  constructor(
    fetchFn?: typeof fetch,
    private readonly sleep: Sleep = realSleep,
    private readonly resolve: Resolver = dnsResolver,
  ) {
    this.fetchFn = fetchFn ?? guardedFetch({ resolve });
  }

  /**
   * `eventId` goes in a header too, so a receiver can drop a retried duplicate. With a `signingKey` the request is
   * signed afresh each time it is delivered, so a late retry carries a current timestamp.
   */
  async post(url: string, payload: unknown, eventId: string, opts?: CallOptions, signingKey?: string): Promise<void> {
    await assertPublicWebhook(url, this.resolve);
    await postJson(
      this.fetchFn,
      this.sleep,
      "webhook",
      url,
      payload,
      (body) => ({
        "user-agent": "Dalmatian-Webhook/1",
        "x-dalmatian-event-id": eventId,
        ...(signingKey ? signatureHeaders(signingKey, body, Date.now()) : {}),
      }),
      opts,
    );
  }
}
