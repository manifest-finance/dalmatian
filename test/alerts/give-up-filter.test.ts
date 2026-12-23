// The delivery-gave-up alarm's metric filter (infra/alarms.tf), read from the file and evaluated here
// against the lines in give-up-lines.json. CloudWatch's own evaluator gives the same verdicts: run the
// pattern and those lines through `aws logs test-metric-filter` after changing either.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Logger } from "../../src/log.js";
import { DISCORD_A, alert, harness, json, sqsEvent } from "./support.js";

type Line = Record<string, unknown>;

const tf = readFileSync("infra/alarms.tf", "utf8");
const block = tf.slice(tf.indexOf('"aws_cloudwatch_log_metric_filter" "delivery_gave_up"'));
const pattern = JSON.parse(/^ *pattern *= (".*")$/m.exec(block)![1]) as string;

/** Evaluates the subset the pattern uses: = and != on strings with `*`, &&, || and parentheses. */
function matches(line: Line): boolean {
  const js = pattern.replace(/\$\.(\w+) (!?=) "([^"]*)"/g, (_, field: string, op: string, want: string) => {
    const value = line[field];
    const re = new RegExp(`^${want.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
    return String(typeof value === "string" && re.test(value) === (op === "="));
  });
  const expr = js.replace(/^\{|\}$/g, "");
  assert.match(expr, /^(true|false|&&|\|\||[() ])+$/, "the pattern uses only what this test evaluates");
  return new Function(`return ${expr}`)() as boolean;
}

describe("delivery-gave-up metric filter", () => {
  const cases = JSON.parse(readFileSync("test/alerts/give-up-lines.json", "utf8")) as { alarms: boolean; line: Line }[];
  for (const { alarms, line } of cases) {
    const what = [line.type, line.reason, line.error ?? line.last_error].filter(Boolean).join(", ");
    it(`${alarms ? "alarms on" : "ignores"} ${String(line.msg)}: ${what}`, () => assert.equal(matches(line), alarms));
  }

  // The router's own lines, so the fixtures cannot drift from what it writes.
  for (const [status, code, alarms] of [
    [400, 50035, true],
    [401, 40001, false],
    [403, 40005, false],
    [404, 10015, false],
  ] as const) {
    it(`${alarms ? "alarms" : "stays quiet"} when Discord answers ${status} with code ${code}`, async () => {
      const lines: Line[] = [];
      const push = (msg: string, fields?: object) => void lines.push({ msg, ...fields });
      const logger: Logger = { info: push, error: push };
      const teams = {
        acme: {
          channels: { ops: { type: "discord" as const, url: DISCORD_A } },
          monitors: { "big-transfer": ["ops"] },
        },
      };
      const h = await harness({ teams, logger });
      h.http.route(DISCORD_A, () => json(status, { code }));
      await h.router(sqsEvent(alert()));
      const dead = lines.filter((l) => l.msg === "delivery dead-lettered");
      assert.deepEqual(
        dead.map((l) => l.error),
        [`discord POST ${status} code ${code}`],
      );
      assert.equal(lines.some(matches), alarms);
    });
  }
});
