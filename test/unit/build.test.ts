// The deploy artefacts: `npm run build` then infra/scripts/bundles.sh, as the lambda-bundles
// action runs them, must give all eight Lambdas a real bundle (never bundles.sh's throwing
// placeholder) whose index.mjs exports `handler`, matching the deployed handler index.handler
// (infra/modules/lambda-function). With DYNAMODB_ENDPOINT set, the built compiler bundle also
// runs end to end: a team item with no id in, a published snapshot with its notify script out.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { createTables } from "../../src/store/dynamo-tables.js";
import { DynamoStores, documentClient } from "../../src/store/dynamo.js";

const ROOT = resolve(import.meta.dirname, "../..");
const FUNCTIONS = [
  "api",
  "compiler",
  "router",
  "ingest",
  "status-relay",
  "billing-sweeper",
  "signup-sweeper",
  "ops-notify",
  "usage-rollup",
] as const;

describe("Lambda bundles", function () {
  this.timeout(180_000);
  let work: string;
  let collected: string;
  let collectLog: string;

  before(() => {
    work = mkdtempSync(join(tmpdir(), "lookout-build-"));
    execFileSync(join(ROOT, "node_modules/.bin/tsx"), ["scripts/build.ts", "--out", join(work, "dist")], {
      cwd: ROOT,
      stdio: "pipe",
    });
    // bundles.sh reads dist/ and writes infra/.build/bundles/ relative to its working directory.
    collectLog = execFileSync("bash", [join(ROOT, "infra/scripts/bundles.sh")], { cwd: work, encoding: "utf8" });
    collected = join(work, "infra/.build/bundles");
  });
  after(() => rmSync(work, { recursive: true, force: true }));

  it("collects a real bundle for every function, with no placeholder", () => {
    assert.ok(!collectLog.includes("::warning"), collectLog);
    for (const fn of FUNCTIONS) {
      const file = join(collected, fn, "index.mjs");
      assert.ok(existsSync(file), `${fn} has no bundle`);
      assert.ok(statSync(file).size > 100_000, `${fn} bundle is ${statSync(file).size} bytes`);
      assert.ok(!readFileSync(file, "utf8").includes("this is a placeholder deployment"), `${fn} is a placeholder`);
    }
  });

  it("exports handler from each bundle, as index.handler expects", async () => {
    for (const fn of FUNCTIONS) {
      const mod = await import(pathToFileURL(join(collected, fn, "index.mjs")).href);
      assert.equal(typeof mod.handler, "function", `${fn} exports no handler`);
    }
  });

  it("ships the notify script beside the compiler bundle", () => {
    assert.equal(
      readFileSync(join(collected, "compiler/scripts/lookout_notify.py"), "utf8"),
      readFileSync(join(ROOT, "src/compiler/scripts/lookout_notify.py"), "utf8"),
    );
  });

  it("ships the MCP guide, start page and fonts beside the api bundle", () => {
    for (const file of [
      "guide.md",
      "patterns.md",
      "start.md",
      "assets/Newsreader-Light.woff2",
      "assets/Inter-Regular.woff2",
    ]) {
      assert.equal(
        readFileSync(join(collected, "api", file), "utf8"),
        readFileSync(join(ROOT, "src/mcp", file), "utf8"),
      );
    }
  });

  const endpoint = process.env.DYNAMODB_ENDPOINT;
  (endpoint ? it : it.skip)("runs the built compiler on an apply message against DynamoDB Local", async () => {
    const suffix = Math.random().toString(36).slice(2, 8);
    const tables = { teams: `build-teams-${suffix}`, plans: `build-plans-${suffix}`, alerts: `build-alerts-${suffix}` };
    const config = { endpoint, region: "us-east-2", credentials: { accessKeyId: "local", secretAccessKey: "local" } };
    await createTables(new DynamoDBClient(config), tables);
    // putTeam writes the team item as staging holds it: slug, no id.
    const stores = new DynamoStores(documentClient(config), tables);
    await stores.teams.putTeam({ slug: "e2e", name: "E2E", plan: "starter", limit: 10 });
    const applied = await stores.teams.applyMonitors("e2e", 0, [
      {
        name: "e2e USDC transfer 10M",
        network: "ethereum_mainnet",
        address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
        events: ["event Transfer(address indexed from, address indexed to, uint256 value)"],
        expression: "value >= 10000000000000",
        severity: "INFO",
        channels: [],
        enabled: true,
      },
    ]);
    assert.equal(applied.ok, true);

    const snapshots = join(work, "snapshots/ethereum_mainnet");
    const event = {
      Records: [
        {
          messageId: "m1",
          body: JSON.stringify({ schema: "lookout.apply.v1", team: "e2e", revision: 1, network: "ethereum_mainnet" }),
        },
      ],
    };
    const script = `import(${JSON.stringify(pathToFileURL(join(collected, "compiler/index.mjs")).href)})
      .then((m) => m.handler(${JSON.stringify(event)}))
      .then((r) => process.stdout.write("RESULT " + JSON.stringify(r) + "\\n"));`;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        AWS_REGION: "us-east-2",
        AWS_ACCESS_KEY_ID: "local",
        AWS_SECRET_ACCESS_KEY: "local",
        AWS_ENDPOINT_URL_DYNAMODB: endpoint,
        LOOKOUT_TEAMS_TABLE: tables.teams,
        LOOKOUT_SNAPSHOT_DIR: snapshots,
        LOOKOUT_NETWORK: "ethereum_mainnet",
      },
    });
    const result = out.split("\n").find((l) => l.startsWith("RESULT "));
    assert.deepEqual(JSON.parse(result!.slice(7)), { batchItemFailures: [] }, out);
    assert.equal(readFileSync(join(snapshots, "CURRENT"), "utf8").trim(), "v1");
    assert.equal(
      readFileSync(join(snapshots, "v1/triggers/scripts/lookout_notify.py"), "utf8"),
      readFileSync(join(ROOT, "src/compiler/scripts/lookout_notify.py"), "utf8"),
    );
    const trigger = JSON.parse(
      readFileSync(join(snapshots, "v1/triggers/e2e_e2e_usdc_transfer_10m_notify.json"), "utf8"),
    );
    const args = Object.values(trigger as Record<string, { config: { arguments: string[] } }>)[0].config.arguments;
    assert.deepEqual(args.slice(0, 2), ["e2e", "e2e"], "team id falls back to the slug");
  });
});
