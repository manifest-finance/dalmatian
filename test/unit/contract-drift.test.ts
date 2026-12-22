// The bundled contract (src/contract/spec.generated.ts) must match api/openapi.yaml,
// and every documented operation must have a route in the app.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { documentedOperations, spec } from "../../src/contract/openapi.js";
import { startTestServer } from "../support/server.js";

describe("contract", () => {
  it("the generated spec matches api/openapi.yaml (npm run gen:contract)", () => {
    assert.deepEqual(spec, parse(readFileSync("api/openapi.yaml", "utf8")));
  });

  it("every documented operation is routed", async () => {
    const srv = await startTestServer();
    try {
      for (const op of documentedOperations()) {
        const path = op.path.replace("{team}", "acme").replace("{name}", "security");
        const res = await fetch(srv.url + path, { method: op.method });
        const body = await res.text();
        assert.ok(!body.includes("no route"), `${op.method} ${op.path} is not routed`);
      }
    } finally {
      await srv.close();
    }
  });
});
