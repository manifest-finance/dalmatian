import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { WebhookClient } from "../../src/alerts/sinks/webhook.js";
import {
  newSigningKey,
  packWebhookSecret,
  signatureHeaders,
  unpackWebhookSecret,
} from "../../src/secrets/webhook-secret.js";
import { FakeHttp, HOOK_A, ok, publicResolver } from "../alerts/support.js";

describe("webhook signing", () => {
  it("reads back the URL and key it packed, and an unsigned channel's URL whole", () => {
    const key = newSigningKey();
    assert.match(key, /^dwk_[\w-]{43}$/);
    assert.notEqual(key, newSigningKey());
    assert.deepEqual(unpackWebhookSecret(packWebhookSecret(HOOK_A, key)), { url: HOOK_A, signingKey: key });
    for (const url of [HOOK_A, `${HOOK_A}#not-a-key`]) assert.deepEqual(unpackWebhookSecret(url), { url });
  });

  it("keeps the key out of the request a router without signing would send", () => {
    const key = newSigningKey();
    for (const url of ["https://hooks.example", "https://hooks.example/in?token=t", "https://hooks.example/a#b"]) {
      const { origin, pathname, search } = new URL(packWebhookSecret(url, key));
      const want = new URL(url);
      assert.equal(origin + pathname + search, want.origin + want.pathname + want.search);
      assert.deepEqual(unpackWebhookSecret(packWebhookSecret(url, key)), { url, signingKey: key });
    }
  });

  it("signs the timestamp and the body with the key as text", () => {
    // openssl: printf '1765000000.{"a":1}' | openssl dgst -sha256 -hmac dwk_test
    const mac = createHmac("sha256", "dwk_test").update('1765000000.{"a":1}').digest("hex");
    assert.deepEqual(signatureHeaders("dwk_test", '{"a":1}', 1765000000999), {
      "x-dalmatian-timestamp": "1765000000",
      "x-dalmatian-signature": `v1=${mac}`,
    });
  });

  it("signs the exact bytes a delivery sends, and sends no signature without a key", async () => {
    const sent: RequestInit[] = [];
    const http = new FakeHttp().route(HOOK_A, () => ok());
    const spy: typeof fetch = (url, init) => {
      sent.push(init!);
      return http.fetch(url, init);
    };
    const client = new WebhookClient(spy, undefined, publicResolver);
    const key = newSigningKey();
    await client.post(HOOK_A, { summary: "é ✓" }, "id", undefined, key);
    await client.post(HOOK_A, { a: 1 }, "id");
    const [signed, plain] = sent.map((s) => s.headers as Record<string, string>);
    const body = String(sent[0].body);
    const want = createHmac("sha256", key).update(`${signed["x-dalmatian-timestamp"]}.${body}`).digest("hex");
    assert.equal(signed["x-dalmatian-signature"], `v1=${want}`);
    assert.ok(Math.abs(Date.now() / 1000 - Number(signed["x-dalmatian-timestamp"])) < 5);
    assert.equal(signed["x-dalmatian-event-id"], "id");
    assert.equal(plain["x-dalmatian-signature"], undefined);
  });
});
