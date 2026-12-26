// A test alert: one fixed message, marked as a test, sent straight to one channel so a person can see it
// arrive during setup. It does not go through the alert bus or the router, so it writes no alert history and no
// dedupe, fold or delivery record, and it is not queued for retry (only a short 429 gets the sinks' one inline
// retry): the caller gets the outcome at once and can send again.
// The channel secret is decrypted here, immediately before the request, as deliver.ts does; the plaintext URL is
// never stored, returned or logged.
import { randomBytes } from "node:crypto";
import type { ChannelType } from "../domain/types.js";
import type { SecretCipher } from "../secrets/cipher.js";
import { unpackWebhookSecret } from "../secrets/webhook-secret.js";
import type { Sinks } from "./deliver.js";
import { discordTestAlert, slackTestAlert, webhookTestPayload, type TestAlert } from "./render.js";
import { errorCode } from "./sinks/http.js";

/** How long one test send may take, inline 429 waits included: well inside the API's 29 s. */
export const TEST_SEND_MS = 15_000;

/** `error` is the sink's classified error (sinks/http.ts errorCode): allowlisted parts only, never the URL. */
export type TestOutcome = { delivered: true } | { delivered: false; error: string };

export interface TestChannel {
  name: string;
  type: ChannelType;
  /** Ciphertext, as the store keeps it. */
  secret: string;
}

export async function sendTestAlert(
  channel: TestChannel,
  alert: Omit<TestAlert, "id" | "channel">,
  deps: { cipher: Pick<SecretCipher, "decrypt">; sinks: Sinks },
): Promise<TestOutcome> {
  // A secret that cannot be decrypted is not the destination's answer: it is thrown, as an internal error.
  const secret = await deps.cipher.decrypt(channel.secret, { team: alert.team, channel: channel.name });
  const { url, signingKey } = channel.type === "webhook" ? unpackWebhookSecret(secret) : { url: secret };
  const t: TestAlert = { ...alert, id: randomBytes(16).toString("hex"), channel: channel.name };
  const call = { deadline: Date.now() + TEST_SEND_MS };
  try {
    switch (channel.type) {
      case "discord":
        await deps.sinks.discord.post(url, discordTestAlert(t), call);
        break;
      case "slack":
        await deps.sinks.slack.post(url, slackTestAlert(t), call);
        break;
      case "webhook":
        await deps.sinks.webhook.post(url, webhookTestPayload(t), t.id, call, signingKey);
        break;
    }
    return { delivered: true };
  } catch (e) {
    return { delivered: false, error: errorCode(e) };
  }
}
