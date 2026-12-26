// What the two alert-history operator scripts share: scripts/backfill-alert-expiry.ts (expiry on alerts stored
// before the table expired them) and scripts/seed-last-alerts.ts (the date of each monitor's latest alert).
//
// Both are a dry run unless told to write, print counts and never a team, monitor or alert, can be stopped and
// repeated at any point, and check the account and the table before reading an item.
import {
  ConditionalCheckFailedException,
  DescribeTableCommand,
  DescribeTimeToLiveCommand,
  DynamoDBClient,
} from "@aws-sdk/client-dynamodb";
import { DeleteCommand, ScanCommand, UpdateCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { parseArgs } from "node:util";
import type { ChannelSource } from "../../src/alerts/channels.js";
import { alertExpiresAt } from "../../src/domain/alert-retention.js";
import { DynamoAlertStore, documentClient } from "../../src/store/dynamo.js";

/** A refusal whose message is fixed text plus the operator's own arguments; safe to print. */
export class BackfillRefused extends Error {}

export interface Target {
  table: string;
  account: string;
  region: string;
}

const TTL_ATTRIBUTE = "expires_at";
const ALERTS_TABLE = /^lookout-[a-z0-9]+-alerts$/;
/** Items read per scan page. A page is about 50 KB, so a scan at any allowed rate reads little beside live traffic. */
const PAGE = 100;
const DEFAULT_RATE = 25;
const MAX_RATE = 200;

const keys = (schema: { AttributeName?: string; KeyType?: string }[] | undefined) =>
  (schema ?? []).map((k) => `${k.AttributeName}:${k.KeyType}`).join(" ");

/**
 * Refuses unless the credentials reach exactly the named table, in the named account and region, and it is an alerts
 * table. Returns whether the table expires alerts yet.
 */
export async function checkTarget(client: DynamoDBClient, t: Target): Promise<{ ttlOn: boolean }> {
  if (!ALERTS_TABLE.test(t.table)) throw new BackfillRefused(`${t.table} is not named lookout-<env>-alerts`);
  const { Table: table } = await client.send(new DescribeTableCommand({ TableName: t.table }));
  const [, , , region, account, resource] = (table?.TableArn ?? "").split(":");
  if (account !== t.account) throw new BackfillRefused("these credentials are for another account than --account");
  if (region !== t.region) throw new BackfillRefused("the table is in another region than --region");
  if (resource !== `table/${t.table}`) throw new BackfillRefused("the table's ARN does not name --table");
  const index = table?.GlobalSecondaryIndexes?.find((g) => g.IndexName === "by-monitor");
  if (keys(table?.KeySchema) !== "team:HASH sk:RANGE" || keys(index?.KeySchema) !== "team_monitor:HASH sk:RANGE") {
    throw new BackfillRefused("the table does not have the alerts table's keys and index");
  }
  const ttl = (await client.send(new DescribeTimeToLiveCommand({ TableName: t.table }))).TimeToLiveDescription;
  return {
    ttlOn: ttl?.AttributeName === TTL_ATTRIBUTE && ["ENABLED", "ENABLING"].includes(ttl.TimeToLiveStatus ?? ""),
  };
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * A stored alert's `at`, or null unless it is a full ISO time. Date.parse alone reads "1" as the year 2001, and an
 * expiry worked out from that would delete the alert at once.
 */
function alertTime(at: unknown): string | null {
  return typeof at === "string" && ISO_TIME.test(at) && !Number.isNaN(Date.parse(at)) ? at : null;
}

export interface Pace {
  /** Writes (and scan pages) a second, one at a time. */
  rate: number;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
}

/** Waits so that the steps of one run start at least 1/rate seconds apart. */
function pacer({ rate, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }: Pace): () => Promise<void> {
  let next = 0;
  return async () => {
    const wait = next - Date.now();
    if (wait > 0) await sleep(wait);
    next = Math.max(Date.now(), next) + 1000 / rate;
  };
}

/** Every item of the table, page by page, until the end or until the run is stopped. */
async function* scan(
  db: DynamoDBDocumentClient,
  table: string,
  attributes: string[],
  pace: Pace,
  step: () => Promise<void>,
) {
  const names = Object.fromEntries(attributes.map((a, i) => [`#a${i}`, a]));
  let start: Record<string, unknown> | undefined;
  do {
    await step();
    if (pace.signal?.aborted) return;
    const r = await db.send(
      new ScanCommand({
        TableName: table,
        Limit: PAGE,
        ProjectionExpression: Object.keys(names).join(", "),
        ExpressionAttributeNames: names,
        ExclusiveStartKey: start,
      }),
    );
    yield* r.Items ?? [];
    start = r.LastEvaluatedKey;
  } while (start);
}

export interface ExpiryCounts {
  /** Alerts read. Last-alert dates share the table and are not alerts: never counted here, never changed. */
  alerts: number;
  /** Already had an expiry. */
  had_expiry: number;
  /** Had none. */
  missing: number;
  /** Of `missing`: more than 90 days old, so DynamoDB deletes them within days of getting an expiry. */
  missing_past_90_days: number;
  /** Got an expiry in this run. */
  set: number;
  /** Deleted, or given an expiry, between being read and being written: left as they were. */
  changed_meanwhile: number;
  /** `at` is not a full ISO time, so no expiry can be worked out: left as they were. */
  unreadable: number;
  last_alert_dates: number;
  finished: boolean;
}

/**
 * Sets the expiry of every alert that has none, and changes nothing else. The write is conditional on the alert still
 * being there with no expiry, so it never recreates one deleted meanwhile and a repeat finds only what is left.
 */
export async function backfillExpiry(
  db: DynamoDBDocumentClient,
  table: string,
  opts: Pace & { run: boolean; now?: () => number },
): Promise<ExpiryCounts> {
  const now = opts.now ?? Date.now;
  const step = pacer(opts);
  const n: ExpiryCounts = {
    alerts: 0,
    had_expiry: 0,
    missing: 0,
    missing_past_90_days: 0,
    set: 0,
    changed_meanwhile: 0,
    unreadable: 0,
    last_alert_dates: 0,
    finished: false,
  };
  for await (const i of scan(db, table, ["team", "sk", "team_monitor", "at", TTL_ATTRIBUTE], opts, step)) {
    if (opts.signal?.aborted) return n;
    if (i.team_monitor === undefined) {
      n.last_alert_dates++;
      continue;
    }
    n.alerts++;
    if (i[TTL_ATTRIBUTE] !== undefined) {
      n.had_expiry++;
      continue;
    }
    n.missing++;
    const at = alertTime(i.at);
    if (at === null) {
      n.unreadable++;
      continue;
    }
    const expiresAt = alertExpiresAt(at);
    if (expiresAt * 1000 < now()) n.missing_past_90_days++;
    if (!opts.run) continue;
    await step();
    try {
      await db.send(
        new UpdateCommand({
          TableName: table,
          Key: { team: i.team, sk: i.sk },
          UpdateExpression: "SET #ttl = :ttl",
          ConditionExpression: "attribute_exists(team_monitor) AND attribute_not_exists(#ttl)",
          ExpressionAttributeNames: { "#ttl": TTL_ATTRIBUTE },
          ExpressionAttributeValues: { ":ttl": expiresAt },
        }),
      );
      n.set++;
    } catch (e) {
      if (!(e instanceof ConditionalCheckFailedException)) throw e;
      n.changed_meanwhile++;
    }
  }
  n.finished = !opts.signal?.aborted;
  return n;
}

export interface SeedCounts {
  alerts: number;
  /** Team and monitor pairs those alerts name. */
  monitors: number;
  /** Of `monitors`: deleted since, or their team was, if only while this ran. They keep no date from this run. */
  deleted: number;
  /** Already had the date of their latest alert, or a later one. */
  had_date: number;
  /** Had no date, or an older one. */
  missing: number;
  /** Written by this run. */
  set: number;
  /** Got this date or a later one from the router between being read and being written: left as it was. */
  changed_meanwhile: number;
  finished: boolean;
}

/** Sends a conditional write. Returns false when its condition no longer held, so that nothing changed. */
async function changed(write: Promise<unknown>): Promise<boolean> {
  try {
    await write;
    return true;
  } catch (e) {
    if (!(e instanceof ConditionalCheckFailedException)) throw e;
    return false;
  }
}

/**
 * Stores the date of the latest alert of every monitor that still exists. The write is the store's recordLastAlert,
 * sent from here to learn whether it changed anything: it only moves a date forward, so it is safe beside live alerts
 * and to repeat.
 */
export async function seedLastAlerts(
  db: DynamoDBDocumentClient,
  table: string,
  monitors: Pick<ChannelSource, "monitorChannels">,
  opts: Pace & { run: boolean },
): Promise<SeedCounts> {
  const step = pacer(opts);
  const store = new DynamoAlertStore(db, table);
  const n: SeedCounts = {
    alerts: 0,
    monitors: 0,
    deleted: 0,
    had_date: 0,
    missing: 0,
    set: 0,
    changed_meanwhile: 0,
    finished: false,
  };
  const latest = new Map<string, Map<string, string>>();
  for await (const i of scan(db, table, ["team", "team_monitor", "monitor", "at"], opts, step)) {
    const time = alertTime(i.at);
    if (i.team_monitor === undefined || time === null) continue;
    n.alerts++;
    let team = latest.get(String(i.team));
    if (!team) latest.set(String(i.team), (team = new Map()));
    const at = team.get(String(i.monitor));
    if (at === undefined || Date.parse(time) > Date.parse(at)) team.set(String(i.monitor), time);
  }
  // A partial scan does not know which alert is the latest, and a repeat starts over: write nothing from it.
  if (opts.signal?.aborted) return n;
  for (const [team, dates] of latest) {
    const stored = await store.lastAlerts(team);
    for (const [monitor, at] of dates) {
      await step();
      if (opts.signal?.aborted) return n;
      n.monitors++;
      if ((await monitors.monitorChannels(team, monitor)) === null) {
        n.deleted++;
        continue;
      }
      const has = stored.get(monitor);
      if (has !== undefined && Date.parse(has) >= Date.parse(at)) {
        n.had_date++;
        continue;
      }
      n.missing++;
      if (!opts.run) continue;
      const item = { TableName: table, Key: { team: `last#${team}`, sk: monitor } };
      const written = { ":at": new Date(at).toISOString() };
      const wrote = await changed(
        db.send(
          new UpdateCommand({
            ...item,
            UpdateExpression: "SET last_alert_at = :at",
            ConditionExpression: "attribute_not_exists(last_alert_at) OR last_alert_at < :at",
            ExpressionAttributeValues: written,
          }),
        ),
      );
      if (!wrote) {
        n.changed_meanwhile++;
      } else if ((await monitors.monitorChannels(team, monitor)) !== null) {
        n.set++;
      } else {
        // An apply stores its monitor set before it removes the dates of deleted monitors. One that did both between
        // the check above and this write shows up in the second look, and the date it could not see goes too. Only
        // that date: if the monitor was created again and dated by the router since, the condition fails.
        await changed(
          db.send(
            new DeleteCommand({
              ...item,
              ConditionExpression: "last_alert_at = :at",
              ExpressionAttributeValues: written,
            }),
          ),
        );
        n.deleted++;
      }
    }
  }
  n.finished = true;
  return n;
}

/** The arguments, or null when one is unknown or malformed. */
function commandLine() {
  try {
    return parseArgs({
      options: {
        table: { type: "string" },
        account: { type: "string" },
        region: { type: "string" },
        rate: { type: "string" },
        run: { type: "boolean" },
      },
    }).values;
  } catch {
    return null;
  }
}

/**
 * The command line both scripts take. Prints one line of JSON with the counts. Exit codes: 0 finished, 1 failed or
 * stopped early (run it again), 2 bad arguments.
 */
export async function main(
  name: string,
  needsTtl: boolean,
  work: (
    db: DynamoDBDocumentClient,
    target: Target,
    opts: Pace & { run: boolean },
  ) => Promise<{ finished: boolean; unreadable?: number }>,
): Promise<number> {
  const usage =
    `usage: ${name} --table lookout-<env>-alerts --account <account id> --region <region> ` +
    `[--rate <per second, default ${DEFAULT_RATE}, at most ${MAX_RATE}>] [--run]\n`;
  const v = commandLine();
  const rate = Number(v?.rate ?? DEFAULT_RATE);
  if (!v?.table || !/^\d{12}$/.test(v.account ?? "") || !v.region || !(rate > 0 && rate <= MAX_RATE)) {
    process.stderr.write(usage);
    return 2;
  }
  const target: Target = { table: v.table, account: v.account!, region: v.region };
  const run = v.run ?? false;
  const stop = new AbortController();
  process.once("SIGINT", () => stop.abort());
  process.once("SIGTERM", () => stop.abort());
  const config = { region: v.region, endpoint: process.env.DYNAMODB_ENDPOINT || undefined };
  const { ttlOn } = await checkTarget(new DynamoDBClient(config), target);
  if (run && !ttlOn && needsTtl)
    throw new BackfillRefused("the table does not expire alerts yet: deploy the TTL change first");
  const counts = await work(documentClient(config), target, { run, rate, signal: stop.signal });
  process.stdout.write(`${JSON.stringify({ mode: run ? "run" : "dry run", table_ttl_on: ttlOn, ...counts })}\n`);
  if (!counts.finished) process.stderr.write(`${name}: stopped early; run it again to finish\n`);
  return counts.finished && !counts.unreadable ? 0 : 1;
}

/**
 * Runs `main`, printing only fixed text for a failure: an AWS error's message can quote an item's key.
 * `needsTtl`: refuse --run until the table expires alerts.
 */
export function start(name: string, needsTtl: boolean, work: Parameters<typeof main>[2]): void {
  main(name, needsTtl, work).then(
    (code) => process.exit(code),
    (e: unknown) => {
      const why = e instanceof BackfillRefused ? e.message : e instanceof Error ? e.name : "unknown error";
      process.stderr.write(`${name}: ${why}; nothing further was written, and it is safe to run again\n`);
      process.exit(1);
    },
  );
}
