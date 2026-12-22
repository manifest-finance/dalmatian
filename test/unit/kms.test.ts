import assert from "node:assert/strict";
import { DecryptCommand, EncryptCommand } from "@aws-sdk/client-kms";
import { KmsCipher } from "../../src/secrets/kms.js";

/** A stand-in for KMS that binds the key and the encryption context into the "ciphertext". */
function fakeKms() {
  const calls: { op: string; input: any }[] = [];
  const client = {
    send: async (cmd: unknown) => {
      if (cmd instanceof EncryptCommand) {
        calls.push({ op: "encrypt", input: cmd.input });
        const blob = JSON.stringify({
          k: cmd.input.KeyId,
          c: cmd.input.EncryptionContext,
          p: Buffer.from(cmd.input.Plaintext as Uint8Array).toString("utf8"),
        });
        return { CiphertextBlob: Buffer.from(blob) };
      }
      if (cmd instanceof DecryptCommand) {
        calls.push({ op: "decrypt", input: cmd.input });
        const d = JSON.parse(Buffer.from(cmd.input.CiphertextBlob as Uint8Array).toString("utf8"));
        if (d.k !== cmd.input.KeyId || JSON.stringify(d.c) !== JSON.stringify(cmd.input.EncryptionContext)) {
          throw new Error("InvalidCiphertextException");
        }
        return { Plaintext: Buffer.from(d.p) };
      }
      throw new Error("unexpected command");
    },
  };
  return { client: client as never, calls };
}

describe("KmsCipher", () => {
  const url = "https://discord.com/api/webhooks/1/abc";

  it("encrypts under the key with team and channel as the encryption context, and decrypts back", async () => {
    const kms = fakeKms();
    const c = new KmsCipher("arn:aws:kms:us-east-2:1:key/k", kms.client);
    const ct = await c.encrypt(url, { team: "e2e", channel: "e2e-discord" });
    assert.match(ct, /^kms1:[A-Za-z0-9+/=]+$/);
    assert.ok(!ct.includes("discord.com"));
    assert.equal(await c.decrypt(ct, { team: "e2e", channel: "e2e-discord" }), url);
    assert.deepEqual(kms.calls[0].input.EncryptionContext, { team: "e2e", channel: "e2e-discord" });
    assert.equal(kms.calls[0].input.KeyId, "arn:aws:kms:us-east-2:1:key/k");
    assert.deepEqual(kms.calls[1].input.EncryptionContext, { team: "e2e", channel: "e2e-discord" });
    assert.equal(kms.calls[1].input.KeyId, "arn:aws:kms:us-east-2:1:key/k");
  });

  it("fails for another channel's context, and refuses a ciphertext it did not write", async () => {
    const kms = fakeKms();
    const c = new KmsCipher("k", kms.client);
    const ct = await c.encrypt(url, { team: "e2e", channel: "a" });
    await assert.rejects(c.decrypt(ct, { team: "e2e", channel: "b" }));
    await assert.rejects(c.decrypt("local1:aaa:bbb:ccc", { team: "e2e", channel: "a" }), /not a kms1 ciphertext/);
    assert.equal(kms.calls.filter((x) => x.op === "decrypt").length, 1, "a local1 ciphertext never reaches KMS");
  });
});
