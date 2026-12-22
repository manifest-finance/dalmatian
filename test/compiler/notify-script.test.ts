// The notify script, run with python3 the way the engine runs it (`python3 -c <script>`, payload on stdin),
// against the raw match payload the spike captured for its first live alert. Signatures are checked
// against AWS's published SigV4 vector and recomputed with the AWS SDK's own signer (@smithy/signature-v4).

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { SignatureV4 } from "@smithy/signature-v4";

import { validateEnvelope } from "../../src/alerts/envelope.js";
import { TRIGGER_TIMEOUT_MS } from "../../src/compiler/compile.js";
import { bundledNotifyScript } from "../../src/compiler/index.js";
import { fixture } from "./helpers.js";

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runScript(stdin: string, env: Record<string, string>, script = bundledNotifyScript()): Promise<Run> {
  return new Promise((resolve) => {
    const child = execFile(
      "python3",
      ["-c", script],
      { env: { PATH: process.env.PATH ?? "", ...env } },
      (error, stdout, stderr) => resolve({ code: error ? ((error.code as number) ?? 1) : 0, stdout, stderr }),
    );
    child.stdin!.end(stdin);
  });
}

/** Runs `code` after the script's definitions (main() not called) with `input` as JSON on stdin; returns its JSON stdout. */
async function evaluate<T>(code: string, input: unknown): Promise<T> {
  const program = `${bundledNotifyScript().replace(/\nif __name__ == "__main__":\n {4}main\(\)\n$/, "\n")}
import json, sys
${code}
`;
  return new Promise((resolve, reject) => {
    const child = execFile(
      "python3",
      ["-c", program],
      { env: { PATH: process.env.PATH ?? "" } },
      (error, stdout, stderr) => (error ? reject(new Error(stderr)) : resolve(JSON.parse(stdout))),
    );
    child.stdin!.end(JSON.stringify(input));
  });
}

/** Evaluates envelopes(payload, now) in the script and returns the result. */
function envelopes(payload: unknown, now: number): Promise<Record<string, unknown>[]> {
  return evaluate(`print(json.dumps(envelopes(json.loads(sys.stdin.read()), now=${now})))`, payload);
}

interface Received {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

/** A local HTTP server recording each request; `reply` gives the response body. */
interface Reply {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
}

async function listen(
  reply: (r: Received) => string | Reply = () => "ok",
  host = "127.0.0.1",
): Promise<{ url: string; got: Received[]; server: Server }> {
  const got: Received[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const r = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body };
      got.push(r);
      const out = reply(r);
      const { status = 200, headers = {}, body: text = "" } = typeof out === "string" ? { body: out } : out;
      res.writeHead(status, headers).end(text);
    });
  });
  await new Promise<void>((r) => server.listen(0, host, r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://${host.includes(":") ? `[${host}]` : host}:${port}`, got, server };
}

/** The data @smithy/signature-v4 hands a hash (its SourceData). */
type Source = string | ArrayBuffer | ArrayBufferView;

function bytes(data: Source): string | Buffer {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

/** SHA-256 / HMAC-SHA256 in the shape @smithy/signature-v4 takes. */
class Sha256 {
  private readonly hash;
  constructor(secret?: Source) {
    this.hash = secret === undefined ? createHash("sha256") : createHmac("sha256", bytes(secret));
  }
  update(data: Source): void {
    this.hash.update(bytes(data));
  }
  async digest(): Promise<Uint8Array> {
    return new Uint8Array(this.hash.digest());
  }
  reset(): void {}
}

interface Creds {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

/** The Authorization header the AWS SDK's signer computes for this request. */
async function sdkAuthorization(
  req: { method: string; url: string; headers: Record<string, string>; body: string },
  creds: Creds,
  region: string,
  signingDate: Date,
): Promise<string> {
  // Split by hand: new URL() would normalize the path and re-encode the query, hiding what the script signed.
  const m = /^(https?:)\/\/([^/?#]+)([^?#]*)(?:\?([^#]*))?$/.exec(req.url);
  assert.ok(m, `bad URL ${req.url}`);
  const [, protocol, host, path, rawQuery = ""] = m;
  const hp = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(host);
  assert.ok(hp, `bad host ${host}`);
  const [, hostname, port] = hp;
  const signer = new SignatureV4({
    service: "execute-api",
    region,
    credentials: creds,
    sha256: Sha256,
    applyChecksum: false,
  });
  const headers: Record<string, string> = { host };
  for (const [k, v] of Object.entries(req.headers)) {
    if (!["authorization", "x-amz-date", "x-amz-security-token"].includes(k.toLowerCase())) headers[k] = v;
  }
  const signed = await signer.sign(
    {
      method: req.method,
      protocol,
      hostname,
      port: port ? Number(port) : undefined,
      path: path || "/",
      query: decodeQuery(rawQuery),
      headers,
      body: req.body,
    },
    { signingDate },
  );
  return signed.headers.authorization;
}

/** A raw query string as the SDK signer takes it: names to decoded values (no form "+" decoding). */
function decodeQuery(raw: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const field of raw.split("&").filter(Boolean)) {
    const i = field.indexOf("=");
    const name = decodeURIComponent(i < 0 ? field : field.slice(0, i));
    const value = i < 0 ? "" : decodeURIComponent(field.slice(i + 1));
    const prior = out[name];
    out[name] = prior === undefined ? value : [...(Array.isArray(prior) ? prior : [prior]), value];
  }
  return out;
}

/** Parses X-Amz-Date (yyyymmddThhmmssZ). */
function amzDate(value: string): Date {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value);
  assert.ok(m, `bad X-Amz-Date ${value}`);
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
}

/** Asserts a request the script sent carries a signature the AWS SDK's signer agrees with. */
async function assertSigned(r: Received, url: string, creds: Creds, region: string): Promise<void> {
  const headers: Record<string, string> = {};
  for (const name of ["content-type"]) headers[name] = String(r.headers[name]);
  if (creds.sessionToken) assert.equal(r.headers["x-amz-security-token"], creds.sessionToken);
  const date = amzDate(String(r.headers["x-amz-date"]));
  const expected = await sdkAuthorization({ method: r.method, url, headers, body: r.body }, creds, region, date);
  assert.equal(r.headers.authorization, expected);
}

const match = () => JSON.parse(fixture("match.json"));
const OCCURRED = Date.parse("2026-12-02T06:28:16Z") / 1000;
const TX = "0x029142e8692319da9051f996967b0570a2b993f39d7ac3444d11e9765d9f6b82";

/**
 * The lookout.alert.v1 envelope for the spike's first live match (match.json). The spike itself
 * delivered the alerting service's alert.v1 shape (fixtures/phase0/alert.json, kept as the capture);
 * the router accepts only lookout.alert.v1, so the event, tx, log index and block carry over and the
 * rest is the schema's own fields.
 */
const expectedAlert = () => ({
  schema: "lookout.alert.v1",
  kind: "alert",
  source: "engine.ethereum-mainnet",
  network: "ethereum_mainnet",
  occurred_at: "2026-12-02T06:28:16Z",
  team_id: "acme",
  monitor: "USDC large transfer",
  tx_hash: TX,
  log_index: 223,
  severity: "HIGH",
  summary: "Transfer(address,address,uint256) on 0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  block_number: 26540634,
  fields: [
    { name: "from", value: "0x08ec0883dec73e786ccf01461e4e543e23a731a7" },
    { name: "to", value: "0xe70c5182e2b5abb776890c40c4e8f0608a2144b8" },
    { name: "value", value: "1100000000000" },
  ],
});

/** Every envelope must pass the router's own validation, which compiles schema/lookout.alert.v1.json. */
function assertValidEnvelopes(out: unknown[]): void {
  for (const e of out) {
    const v = validateEnvelope(e);
    assert.ok(v.ok, `the router would reject this envelope: ${v.ok ? "" : v.errors.join("; ")}`);
  }
}
const REGION = "us-east-1";
const CREDS: Required<Creds> = {
  accessKeyId: "AKIDLOOKOUTTEST",
  secretAccessKey: "lookout/test+secret",
  sessionToken: "lookout-session-token",
};
const ENV_CREDS = {
  AWS_ACCESS_KEY_ID: CREDS.accessKeyId,
  AWS_SECRET_ACCESS_KEY: CREDS.secretAccessKey,
  AWS_SESSION_TOKEN: CREDS.sessionToken,
};

describe("lookout_notify.py", () => {
  it("builds a lookout.alert.v1 envelope for the spike's first live match, log index recovered from raw logs", async () => {
    const out = await envelopes(match(), OCCURRED);
    assert.deepEqual(out, [expectedAlert()]);
    assertValidEnvelopes(out);
  });

  it("sends one envelope without a log index for a function-call match, with the decoded arguments", async () => {
    const payload = match();
    const evm = payload.monitor_match.EVM;
    evm.logs = [];
    evm.matched_on = {
      events: [],
      functions: [{ signature: "sweep(address,uint256)", expression: null }],
      transactions: [],
    };
    evm.matched_on_args = {
      events: null,
      functions: [
        {
          signature: "sweep(address,uint256)",
          hex_signature: "0x6ea056a9",
          args: [
            { name: "token", kind: "address", indexed: false, value: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" },
            { name: "amount", kind: "uint256", indexed: false, value: "42" },
          ],
        },
      ],
    };
    const out = await envelopes(payload, OCCURRED);
    const { log_index: _, summary: __, fields: ___, ...rest } = expectedAlert();
    assert.deepEqual(out, [
      {
        ...rest,
        summary: `call sweep(address,uint256) on ${evm.transaction.to}`,
        fields: [
          { name: "token", value: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" },
          { name: "amount", value: "42" },
        ],
      },
    ]);
    assertValidEnvelopes(out);
  });

  it("sends one envelope for a transaction-only match, naming the sender and the value", async () => {
    const payload = match();
    const evm = payload.monitor_match.EVM;
    evm.logs = [];
    evm.matched_on = { events: [], functions: [], transactions: [{ status: "Any", expression: null }] };
    evm.matched_on_args = { events: null, functions: null };
    evm.transaction.value = "0x10";
    const [env, ...more] = await envelopes(payload, OCCURRED);
    assert.deepEqual(more, []);
    assert.equal("log_index" in env, false);
    assert.equal(env.summary, `transaction to ${evm.transaction.to}`);
    assert.deepEqual(env.fields, [
      { name: "from", value: evm.transaction.from },
      { name: "value", value: "16" },
    ]);
    assertValidEnvelopes([env]);
    // No recipient is a contract creation, so the summary names the sender instead.
    evm.transaction.to = null;
    const [creation] = await envelopes(payload, OCCURRED);
    assert.equal(creation.summary, `contract creation by ${evm.transaction.from}`);
  });

  it("emits only keys the schema declares, so the router's closed object accepts it", async () => {
    const schema = JSON.parse(fixture("../../../schema/lookout.alert.v1.json")) as {
      properties: Record<string, unknown>;
    };
    const [env] = await envelopes(match(), OCCURRED);
    for (const k of Object.keys(env)) assert.ok(k in schema.properties, `${k} is not in lookout.alert.v1`);
  });

  it("accepts the reserved fifth argument, keeps severity as a label, and uses the slug as team_id", async () => {
    const payload = match();
    payload.args = ["team_1", "acme", "USDC large transfer", "INFO", "team_1.ethereum_mainnet.usdc_large_transfer"];
    const [env] = await envelopes(payload, OCCURRED);
    assert.equal(env.severity, "INFO");
    assert.equal(env.team_id, "acme");
    assert.ok(
      !JSON.stringify(env).includes("team_1"),
      "neither the team ID nor the state-key prefix is in the envelope",
    );
    assertValidEnvelopes([env]);
  });

  it("carries the monitor's reason from the sixth argument, and leaves it out when there is none", async () => {
    const payload = match();
    const five = ["team_1", "acme", "USDC large transfer", "INFO", "team_1.ethereum_mainnet.usdc_large_transfer"];
    payload.args = [...five, "Large moves out of the treasury"];
    const [env] = await envelopes(payload, OCCURRED);
    assert.equal(env.reason, "Large moves out of the treasury");
    payload.args = five;
    const [without] = await envelopes(payload, OCCURRED);
    assert.equal("reason" in without, false);
    assertValidEnvelopes([env, without]);
  });

  it("cuts decoded fields to the schema's bounds and drops empty values", async () => {
    const payload = match();
    const event = payload.monitor_match.EVM.matched_on_args.events[0];
    event.args = [
      ...event.args,
      { name: "memo", value: "", kind: "string", indexed: false },
      { name: "blob", value: "x".repeat(5000), kind: "string", indexed: false },
      ...Array.from({ length: 30 }, (_, i) => ({
        name: `extra${i}`,
        value: String(i),
        kind: "string",
        indexed: false,
      })),
    ];
    const [env] = await envelopes(payload, OCCURRED);
    const fields = env.fields as { name: string; value: string }[];
    assert.equal(fields.length, 20);
    assert.ok(!fields.some((f) => f.name === "memo"));
    assert.equal(fields.find((f) => f.name === "blob")?.value.length, 1024);
    assertValidEnvelopes([env]);
  });

  it("leaves out an event with no recoverable log index rather than send an envelope the router rejects", async () => {
    const payload = match();
    payload.monitor_match.EVM.logs = [];
    assert.deepEqual(await envelopes(payload, OCCURRED), []);
    const alerts = await listen();
    try {
      const run = await runScript(JSON.stringify(payload), {
        LOOKOUT_ALERT_URL: `${alerts.url}/internal/alerts`,
        AWS_REGION: REGION,
        ...ENV_CREDS,
      });
      assert.notEqual(run.code, 0);
      assert.match(
        run.stderr,
        /alert not delivered: Transfer\(address,address,uint256\) in 0x[0-9a-f]{64}: no log index/,
      );
      assert.equal(alerts.got.length, 0);
    } finally {
      alerts.server.close();
    }
  });

  for (const [label, logIndex] of [
    ["malformed", "0xzz"],
    ["negative", "-0x1"],
    ["above the schema's 1,000,000", "0xf4241"],
  ] as const) {
    it(`leaves out an event whose log index is ${label}, without raising`, async () => {
      const payload = match();
      payload.monitor_match.EVM.logs[0].logIndex = logIndex;
      assert.deepEqual(await envelopes(payload, OCCURRED), []);
    });
  }

  it("still posts the valid sibling when another event in the match has an invalid log index", async () => {
    const payload = match();
    const evm = payload.monitor_match.EVM;
    // The same Transfer twice in one transaction: the first event pairs with the real log, the
    // second with a copy whose index cannot be parsed.
    evm.matched_on_args.events.push(structuredClone(evm.matched_on_args.events[0]));
    const bad = structuredClone(evm.logs[0]);
    bad.logIndex = "not-an-index";
    evm.logs.push(bad);
    assert.deepEqual(await envelopes(payload, OCCURRED), [expectedAlert()]);
    const alerts = await listen();
    try {
      const run = await runScript(JSON.stringify(payload), {
        LOOKOUT_ALERT_URL: `${alerts.url}/internal/alerts`,
        AWS_REGION: REGION,
        ...ENV_CREDS,
      });
      assert.notEqual(run.code, 0);
      assert.match(
        run.stderr,
        /alert not delivered: Transfer\(address,address,uint256\) in 0x[0-9a-f]{64}: invalid log index 'not-an-index'/,
      );
      assert.equal(alerts.got.length, 1, "the valid event is delivered before the script exits non-zero");
      const posted = JSON.parse(alerts.got[0].body) as Record<string, unknown>;
      assert.equal(posted.log_index, 223);
      assertValidEnvelopes([posted]);
    } finally {
      alerts.server.close();
    }
  });

  it("POSTs each envelope to LOOKOUT_ALERT_URL, SigV4-signed, and prints true", async () => {
    const alerts = await listen();
    try {
      const url = `${alerts.url}/internal/alerts`;
      const run = await runScript(fixture("match.json"), { LOOKOUT_ALERT_URL: url, AWS_REGION: REGION, ...ENV_CREDS });
      assert.equal(run.code, 0, run.stderr);
      assert.equal(run.stdout.trim().split("\n").at(-1), "true");
      assert.equal(alerts.got.length, 1);
      const sent = JSON.parse(alerts.got[0].body) as Record<string, unknown>;
      assertValidEnvelopes([sent]);
      const { occurred_at: _o, ...rest } = sent;
      const { occurred_at: _c, ...expected } = expectedAlert();
      assert.deepEqual(rest, expected);
      await assertSigned(alerts.got[0], url, CREDS, REGION);
    } finally {
      alerts.server.close();
    }
  });

  it("signs with the ECS task role's container credentials", async () => {
    const task = { accessKeyId: "ASIATASKROLE", secretAccessKey: "task-secret", sessionToken: "task-session" };
    const endpoint = await listen(() =>
      JSON.stringify({
        AccessKeyId: task.accessKeyId,
        SecretAccessKey: task.secretAccessKey,
        Token: task.sessionToken,
        Expiration: "2099-01-01T00:00:00Z",
      }),
    );
    const alerts = await listen();
    try {
      const url = `${alerts.url}/internal/alerts`;
      const run = await runScript(fixture("match.json"), {
        LOOKOUT_ALERT_URL: url,
        AWS_REGION: REGION,
        AWS_CONTAINER_CREDENTIALS_FULL_URI: `${endpoint.url}/v2/credentials/abc`,
        AWS_CONTAINER_AUTHORIZATION_TOKEN: "agent-token",
      });
      assert.equal(run.code, 0, run.stderr);
      assert.equal(endpoint.got.length, 1);
      assert.equal(endpoint.got[0].url, "/v2/credentials/abc");
      assert.equal(endpoint.got[0].headers.authorization, "agent-token");
      assert.equal(alerts.got.length, 1);
      await assertSigned(alerts.got[0], url, task, REGION);
    } finally {
      endpoint.server.close();
      alerts.server.close();
    }
  });

  it("matches AWS's published SigV4 vector (get-vanilla)", async () => {
    const auth = await evaluate<string>(
      `print(json.dumps(sign("GET", "https://example.amazonaws.com/", {}, b"", ("AKIDEXAMPLE", "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", None), "us-east-1", "service", now=${Date.parse("2015-08-30T12:36:00Z") / 1000})["Authorization"]))`,
      null,
    );
    assert.equal(
      auth,
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, " +
        "Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    );
  });

  it("signs a generated notify request as the AWS SDK does, for a fixed credential and time", async () => {
    const url = "https://abc123.execute-api.us-east-1.amazonaws.com/internal/alerts";
    const now = Date.parse("2026-12-02T06:28:16Z") / 1000;
    const req = await evaluate<{ method: string; headers: Record<string, string>; body: string }>(
      `env = envelopes(json.loads(sys.stdin.read()), now=${OCCURRED})[0]
r = signed_request(${JSON.stringify(url)}, env, (${JSON.stringify(CREDS.accessKeyId)}, ${JSON.stringify(CREDS.secretAccessKey)}, ${JSON.stringify(CREDS.sessionToken)}), "us-east-1", now=${now})
print(json.dumps({"method": r.get_method(), "headers": dict(r.header_items()), "body": r.data.decode()}))`,
      match(),
    );
    assert.equal(req.method, "POST");
    assert.deepEqual(JSON.parse(req.body), expectedAlert());
    // urllib capitalizes header names (X-amz-date); HTTP header names are case-insensitive.
    const h = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]));
    assert.equal(h["x-amz-date"], "20261202T062816Z");
    assert.equal(h["x-amz-security-token"], CREDS.sessionToken);
    const expected = await sdkAuthorization(
      { method: "POST", url, headers: { "content-type": h["content-type"] }, body: req.body },
      CREDS,
      "us-east-1",
      new Date(now * 1000),
    );
    assert.equal(h.authorization, expected);
    assert.match(
      h.authorization,
      /^AWS4-HMAC-SHA256 Credential=AKIDLOOKOUTTEST\/20261202\/us-east-1\/execute-api\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
    );
  });

  it("takes the signing region from the execute-api host when AWS_REGION is unset", async () => {
    const got = await evaluate<string>(
      `print(json.dumps(region("https://abc123.execute-api.eu-west-2.amazonaws.com/internal/alerts", environ={})))`,
      null,
    );
    assert.equal(got, "eu-west-2");
  });

  it("refuses to send unsigned when there are no AWS credentials", async () => {
    const alerts = await listen();
    try {
      const run = await runScript(fixture("match.json"), {
        LOOKOUT_ALERT_URL: `${alerts.url}/internal/alerts`,
        AWS_REGION: REGION,
      });
      assert.notEqual(run.code, 0);
      assert.match(run.stderr, /not sending unsigned alerts: no AWS credentials/);
      assert.equal(alerts.got.length, 0, "nothing was sent");
      assert.notEqual(run.stdout.trim(), "true");
    } finally {
      alerts.server.close();
    }
  });

  it("refuses to send unsigned when the container credentials endpoint fails", async () => {
    const alerts = await listen();
    try {
      const run = await runScript(fixture("match.json"), {
        LOOKOUT_ALERT_URL: `${alerts.url}/internal/alerts`,
        AWS_REGION: REGION,
        // Nothing listens on port 9 (discard) here, so the credentials request fails.
        AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://127.0.0.1:9/creds",
      });
      assert.notEqual(run.code, 0);
      assert.match(run.stderr, /not sending unsigned alerts: container credentials request failed/);
      assert.equal(alerts.got.length, 0, "nothing was sent");
    } finally {
      alerts.server.close();
    }
  });

  it("refuses a plain-http container credentials URI that is not a container host, without echoing it", async () => {
    const alerts = await listen();
    try {
      const run = await runScript(fixture("match.json"), {
        LOOKOUT_ALERT_URL: `${alerts.url}/internal/alerts`,
        AWS_REGION: REGION,
        AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://user:hunter2@example.com/creds?sig=s3cr3t",
      });
      assert.notEqual(run.code, 0);
      assert.match(run.stderr, /not https or a container host$/m);
      assert.doesNotMatch(run.stderr, /hunter2|s3cr3t|example\.com/);
      assert.equal(alerts.got.length, 0, "nothing was sent");
    } finally {
      alerts.server.close();
    }
  });

  it("signs nontrivial paths and query strings as the AWS SDK does", async () => {
    const now = Date.parse("2026-12-02T06:28:16Z") / 1000;
    const urls = [
      "https://abc123.execute-api.us-east-1.amazonaws.com/stage/./a/../internal//alerts/",
      "https://abc123.execute-api.us-east-1.amazonaws.com/internal/alerts%20x/caf%C3%A9?z=1&%7B=2&b=a+b&b=%41&e=&sp=a%20b",
      "https://abc123.execute-api.us-east-1.amazonaws.com:8443/a/b?x=%2F%3D%26&x=0&A=upper",
      "https://abc123.execute-api.us-east-1.amazonaws.com:443/internal/alerts",
    ];
    for (const url of urls) {
      const auth = await evaluate<string>(
        `print(json.dumps(sign("POST", ${JSON.stringify(url)}, {"Content-Type": "application/json"}, b"{}", (${JSON.stringify(CREDS.accessKeyId)}, ${JSON.stringify(CREDS.secretAccessKey)}, ${JSON.stringify(CREDS.sessionToken)}), "us-east-1", now=${now})["Authorization"]))`,
        null,
      );
      const expected = await sdkAuthorization(
        { method: "POST", url, headers: { "content-type": "application/json" }, body: "{}" },
        CREDS,
        "us-east-1",
        new Date(now * 1000),
      );
      assert.equal(auth, expected, url);
    }
  });

  it("refuses a redirect from the alert endpoint: no replay of the signature, not reported as delivered", async () => {
    const elsewhere = await listen();
    const alerts = await listen(() => ({ status: 302, headers: { location: `${elsewhere.url}/stolen` } }));
    try {
      const run = await runScript(fixture("match.json"), {
        LOOKOUT_ALERT_URL: `${alerts.url}/internal/alerts`,
        AWS_REGION: REGION,
        ...ENV_CREDS,
      });
      assert.notEqual(run.code, 0);
      assert.match(run.stderr, /alert not delivered: alert ingest answered HTTP 302/);
      assert.notEqual(run.stdout.trim(), "true");
      assert.equal(alerts.got.length, 1);
      assert.equal(elsewhere.got.length, 0, "the redirect was not followed");
    } finally {
      alerts.server.close();
      elsewhere.server.close();
    }
  });

  it("fails on an error status from the alert endpoint", async () => {
    const alerts = await listen(() => ({
      status: 403,
      headers: { "x-amzn-ErrorType": "InvalidSignatureException:http://internal.amazon.com/coral/x/" },
      body: '{"message":"The request signature we calculated does not match. AWS_SESSION_TOKEN echo"}',
    }));
    try {
      const run = await runScript(fixture("match.json"), {
        LOOKOUT_ALERT_URL: `${alerts.url}/internal/alerts`,
        AWS_REGION: REGION,
        ...ENV_CREDS,
      });
      assert.notEqual(run.code, 0);
      assert.match(run.stderr, /alert ingest answered HTTP 403 \(InvalidSignatureException\)$/m);
      assert.doesNotMatch(run.stderr, /calculated|echo|coral/, "only the error type is logged, not the body");
      assert.notEqual(run.stdout.trim(), "true");
    } finally {
      alerts.server.close();
    }
  });

  it("logs only the HTTP status when the gateway error type is not one it recognizes", async () => {
    const alerts = await listen(() => ({
      status: 403,
      headers: { "x-amzn-ErrorType": "AKIDLEAKED_wJalrXUtnFEMI-K7MDENG.bPxRfiCYEXAMPLEKEY:extra" },
    }));
    try {
      const run = await runScript(fixture("match.json"), {
        LOOKOUT_ALERT_URL: `${alerts.url}/internal/alerts`,
        AWS_REGION: REGION,
        ...ENV_CREDS,
      });
      assert.notEqual(run.code, 0);
      assert.match(run.stderr, /^alert not delivered: alert ingest answered HTTP 403$/m);
      assert.doesNotMatch(run.stderr, /AKIDLEAKED|wJalrXUtnFEMI|EXAMPLEKEY|extra/);
    } finally {
      alerts.server.close();
    }
  });

  it("refuses a plain-http LOOKOUT_ALERT_URL that is not loopback", async () => {
    const run = await runScript(fixture("match.json"), {
      LOOKOUT_ALERT_URL: "http://abc123.execute-api.us-east-1.amazonaws.com/internal/alerts",
      ...ENV_CREDS,
    });
    assert.notEqual(run.code, 0);
    assert.match(run.stderr, /LOOKOUT_ALERT_URL must be https/);
  });

  it("refuses a redirect from the container credentials endpoint and sends nothing", async () => {
    const elsewhere = await listen();
    const endpoint = await listen(() => ({ status: 307, headers: { location: `${elsewhere.url}/creds` } }));
    const alerts = await listen();
    try {
      const run = await runScript(fixture("match.json"), {
        LOOKOUT_ALERT_URL: `${alerts.url}/internal/alerts`,
        AWS_REGION: REGION,
        AWS_CONTAINER_CREDENTIALS_FULL_URI: `${endpoint.url}/creds`,
        AWS_CONTAINER_AUTHORIZATION_TOKEN: "agent-token",
      });
      assert.notEqual(run.code, 0);
      assert.match(run.stderr, /container credentials request failed: HTTP 307/);
      assert.equal(elsewhere.got.length, 0, "the agent token was not replayed");
      assert.equal(alerts.got.length, 0, "nothing was sent");
    } finally {
      elsewhere.server.close();
      endpoint.server.close();
      alerts.server.close();
    }
  });

  const unusable: [string, string, RegExp][] = [
    ["a non-object document", "[]", /not a JSON object/],
    ["not JSON", "<html>", /not JSON/],
    [
      "no session token",
      JSON.stringify({ AccessKeyId: "A", SecretAccessKey: "S", Expiration: "2099-01-01T00:00:00Z" }),
      /lacks Token/,
    ],
    ["no expiration", JSON.stringify({ AccessKeyId: "A", SecretAccessKey: "S", Token: "T" }), /lacks Expiration/],
    [
      "expired credentials",
      JSON.stringify({ AccessKeyId: "A", SecretAccessKey: "S", Token: "T", Expiration: "2020-01-01T00:00:00Z" }),
      /have expired/,
    ],
  ];
  for (const [name, doc, message] of unusable) {
    it(`refuses ${name} from the container credentials endpoint and sends nothing`, async () => {
      const endpoint = await listen(() => doc);
      const alerts = await listen();
      try {
        const run = await runScript(fixture("match.json"), {
          LOOKOUT_ALERT_URL: `${alerts.url}/internal/alerts`,
          AWS_REGION: REGION,
          AWS_CONTAINER_CREDENTIALS_FULL_URI: `${endpoint.url}/creds`,
        });
        assert.notEqual(run.code, 0);
        assert.match(run.stderr, /not sending unsigned alerts: container credentials/);
        assert.match(run.stderr, message);
        assert.equal(alerts.got.length, 0, "nothing was sent");
      } finally {
        endpoint.server.close();
        alerts.server.close();
      }
    });
  }

  it("accepts only a path on the ECS agent as AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", async () => {
    const got = await evaluate<boolean[]>(
      `print(json.dumps([_relative_uri_allowed(u) for u in ["/v2/credentials/abc", "//evil.example/x", "@evil.example/x", ":8080/x", "evil", "/x\\y"]]))`,
      null,
    );
    assert.deepEqual(got, [true, false, false, false, false, false]);
  });

  it("signs and sends the same Host for an IPv6 loopback authority", async () => {
    const alerts = await listen(() => "ok", "::1");
    try {
      const url = `${alerts.url}/internal/alerts`;
      const run = await runScript(fixture("match.json"), { LOOKOUT_ALERT_URL: url, AWS_REGION: REGION, ...ENV_CREDS });
      assert.equal(run.code, 0, run.stderr);
      assert.equal(alerts.got.length, 1);
      assert.equal(alerts.got[0].headers.host, new URL(alerts.url).host, "brackets and port kept");
      await assertSigned(alerts.got[0], url, CREDS, REGION);
    } finally {
      alerts.server.close();
    }
  });

  it("sends exactly the Host it signs, an explicit default port included", async () => {
    const got = await evaluate<{ host: string | null; auth: string }>(
      `r = signed_request("https://abc123.execute-api.us-east-1.amazonaws.com:443/internal/alerts", {}, ("AK", "SK", None), "us-east-1", now=0)
print(json.dumps({"host": r.get_header("Host"), "auth": r.get_header("Authorization")}))`,
      null,
    );
    assert.equal(got.host, "abc123.execute-api.us-east-1.amazonaws.com:443");
    assert.match(got.auth, /SignedHeaders=content-type;host;x-amz-date,/);
  });

  it("refuses a LOOKOUT_ALERT_URL with user info", async () => {
    const run = await runScript(fixture("match.json"), {
      LOOKOUT_ALERT_URL: "https://user:pw@abc123.execute-api.us-east-1.amazonaws.com/internal/alerts",
      ...ENV_CREDS,
    });
    assert.notEqual(run.code, 0);
    assert.match(run.stderr, /LOOKOUT_ALERT_URL must be https/);
  });

  it("refuses an environment session token a header cannot carry, without echoing it", async () => {
    const alerts = await listen();
    try {
      const run = await runScript(fixture("match.json"), {
        LOOKOUT_ALERT_URL: `${alerts.url}/internal/alerts`,
        AWS_REGION: REGION,
        ...ENV_CREDS,
        AWS_SESSION_TOKEN: "envSECRETtoken\r\nX-Injected: 1",
      });
      assert.notEqual(run.code, 0);
      assert.match(run.stderr, /not sending unsigned alerts: .*characters an AWS credential cannot contain/);
      assert.doesNotMatch(run.stderr, /envSECRETtoken|X-Injected/);
      assert.equal(alerts.got.length, 0, "nothing was sent");
    } finally {
      alerts.server.close();
    }
  });

  it("refuses a container session token a header cannot carry, without echoing it", async () => {
    const endpoint = await listen(() =>
      JSON.stringify({
        AccessKeyId: "ASIATASK",
        SecretAccessKey: "task-secret",
        Token: "taskSECRETtoken\nX-Injected: 1",
        Expiration: "2099-01-01T00:00:00Z",
      }),
    );
    const alerts = await listen();
    try {
      const run = await runScript(fixture("match.json"), {
        LOOKOUT_ALERT_URL: `${alerts.url}/internal/alerts`,
        AWS_REGION: REGION,
        AWS_CONTAINER_CREDENTIALS_FULL_URI: `${endpoint.url}/creds`,
      });
      assert.notEqual(run.code, 0);
      assert.match(run.stderr, /container credentials Token has characters an AWS credential cannot contain/);
      assert.doesNotMatch(run.stderr, /taskSECRETtoken|X-Injected/);
      assert.equal(alerts.got.length, 0, "nothing was sent");
    } finally {
      endpoint.server.close();
      alerts.server.close();
    }
  });

  it("reports a header the transport rejects with fixed text, never the value", async () => {
    const alerts = await listen();
    try {
      const got = await evaluate<string>(
        `try:
    deliver(signed_request(${JSON.stringify(`${alerts.url}/internal/alerts`)}, {}, ("AK", "SK", "rawSECRET\\nX-Injected: 1"), "us-east-1"))
    print(json.dumps("delivered"))
except RuntimeError as e:
    print(json.dumps(str(e)))`,
        null,
      );
      assert.equal(got, "alert request failed (ValueError)");
      assert.equal(alerts.got.length, 0, "nothing was sent");
    } finally {
      alerts.server.close();
    }
  });

  describe("retries", () => {
    /** The script with one of its module constants replaced, so a test need not wait out the real one. */
    const withConstant = (name: string, value: string) => {
      const script = bundledNotifyScript();
      const changed = script.replace(new RegExp(`^${name} = .*$`, "m"), `${name} = ${value}`);
      assert.notEqual(changed, script, `${name} is set in the script`);
      return changed;
    };
    const fast = () => withConstant("_RETRY_WAITS", "(0.01, 0.01, 0.01)");
    const env = (url: string) => ({ LOOKOUT_ALERT_URL: `${url}/internal/alerts`, AWS_REGION: REGION, ...ENV_CREDS });
    /** A match with `n` events, each paired with its own log, at log indexes 223, 224, ... */
    const events = (n: number) => {
      const payload = match();
      const evm = payload.monitor_match.EVM;
      const [event] = evm.matched_on_args.events;
      const [log] = evm.logs;
      evm.matched_on_args.events = Array.from({ length: n }, () => structuredClone(event));
      evm.logs = Array.from({ length: n }, (_, i) => ({ ...structuredClone(log), logIndex: 223 + i }));
      return JSON.stringify(payload);
    };
    const indexes = (got: Received[]) => got.map((r) => (JSON.parse(r.body) as { log_index: number }).log_index);

    for (const status of [429, 500, 503]) {
      it(`sends the same alert again after HTTP ${status}, and succeeds`, async () => {
        const alerts = await listen(() => ({ status: alerts.got.length < 3 ? status : 200 }));
        try {
          const run = await runScript(fixture("match.json"), env(alerts.url), fast());
          assert.equal(run.code, 0, run.stderr);
          assert.equal(run.stdout.trim(), "true");
          assert.equal(alerts.got.length, 3);
          // Byte-identical, so the router's (team, monitor, tx, log index) claim drops any repeat.
          assert.equal(new Set(alerts.got.map((r) => r.body)).size, 1);
        } finally {
          alerts.server.close();
        }
      });
    }

    it("signs each attempt for its own time", async () => {
      const alerts = await listen(() => ({ status: alerts.got.length < 2 ? 503 : 200 }));
      try {
        const run = await runScript(fixture("match.json"), env(alerts.url), withConstant("_RETRY_WAITS", "(2.5,)"));
        assert.equal(run.code, 0, run.stderr);
        assert.equal(alerts.got.length, 2);
        assert.notEqual(alerts.got[0].headers["x-amz-date"], alerts.got[1].headers["x-amz-date"]);
        for (const r of alerts.got) await assertSigned(r, `${alerts.url}/internal/alerts`, CREDS, REGION);
      } finally {
        alerts.server.close();
      }
    });

    it("sends again after the connection drops without an answer", async () => {
      const bodies: string[] = [];
      const server = createServer((req, res) => {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          bodies.push(body);
          if (bodies.length === 1) req.socket.destroy();
          else res.end("ok");
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      try {
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const run = await runScript(fixture("match.json"), env(url), fast());
        assert.equal(run.code, 0, run.stderr);
        assert.equal(bodies.length, 2);
        assert.equal(bodies[0], bodies[1]);
      } finally {
        server.close();
      }
    });

    it("gives up after four attempts and exits non-zero", async () => {
      const alerts = await listen(() => ({ status: 503 }));
      try {
        const run = await runScript(fixture("match.json"), env(alerts.url), fast());
        assert.notEqual(run.code, 0);
        assert.match(run.stderr, /^alert not delivered: alert ingest answered HTTP 503$/m);
        assert.notEqual(run.stdout.trim(), "true");
        assert.equal(alerts.got.length, 4);
      } finally {
        alerts.server.close();
      }
    });

    it("gives up after four attempts when nothing is listening", async () => {
      const run = await runScript(fixture("match.json"), env("http://127.0.0.1:9"), fast());
      assert.notEqual(run.code, 0);
      assert.match(run.stderr, /^alert not delivered: alert ingest unreachable \(ConnectionRefusedError\)$/m);
    });

    it("does not repeat a refusal that sending again cannot cure", async () => {
      for (const status of [302, 400, 403]) {
        const alerts = await listen(() => ({ status }));
        try {
          const run = await runScript(fixture("match.json"), env(alerts.url), fast());
          assert.notEqual(run.code, 0);
          assert.equal(alerts.got.length, 1, `HTTP ${status}`);
        } finally {
          alerts.server.close();
        }
      }
    });

    it("gives every alert a first attempt before any retry, and repeats only the failed one", async () => {
      const alerts = await listen((r) => ({ status: alerts.got.length < 5 && indexes([r])[0] === 223 ? 429 : 200 }));
      try {
        const run = await runScript(events(3), env(alerts.url), fast());
        assert.equal(run.code, 0, run.stderr);
        assert.deepEqual(indexes(alerts.got), [223, 224, 225, 223, 223]);
      } finally {
        alerts.server.close();
      }
    });

    it("still sends the other alerts when one is refused for good", async () => {
      const alerts = await listen((r) => ({ status: indexes([r])[0] === 223 ? 400 : 200 }));
      try {
        const run = await runScript(events(2), env(alerts.url), fast());
        assert.notEqual(run.code, 0);
        assert.match(run.stderr, /^alert not delivered: alert ingest answered HTTP 400$/m);
        assert.deepEqual(indexes(alerts.got), [223, 224]);
      } finally {
        alerts.server.close();
      }
    });

    it("stops itself when the ingest does not answer, and reports every alert left", async () => {
      const server = createServer(() => {}); // accepts the request and never answers
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      try {
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const started = Date.now();
        const run = await runScript(events(2), env(url), withConstant("_RUN_SECONDS", "1"));
        assert.notEqual(run.code, 0);
        assert.ok(Date.now() - started < 4000, "stopped by its own limit, before the 5 s request timeout");
        assert.match(run.stderr, /^notify script stopped after 1s$/m);
        assert.equal(run.stderr.match(/^alert not delivered: out of time before an answer$/gm)?.length, 2);
      } finally {
        server.closeAllConnections();
        server.close();
      }
    });

    it("stops itself at least a second before the engine would kill it", async () => {
      const seconds = await evaluate<number>("print(json.dumps(_RUN_SECONDS))", null);
      assert.ok(seconds * 1000 + 1000 <= TRIGGER_TIMEOUT_MS);
    });
  });

  it("fails without LOOKOUT_ALERT_URL", async () => {
    const run = await runScript(fixture("match.json"), {});
    assert.notEqual(run.code, 0);
    assert.match(run.stderr, /LOOKOUT_ALERT_URL is not set/);
  });
});
