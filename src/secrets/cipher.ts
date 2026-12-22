// Channel secrets (webhook URLs) are encrypted before they reach a store and are
// never returned by the API. Deployed, they are encrypted under the channel-secrets
// KMS key (kms.ts, LOOKOUT_KMS_KEY_ID), which the router can decrypt. Without one,
// LocalKeyCipher encrypts with AES-256-GCM under a key from configuration. The
// encryption context (team and channel name) is bound as additional
// authenticated data, so a ciphertext copied to another channel fails to decrypt,
// matching what KMS EncryptionContext will give.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export interface SecretContext {
  team: string;
  channel: string;
}

export interface SecretCipher {
  encrypt(plaintext: string, ctx: SecretContext): Promise<string>;
  decrypt(ciphertext: string, ctx: SecretContext): Promise<string>;
}

const PREFIX = "local1";
const aad = (ctx: SecretContext) => Buffer.from(JSON.stringify([ctx.team, ctx.channel]), "utf8");

/** Stand-in for KMS: AES-256-GCM with a 32-byte key held in configuration. */
export class LocalKeyCipher implements SecretCipher {
  private readonly key: Buffer;

  constructor(key: Buffer) {
    if (key.length !== 32) throw new Error("LocalKeyCipher needs a 32-byte key");
    this.key = key;
  }

  static fromBase64(b64: string): LocalKeyCipher {
    return new LocalKeyCipher(Buffer.from(b64, "base64"));
  }

  async encrypt(plaintext: string, ctx: SecretContext): Promise<string> {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    c.setAAD(aad(ctx));
    const ct = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
    return [PREFIX, iv.toString("base64"), c.getAuthTag().toString("base64"), ct.toString("base64")].join(":");
  }

  async decrypt(ciphertext: string, ctx: SecretContext): Promise<string> {
    const [prefix, iv, tag, ct] = ciphertext.split(":");
    if (prefix !== PREFIX || !iv || !tag || ct === undefined) throw new Error("not a local1 ciphertext");
    const d = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64"));
    d.setAAD(aad(ctx));
    d.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([d.update(Buffer.from(ct, "base64")), d.final()]).toString("utf8");
  }
}
