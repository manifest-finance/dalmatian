// Resolves LOOKOUT_SECRET_KEY from an SSM SecureString when the deployment names one in
// LOOKOUT_SECRET_KEY_PARAMETER. infra/ keeps the key out of the Lambda environment and out of
// OpenTofu state this way: the parameter is written once, write-only, under a KMS key only
// this function may decrypt. Local runs and tests keep setting LOOKOUT_SECRET_KEY directly.
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

export type ParameterReader = (name: string) => Promise<string>;

export const ssmParameterReader =
  (client?: SSMClient): ParameterReader =>
  async (name) => {
    client ??= new SSMClient({});
    const res = await client.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
    const value = res.Parameter?.Value;
    if (!value) throw new Error(`SSM parameter ${name} has no value`);
    return value;
  };

/** The environment with LOOKOUT_SECRET_KEY filled in from its parameter, if one is named. */
export async function resolveSecretKey(
  env: Record<string, string | undefined>,
  read: ParameterReader,
): Promise<Record<string, string | undefined>> {
  const name = env.LOOKOUT_SECRET_KEY_PARAMETER;
  if (!name || env.LOOKOUT_SECRET_KEY) return env;
  return { ...env, LOOKOUT_SECRET_KEY: await read(name) };
}

/** A value read once on first use; a failed read is retried on the next use rather than remembered. */
export function lazy<T>(read: () => Promise<T>): () => Promise<T> {
  let p: Promise<T> | undefined;
  return () =>
    (p ??= read().catch((e) => {
      p = undefined;
      throw e;
    }));
}
