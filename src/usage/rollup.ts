// The daily usage rollup. The API's request log line (src/app.ts) is the per-team usage record,
// but logs are kept 30 days. Once a day this Lambda runs one Logs Insights query over the previous UTC day of the
// API's log and writes one item per team per day to the teams table, so usage history outlives the logs:
//
//   pk=USAGE#<yyyy-mm-dd>  sk=TEAM#<slug>  requests, applies, by_command, by_skill, by_client, by_route
//
// The labels in the line are already allowlisted (usage/labels.ts), so nothing a caller typed reaches an item. A run
// overwrites its day's items, so a failed day can be run again: invoke with {"day": "yyyy-mm-dd"} to backfill one
// that is still within the log retention. scripts/usage-report.ts reads the items; no API route exposes them.
import {
  CloudWatchLogsClient,
  GetQueryResultsCommand,
  StartQueryCommand,
  StopQueryCommand,
  type ResultField,
} from "@aws-sdk/client-cloudwatch-logs";
import { PutCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { documentClient } from "../store/dynamo.js";
import { jsonLogger, type Logger } from "../log.js";

export const USAGE_PK_PREFIX = "USAGE#";
export const usagePk = (day: string) => `${USAGE_PK_PREFIX}${day}`;
export const usageSk = (team: string) => `TEAM#${team}`;

/** Logs Insights returns at most this many rows; a day that reaches it fails rather than writing partial totals. */
export const MAX_ROWS = 10_000;

/**
 * One row per distinct combination of a team's labels. Only lines with a team and a client: the MCP front's own
 * line and unauthenticated calls carry neither.
 */
export const QUERY = [
  'filter msg = "request" and ispresent(team) and ispresent(client)',
  "stats count(*) as n by team, client, command, skill, method, route, status",
].join("\n| ");

export interface UsageRow {
  team: string;
  client: string;
  command: string;
  skill: string;
  method: string;
  route: string;
  status: number;
  n: number;
}

export interface UsageItem {
  pk: string;
  sk: string;
  day: string;
  team: string;
  requests: number;
  /** Successful applies: PUT /v1/teams/{team}/monitors answered 2xx. */
  applies: number;
  by_command: Record<string, number>;
  by_skill: Record<string, number>;
  by_client: Record<string, number>;
  by_route: Record<string, number>;
  computed_at: string;
}

const APPLY_ROUTE = "PUT /v1/teams/{team}/monitors";
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 3600_000;

/** The UTC day before `now`, as yyyy-mm-dd. */
export const previousDay = (now: number): string => new Date(now - DAY_MS).toISOString().slice(0, 10);

/**
 * A UTC day in epoch seconds, as StartQuery takes them. StartQuery's range is inclusive at both ends, so the end is
 * the day's last second: the next midnight belongs to the next day's run.
 */
export function dayRange(day: string): { start: number; end: number } {
  const start = Date.parse(`${day}T00:00:00Z`) / 1000;
  return { start, end: start + DAY_MS / 1000 - 1 };
}

const add = (m: Record<string, number>, k: string, n: number) => {
  m[k] = (m[k] ?? 0) + n;
};

export function aggregate(day: string, rows: UsageRow[], computedAt: number): UsageItem[] {
  const items = new Map<string, UsageItem>();
  for (const r of rows) {
    let item = items.get(r.team);
    if (item === undefined) {
      item = {
        pk: usagePk(day),
        sk: usageSk(r.team),
        day,
        team: r.team,
        requests: 0,
        applies: 0,
        by_command: {},
        by_skill: {},
        by_client: {},
        by_route: {},
        computed_at: new Date(computedAt).toISOString(),
      };
      items.set(r.team, item);
    }
    const route = `${r.method} ${r.route}`;
    item.requests += r.n;
    add(item.by_command, r.command, r.n);
    add(item.by_skill, r.skill, r.n);
    add(item.by_client, r.client, r.n);
    add(item.by_route, route, r.n);
    if (route === APPLY_ROUTE && r.status >= 200 && r.status < 300) item.applies += r.n;
  }
  return [...items.values()].sort((a, b) => a.team.localeCompare(b.team));
}

export function parseRows(results: ResultField[][]): UsageRow[] {
  const rows: UsageRow[] = [];
  for (const fields of results) {
    const f: Record<string, string> = {};
    for (const { field, value } of fields) if (field !== undefined && value !== undefined) f[field] = value;
    const n = Number(f.n);
    const status = Number(f.status);
    const complete = ["team", "client", "command", "skill", "method", "route"].every((k) => typeof f[k] === "string");
    if (complete && Number.isFinite(n) && Number.isFinite(status)) {
      rows.push({
        team: f.team,
        client: f.client,
        command: f.command,
        skill: f.skill,
        method: f.method,
        route: f.route,
        status,
        n,
      });
    }
  }
  return rows;
}

/** Runs one query to completion. */
export type RunQuery = (q: { logGroup: string; start: number; end: number; query: string }) => Promise<ResultField[][]>;
export type PutItem = (item: UsageItem) => Promise<void>;

export interface RollupDeps {
  logGroup: string;
  runQuery: RunQuery;
  put: PutItem;
  logger: Logger;
  now?: () => number;
}

export function createRollupHandler(deps: RollupDeps) {
  const now = deps.now ?? Date.now;
  return async (event: { day?: unknown } = {}): Promise<{ day: string; teams: number; requests: number }> => {
    let day: string;
    if (event.day === undefined) {
      day = previousDay(now());
    } else if (typeof event.day === "string" && DAY_RE.test(event.day) && !Number.isNaN(Date.parse(event.day))) {
      day = event.day;
    } else {
      throw new Error("usage rollup: day must be yyyy-mm-dd");
    }
    const { start, end } = dayRange(day);
    const results = await deps.runQuery({ logGroup: deps.logGroup, start, end, query: QUERY });
    if (results.length >= MAX_ROWS) {
      // The result may be cut at the limit: totals would be a silent lower bound. Nothing is written, the run fails
      // (the usage-rollup alarm sees it), and the day's existing items, if any, stay as they were.
      deps.logger.error("usage rollup truncated", { day, rows: results.length });
      throw new Error(`usage rollup: ${day} reached the ${MAX_ROWS}-row query limit; nothing written`);
    }
    const items = aggregate(day, parseRows(results), now());
    for (const item of items) await deps.put(item);
    const requests = items.reduce((s, i) => s + i.requests, 0);
    deps.logger.info("usage rollup written", { day, teams: items.length, requests });
    return { day, teams: items.length, requests };
  };
}

/**
 * Polls GetQueryResults until the query ends, within `budgetMs` of wall-clock time from the start (the slow calls
 * count, not only the sleeps). A query still running at the deadline is stopped, so it does not keep scanning after
 * the function gives up; the stop is best effort and its failure does not hide the timeout.
 */
export function logsInsights(
  client: Pick<CloudWatchLogsClient, "send">,
  sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms)),
  budgetMs = 240_000,
  pollMs = 2_000,
  now: () => number = Date.now,
): RunQuery {
  return async ({ logGroup, start, end, query }) => {
    const deadline = now() + budgetMs;
    const started = await client.send(
      new StartQueryCommand({
        logGroupName: logGroup,
        startTime: start,
        endTime: end,
        queryString: query,
        limit: MAX_ROWS,
      }),
    );
    const queryId = started.queryId;
    if (!queryId) throw new Error("usage rollup: StartQuery returned no query id");
    for (;;) {
      const r = await client.send(new GetQueryResultsCommand({ queryId }));
      if (r.status === "Complete") {
        return r.results ?? [];
      } else if (r.status === "Failed" || r.status === "Cancelled" || r.status === "Timeout") {
        throw new Error(`usage rollup: query ${r.status}`);
      } else if (now() + pollMs > deadline) {
        try {
          await client.send(new StopQueryCommand({ queryId }));
        } catch {
          // Best effort: the timeout below is the failure that matters.
        }
        throw new Error("usage rollup: query did not finish in time");
      } else {
        await sleep(pollMs);
      }
    }
  };
}

export function dynamoPut(doc: Pick<DynamoDBDocumentClient, "send">, table: string): PutItem {
  return async (item) => {
    await doc.send(new PutCommand({ TableName: table, Item: item }));
  };
}

export function rollupConfig(env: Record<string, string | undefined>): { logGroup: string; table: string } {
  const logGroup = env.LOOKOUT_USAGE_LOG_GROUP;
  const table = env.LOOKOUT_TEAMS_TABLE;
  if (!logGroup || !table)
    throw new Error("usage rollup: LOOKOUT_USAGE_LOG_GROUP and LOOKOUT_TEAMS_TABLE are required");
  return { logGroup, table };
}

let rollup: ReturnType<typeof createRollupHandler> | undefined;

export async function handler(event: { day?: unknown } = {}) {
  if (rollup === undefined) {
    const { logGroup, table } = rollupConfig(process.env);
    rollup = createRollupHandler({
      logGroup,
      runQuery: logsInsights(new CloudWatchLogsClient({})),
      put: dynamoPut(documentClient(), table),
      logger: jsonLogger,
    });
  }
  return rollup(event);
}
