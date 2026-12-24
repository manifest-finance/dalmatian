// The command line of the two alert-history scripts where it needs no table: bad arguments, and what a failure prints.
// test/dynamo/alert-retention.test.ts runs them against DynamoDB Local.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

const SCRIPTS = ["backfill-alert-expiry", "seed-last-alerts"];
const TARGET = ["--table", "lookout-x-alerts", "--account", "000000000000", "--region", "us-east-2"];

describe("alert history scripts: the command line", function () {
  this.timeout(30_000);
  let server: Server;
  let requests: number;
  // A DynamoDB that refuses every request and quotes a customer's item in the error, as the real one can.
  beforeEach(async () => {
    requests = 0;
    server = createServer((req, res) => {
      requests++;
      req.resume().on("end", () => {
        res.writeHead(400, { "content-type": "application/x-amz-json-1.0" });
        res.end(
          JSON.stringify({
            __type: "com.amazon.coral.validate#ValidationException",
            message: "The provided key element does not match: secret-team/secret-monitor",
          }),
        );
      });
    });
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  });
  afterEach(() => new Promise((closed) => (server.close(closed), server.closeAllConnections())));

  const command = (script: string, args: string[]) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((done) => {
      const env = {
        ...process.env,
        DYNAMODB_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        AWS_ACCESS_KEY_ID: "local",
        AWS_SECRET_ACCESS_KEY: "local",
        AWS_PROFILE: "",
      };
      execFile(process.execPath, ["--import=tsx", `scripts/${script}.ts`, ...args], { env }, (e, stdout, stderr) =>
        done({ code: e ? Number(e.code) : 0, stdout, stderr }),
      );
    });

  for (const script of SCRIPTS) {
    it(`${script} prints an error's name and never its message`, async () => {
      const r = await command(script, TARGET);
      assert.equal(requests, 1);
      assert.deepEqual(r, {
        code: 1,
        stdout: "",
        stderr: `${script}: ValidationException; nothing further was written, and it is safe to run again\n`,
      });
    });

    it(`${script} answers a mistyped argument with its usage and exit code 2, and sends nothing`, async () => {
      for (const extra of [["--dry-run"], ["--runn"], ["--run=yes"], ["--rate"], ["run"]]) {
        const r = await command(script, [...TARGET, ...extra]);
        assert.deepEqual([r.code, r.stdout], [2, ""], extra[0]);
        assert.match(r.stderr, new RegExp(`^usage: ${script} --table [^\\n]*\\n$`), extra[0]);
      }
      assert.equal(requests, 0);
    });
  }
});
