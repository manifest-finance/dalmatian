// One alert's delivery to one channel, for one run that holds the delivery's
// lease (dispatch.ts). It has the
// per-channel delivery record (a retry resumes instead of repeating a sink that
// already succeeded), the fold claim stored on that record, and Discord's
// post-then-edit folding with a replacement post when the message is gone.
// Slack and generic webhooks, which cannot edit (render.ts has the
// semantics); burst generations and resolve ordering (render.ts, "Ordering");
// provider steps checkpointed with their receipts, so a retry after a posted
// message reuses it instead of posting again; and the channel secret decrypted
// here, immediately before the request. The plaintext URL is never stored,
// returned or logged.
import type { SecretCipher } from "../secrets/cipher.js";
import type { AlertEnvelope } from "./envelope.js";
import {
  discordAlert,
  discordResolvedNotice,
  slackAlert,
  slackRepeat,
  slackRepeatPosts,
  slackResolved,
  webhookPayload,
} from "./render.js";
import { MessageNotFoundError, type DiscordClient } from "./sinks/discord.js";
import { RetryableError, type CallOptions } from "./sinks/http.js";
import type { SlackClient } from "./sinks/slack.js";
import type { WebhookClient } from "./sinks/webhook.js";
import { unpackWebhookSecret } from "../secrets/webhook-secret.js";
import { foldKey, type DeliveryRecord, type FoldClaim, type FoldRecord, type RouterState, type Step } from "./state.js";
import { alertId, type DeliveryChannel } from "./types.js";

export interface Sinks {
  discord: Pick<DiscordClient, "post" | "edit">;
  slack: Pick<SlackClient, "post">;
  webhook: Pick<WebhookClient, "post">;
}

export interface DeliverDeps {
  state: RouterState;
  cipher: Pick<SecretCipher, "decrypt">;
  sinks: Sinks;
}

/** The run delivering: its lease owner, the record as acquired, and the call options (deadline). */
export interface Run {
  owner: string;
  record: DeliveryRecord;
  call?: CallOptions;
}

/**
 * Deliver the alert to one channel, resuming from the run's delivery record.
 * Throws RetryableError (try again later), PermanentError (the destination
 * refused it for good) or any other error (treated as retryable by the caller).
 * The caller settles the record.
 */
export async function deliverToChannel(
  e: AlertEnvelope,
  channel: DeliveryChannel,
  deps: DeliverDeps,
  run: Run,
): Promise<void> {
  const secret = await decrypt(e.team_id, channel, deps);
  const { url, signingKey } = channel.type === "webhook" ? unpackWebhookSecret(secret) : { url: secret };
  const ctx = new Context(e, channel, url, deps, run, signingKey);
  if (e.resolved === true) {
    await ctx.resolve();
  } else {
    await ctx.fire();
  }
}

async function decrypt(team: string, channel: DeliveryChannel, deps: DeliverDeps): Promise<string> {
  try {
    return await deps.cipher.decrypt(channel.secret, { team, channel: channel.name });
  } catch {
    // Retryable: a KMS throttle is transient. A corrupt ciphertext exhausts its
    // retries and is dead-lettered. The cause is not quoted.
    throw new RetryableError("channel secret could not be decrypted");
  }
}

class Context {
  readonly id: string;
  readonly key: string;
  readonly at: string;
  private readonly steps: Set<Step>;

  constructor(
    readonly e: AlertEnvelope,
    readonly channel: DeliveryChannel,
    readonly url: string,
    readonly deps: DeliverDeps,
    readonly run: Run,
    /** A webhook channel's; absent on one created before signing. */
    readonly signingKey?: string,
  ) {
    this.id = alertId(e);
    this.key = foldKey(e.team_id, channel.name, e.monitor);
    this.at = new Date(e.occurred_at).toISOString();
    this.steps = new Set(run.record.steps ?? []);
  }

  private has(step: Step): boolean {
    return this.steps.has(step);
  }

  /** Record a completed provider step (and a receipt), so a retry skips it. */
  private async done(step: Step, patch: DeliveryRecord = {}): Promise<void> {
    this.steps.add(step);
    Object.assign(this.run.record, patch);
    await this.deps.state.checkpoint(this.id, this.channel.name, this.run.owner, {
      ...patch,
      steps: [...this.steps],
    });
  }

  private discordPost(msg: Parameters<Sinks["discord"]["post"]>[1]) {
    return this.deps.sinks.discord.post(this.url, msg, this.run.call);
  }

  async fire(): Promise<void> {
    const claim: FoldClaim =
      this.run.record.fold ?? (await this.deps.state.claimFold(this.key, this.id, this.channel.name, this.at));
    const { sinks } = this.deps;
    const late = claim.role === "late";
    const record = claim.role === "late" ? undefined : claim.record;
    switch (this.channel.type) {
      case "discord":
        if (claim.role === "late") {
          if (!this.has("post")) await this.postOwn(discordAlert(this.e, undefined, { late: true }));
        } else {
          await this.fireDiscord(claim.role, claim.record);
        }
        return;
      case "slack":
        if (this.has("post")) return;
        if (claim.role === "first" || late) {
          await sinks.slack.post(this.url, slackAlert(this.e, { late }), this.run.call);
          await this.done("post");
        } else if (slackRepeatPosts(record!.count)) {
          await sinks.slack.post(this.url, slackRepeat(this.e, record!), this.run.call);
          await this.done("post");
        }
        return;
      case "webhook":
        await sinks.webhook.post(
          this.url,
          webhookPayload(this.e, record, { late }),
          this.id,
          this.run.call,
          this.signingKey,
        );
        return;
    }
  }

  /** Post this delivery's own Discord message once, keeping its receipt (and what it replaces). */
  private async postOwn(msg: Parameters<Sinks["discord"]["post"]>[1], replacing?: string): Promise<string | undefined> {
    const posted = await this.discordPost(msg);
    let receipt: DeliveryRecord = {};
    if (posted.id !== undefined) {
      receipt = replacing !== undefined ? { messageId: posted.id, replacing } : { messageId: posted.id };
    }
    await this.done("post", receipt);
    return posted.id;
  }

  private async fireDiscord(role: "first" | "repeat", claimed: FoldRecord): Promise<void> {
    const { state } = this.deps;
    const gen = claimed.generation;
    const current = await state.getFold(this.key);
    const live = current?.generation === gen ? current : undefined;
    const shown: FoldRecord = { ...claimed, count: Math.max(claimed.count, live?.count ?? 0) };
    if (this.has("post")) {
      // A retry after this delivery posted: point the burst at its message if the burst
      // still has none, or still has the deleted one this message replaced.
      const { messageId: own, replacing } = this.run.record;
      const pending = replacing !== undefined ? live?.messageId === replacing : live?.messageId === undefined;
      if (live && own && pending && !this.has("fold-message")) {
        await state.setFoldMessage(this.key, gen, own, replacing);
        await this.done("fold-message");
      }
    } else if (!live) {
      // The burst was closed or replaced since the claim: post on its own, edit nothing.
      await this.postOwn(discordAlert(this.e, claimed));
    } else if (role === "first" && live.messageId) {
      // A repeat already posted the burst's message while this opener was failing.
      await this.edit(live.messageId, shown, gen);
    } else if (role === "first") {
      const id = await this.postOwn(discordAlert(this.e, claimed));
      if (id) await state.setFoldMessage(this.key, gen, id);
    } else if (live.messageId) {
      await this.edit(live.messageId, shown, gen);
    } else {
      // The opener's post is in flight or failed: post rather than wait,
      // preferring a duplicate message to a missing one.
      const id = await this.postOwn(discordAlert(this.e, shown));
      if (id) await state.setFoldMessage(this.key, gen, id);
    }
  }

  /** Edit the burst message; when Discord no longer has it, post a replacement for the same generation. */
  private async edit(messageId: string, shown: FoldRecord, gen: string): Promise<void> {
    try {
      await this.deps.sinks.discord.edit(this.url, messageId, discordAlert(this.e, shown), this.run.call);
      await this.done("edit");
    } catch (err) {
      if (!(err instanceof MessageNotFoundError)) throw err;
      // The receipt records the id it replaces, so a retry can still repoint the burst.
      const id = await this.postOwn(discordAlert(this.e, shown), messageId);
      if (id) {
        await this.deps.state.setFoldMessage(this.key, gen, id, messageId);
        await this.done("fold-message");
      }
    }
  }

  async resolve(): Promise<void> {
    const { state, sinks } = this.deps;
    // Applied to the fold before any request: the burst is closed and the monitor's
    // resolved-at mark raised, so a firing that occurred earlier is late from now on,
    // even if it arrives while these requests run or after a newer burst opens.
    const target =
      this.run.record.resolve ??
      (await state.resolveFold(this.key, this.id, this.channel.name, this.run.owner, this.at));
    if (target === undefined) throw new Error("delivery lease lost before the resolve was applied");
    this.run.record.resolve = target;
    const fold = target.kind === "close" ? target.fold : undefined;
    switch (this.channel.type) {
      case "discord":
        if (target.kind === "close") {
          await this.resolveDiscordBurst(target.fold);
        } else if (target.kind === "none" && !this.has("notice")) {
          await this.discordPost(discordAlert(this.e));
          await this.done("notice");
        }
        break;
      case "slack":
        if (target.kind !== "stale" && !this.has("notice")) {
          await sinks.slack.post(this.url, slackResolved(this.e, fold), this.run.call);
          await this.done("notice");
        }
        break;
      case "webhook":
        await sinks.webhook.post(this.url, webhookPayload(this.e, fold), this.id, this.run.call, this.signingKey);
        break;
    }
  }

  /** `fold` is the burst as it was closed: its message and count can no longer change. */
  private async resolveDiscordBurst(fold: FoldRecord): Promise<void> {
    if (!this.has("edit") && fold.messageId) {
      try {
        await this.deps.sinks.discord.edit(this.url, fold.messageId, discordAlert(this.e, fold), this.run.call);
      } catch (err) {
        if (!(err instanceof MessageNotFoundError)) throw err;
      }
      await this.done("edit");
    }
    if (!this.has("notice")) {
      // Edits do not notify, so a resolved burst also gets a short notice.
      await this.discordPost(fold.messageId ? discordResolvedNotice(this.e, fold) : discordAlert(this.e, fold));
      await this.done("notice");
    }
  }
}
