// Channel secrets under the channel-secrets KMS key (the API encrypts, the router
// decrypts). The key policy (infra/account/secrets.tf) and the role policies (infra/lambda.tf)
// grant exactly that, so the router needs no copy of the API's local data key.
//
// The team and channel are the KMS encryption context, so a ciphertext copied to another
// channel fails to decrypt, as LocalKeyCipher's additional authenticated data does. A secret is
// a webhook URL of at most 2048 characters, well inside KMS Encrypt's 4096-byte plaintext limit.
import { DecryptCommand, EncryptCommand, KMSClient } from "@aws-sdk/client-kms";
import type { SecretCipher, SecretContext } from "./cipher.js";

const PREFIX = "kms1";
const context = (ctx: SecretContext) => ({ team: ctx.team, channel: ctx.channel });

export class KmsCipher implements SecretCipher {
  constructor(
    private readonly keyId: string,
    private readonly client: Pick<KMSClient, "send"> = new KMSClient({}),
  ) {}

  async encrypt(plaintext: string, ctx: SecretContext): Promise<string> {
    const out = await this.client.send(
      new EncryptCommand({
        KeyId: this.keyId,
        Plaintext: Buffer.from(plaintext, "utf8"),
        EncryptionContext: context(ctx),
      }),
    );
    if (!out.CiphertextBlob) throw new Error("KMS returned no ciphertext");
    return `${PREFIX}:${Buffer.from(out.CiphertextBlob).toString("base64")}`;
  }

  async decrypt(ciphertext: string, ctx: SecretContext): Promise<string> {
    const [prefix, blob, extra] = ciphertext.split(":");
    if (prefix !== PREFIX || !blob || extra !== undefined) throw new Error("not a kms1 ciphertext");
    // KeyId pins the key: a ciphertext under any other key is refused rather than decrypted.
    const out = await this.client.send(
      new DecryptCommand({
        KeyId: this.keyId,
        CiphertextBlob: Buffer.from(blob, "base64"),
        EncryptionContext: context(ctx),
      }),
    );
    if (!out.Plaintext) throw new Error("KMS returned no plaintext");
    return Buffer.from(out.Plaintext).toString("utf8");
  }
}
