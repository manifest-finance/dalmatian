// The apply queue: how a stored monitor change reaches the rule compiler.
//
// After PUT /v1/teams/{team}/monitors writes a new revision, the API sends one message per
// network: every network the deployment serves, plus any network a monitor before or after the
// change names. Covering every served network, not only the ones the change touches, is what
// makes a lost trigger recoverable: if the send for a deleted chain's last monitor fails after
// the write, the stored set no longer names that chain, yet the next apply (even one that
// changes nothing) still queues it. The queue is FIFO with the network as the message group
// (infra/queues.tf), so compiles for one chain never overlap. Each compile reads the whole
// store, so a message is only a trigger: a later one supersedes an earlier one, and the body
// carries the team and revision for logs and for content-based deduplication, which would
// otherwise drop a second apply of the same team within five minutes.
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import type { Monitor } from "./domain/types.js";

export const APPLY_SCHEMA = "lookout.apply.v1";

export interface ApplyMessage {
  schema: typeof APPLY_SCHEMA;
  team: string;
  revision: number;
  network: string;
}

export interface ApplyQueue {
  /** Sends every message, or throws. */
  send(messages: ApplyMessage[]): Promise<void>;
}

/**
 * One message per network, sorted, for the team's revision: every served network and every
 * network either monitor list names (see the header for why served networks are always included).
 */
export function applyMessages(
  team: string,
  revision: number,
  served: readonly string[],
  before: Monitor[],
  after: Monitor[],
): ApplyMessage[] {
  const networks = [...new Set([...served, ...[...before, ...after].map((m) => m.network)])].sort();
  return networks.map((network) => ({ schema: APPLY_SCHEMA, team, revision, network }));
}

/** The message, or why it is not one. The queue is a trust boundary for the compiler. */
export function parseApplyMessage(body: string): { ok: true; message: ApplyMessage } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return { ok: false, error: "body is not JSON" };
  }
  const m = raw as Partial<ApplyMessage> | null;
  if (typeof m !== "object" || m === null || m.schema !== APPLY_SCHEMA) {
    return { ok: false, error: `not a ${APPLY_SCHEMA} message` };
  }
  if (typeof m.team !== "string" || m.team === "") return { ok: false, error: "message has no team" };
  if (!Number.isInteger(m.revision) || (m.revision as number) < 0) {
    return { ok: false, error: "message revision is invalid" };
  }
  if (typeof m.network !== "string" || m.network === "") return { ok: false, error: "message has no network" };
  return { ok: true, message: { schema: APPLY_SCHEMA, team: m.team, revision: m.revision!, network: m.network } };
}

/** The deployed queue: SQS FIFO, grouped by network, content-based deduplication. */
export class SqsApplyQueue implements ApplyQueue {
  constructor(
    private readonly queueUrl: string,
    private readonly client: Pick<SQSClient, "send"> = new SQSClient({}),
  ) {}

  async send(messages: ApplyMessage[]): Promise<void> {
    for (const m of messages) {
      await this.client.send(
        new SendMessageCommand({ QueueUrl: this.queueUrl, MessageBody: JSON.stringify(m), MessageGroupId: m.network }),
      );
    }
  }
}

/** For tests and local runs, where no compiler consumes the queue. */
export class MemoryApplyQueue implements ApplyQueue {
  readonly sent: ApplyMessage[] = [];
  async send(messages: ApplyMessage[]): Promise<void> {
    this.sent.push(...structuredClone(messages));
  }
}
