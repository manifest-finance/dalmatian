// The daily usage rollup (src/usage/rollup.ts) and its report script.
import assert from "node:assert/strict";
import { silentLogger, type Logger } from "../../src/log.js";
import {
  aggregate,
  createRollupHandler,
  dayRange,
  logsInsights,
  MAX_ROWS,
  parseRows,
  previousDay,
  QUERY,
  type UsageItem,
} from "../../src/usage/rollup.js";
import { days, render } from "../../scripts/usage-report.js";

const row = (o: Record<string, string>) => Object.entries(o).map(([field, value]) => ({ field, value }));
const R = (team: string, command: string, n: number, extra: Record<string, string> = {}) =>
  row({
    team,
    client: "cli/0.1",
    command,
    skill: "dalmatian-monitor",
    method: "GET",
    route: "/v1/teams/{team}/status",
    status: "200",
    n: String(n),
    ...extra,
  });

describe("usage rollup", () => {
  it("rolls up the previous UTC day", () => {
    assert.equal(previousDay(Date.parse("2026-12-09T00:05:00Z")), "2026-12-08");
    assert.deepEqual(dayRange("2026-12-08"), {
      start: Date.parse("2026-12-08T00:00:00Z") / 1000,
      // StartQuery's end is inclusive: the day's last second, never the next midnight.
      end: Date.parse("2026-12-09T00:00:00Z") / 1000 - 1,
    });
  });

  it("queries only attributed request lines", () => {
    assert.match(QUERY, /filter msg = "request" and ispresent\(team\) and ispresent\(client\)/);
  });

  it("sums each team's requests by command, skill, client and route, and counts successful applies", () => {
    const rows = parseRows([
      R("acme", "status", 3),
      R("acme", "apply", 2, { method: "PUT", route: "/v1/teams/{team}/monitors", status: "200" }),
      R("acme", "apply", 1, { method: "PUT", route: "/v1/teams/{team}/monitors", status: "422", skill: "none" }),
      R("globex", "plan", 4, { client: "mcp", skill: "none" }),
      row({ team: "broken" }),
    ]);
    const items = aggregate("2026-12-08", rows, Date.parse("2026-12-09T00:15:00Z"));
    assert.deepEqual(items[0], {
      pk: "USAGE#2026-12-08",
      sk: "TEAM#acme",
      day: "2026-12-08",
      team: "acme",
      requests: 6,
      applies: 2,
      by_command: { status: 3, apply: 3 },
      by_skill: { "dalmatian-monitor": 5, none: 1 },
      by_client: { "cli/0.1": 6 },
      by_route: { "GET /v1/teams/{team}/status": 3, "PUT /v1/teams/{team}/monitors": 3 },
      computed_at: "2026-12-09T00:15:00.000Z",
    });
    assert.deepEqual([items[1].team, items[1].requests, items[1].by_client], ["globex", 4, { mcp: 4 }]);
    assert.equal(items.length, 2, "an incomplete row is dropped");
  });

  it("writes one item per team for the previous day, or for a day it is asked to backfill", async () => {
    const put: UsageItem[] = [];
    const asked: { start: number; end: number }[] = [];
    const run = createRollupHandler({
      logGroup: "/aws/lambda/lookout-staging-api",
      runQuery: async (q) => (asked.push(q), [R("acme", "status", 1), R("globex", "status", 2)]),
      put: async (i) => void put.push(i),
      logger: silentLogger,
      now: () => Date.parse("2026-12-09T00:15:00Z"),
    });
    assert.deepEqual(await run({}), { day: "2026-12-08", teams: 2, requests: 3 });
    assert.deepEqual(
      put.map((i) => i.sk),
      ["TEAM#acme", "TEAM#globex"],
    );
    await run({ day: "2026-12-01" });
    assert.equal(asked[1].start, Date.parse("2026-12-01T00:00:00Z") / 1000);
    await assert.rejects(run({ day: "yesterday" }), /yyyy-mm-dd/);
  });

  it("fails a day that hit the row limit without writing partial totals", async () => {
    const errors: string[] = [];
    const puts: UsageItem[] = [];
    const logger: Logger = { info: () => {}, error: (m) => void errors.push(m) };
    const run = createRollupHandler({
      logGroup: "g",
      runQuery: async () => Array.from({ length: MAX_ROWS }, () => R("acme", "status", 1)),
      put: async (i) => void puts.push(i),
      logger,
      now: () => 0,
    });
    await assert.rejects(run({ day: "2026-12-08" }), /row query limit; nothing written/);
    assert.deepEqual(errors, ["usage rollup truncated"]);
    assert.equal(puts.length, 0);

    // One row under the limit is a complete result and is written.
    const under = createRollupHandler({
      logGroup: "g",
      runQuery: async () => Array.from({ length: MAX_ROWS - 1 }, () => R("acme", "status", 1)),
      put: async (i) => void puts.push(i),
      logger: silentLogger,
      now: () => 0,
    });
    assert.deepEqual(await under({ day: "2026-12-08" }), { day: "2026-12-08", teams: 1, requests: MAX_ROWS - 1 });
  });

  it("polls the query until it completes, and fails on a failed or slow query", async () => {
    const replies = [
      { queryId: "q1" },
      { status: "Running" },
      { status: "Complete", results: [R("acme", "status", 1)] },
    ];
    const client = { send: async () => replies.shift() as never };
    const rows = await logsInsights(client, async () => {}, 10, 1)({ logGroup: "g", start: 0, end: 1, query: QUERY });
    assert.equal(rows.length, 1);

    const failed = {
      send: async (c: { input: object }) =>
        ("queryString" in c.input ? { queryId: "q" } : { status: "Failed" }) as never,
    };
    await assert.rejects(
      logsInsights(failed, async () => {}, 10, 1)({ logGroup: "g", start: 0, end: 1, query: QUERY }),
      /Failed/,
    );
  });

  it("counts slow calls against the budget and stops a query still running at the deadline", async () => {
    // Each GetQueryResults call takes 40s of wall clock and the sleeps take none: a budget that counted only sleeps
    // would poll forever. With a 100s budget the query is stopped after the third poll.
    let clock = 0;
    const sent: string[] = [];
    const slow = {
      send: async (c: { constructor: { name: string }; input: object }) => {
        sent.push(c.constructor.name);
        if ("queryString" in c.input) {
          return { queryId: "q" } as never;
        } else if (c.constructor.name === "StopQueryCommand") {
          throw new Error("stop refused");
        } else {
          clock += 40_000;
          return { status: "Running" } as never;
        }
      },
    };
    await assert.rejects(
      logsInsights(
        slow,
        async () => {},
        100_000,
        2_000,
        () => clock,
      )({ logGroup: "g", start: 0, end: 1, query: QUERY }),
      /in time/,
    );
    assert.deepEqual(sent, [
      "StartQueryCommand",
      "GetQueryResultsCommand",
      "GetQueryResultsCommand",
      "GetQueryResultsCommand",
      "StopQueryCommand",
    ]);
  });
});

describe("usage report", () => {
  it("lists the days in a range and renders a team-day table", () => {
    assert.deepEqual(days("2026-11-30", "2026-12-02"), ["2026-11-30", "2026-12-01", "2026-12-02"]);
    const [item] = aggregate("2026-12-08", parseRows([R("acme", "status", 3)]), 0);
    assert.match(
      render([item]),
      /^DAY\s+TEAM\s+REQUESTS\s+APPLIES\s+TOP COMMANDS\s+TOP SKILLS\n2026-12-08\s+acme\s+3\s+0\s+status=3\s+dalmatian-monitor=3\n$/,
    );
  });
});
