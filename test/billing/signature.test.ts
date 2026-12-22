// Stripe-Signature verification: HMAC-SHA256 over "<t>.<raw body>", every v1 compared, 300 s of
// tolerance. The first case checks the scheme itself against a vector computed with openssl (test/fixtures/stripe).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripeSignatureHeader, verifyStripeSignature } from "../../src/billing/signature.js";

const FIXTURE = readFileSync("test/fixtures/stripe/signed-event.json");
const FIXTURE_SECRET = "whsec_fixture_secret_do_not_use";
const FIXTURE_T = 1765130400;
const FIXTURE_V1 = "c94940db09467a8c68d4dc73502257364026ccf6bc4a45e9c29eb9a5e43873a7";
const FIXTURE_HEADER = `t=${FIXTURE_T},v1=${FIXTURE_V1}`;

describe("stripe signature", () => {
  it("accepts the openssl-computed fixture signature over the exact bytes", () => {
    assert.deepEqual(verifyStripeSignature(FIXTURE, FIXTURE_HEADER, FIXTURE_SECRET, FIXTURE_T + 10), {
      ok: true,
      timestamp: FIXTURE_T,
    });
    // The test helper produces the same header as openssl.
    assert.equal(stripeSignatureHeader(FIXTURE, FIXTURE_SECRET, FIXTURE_T), FIXTURE_HEADER);
  });

  it("refuses a body changed by one byte, or re-serialised", () => {
    const tampered = Buffer.from(FIXTURE);
    tampered[tampered.indexOf("acme")] = "b".charCodeAt(0);
    assert.deepEqual(verifyStripeSignature(tampered, FIXTURE_HEADER, FIXTURE_SECRET, FIXTURE_T), {
      ok: false,
      reason: "mismatch",
    });
    // A parse and stringify (what a framework's JSON body parser would hand on) is not the signed body.
    const reparsed = Buffer.from(JSON.stringify(JSON.parse(FIXTURE.toString("utf8"))));
    assert.equal(verifyStripeSignature(reparsed, FIXTURE_HEADER, FIXTURE_SECRET, FIXTURE_T).ok, false);
  });

  it("refuses a tampered signature, a wrong secret and a signature for another timestamp", () => {
    const flipped = FIXTURE_V1.slice(0, -1) + (FIXTURE_V1.endsWith("3") ? "4" : "3");
    assert.deepEqual(verifyStripeSignature(FIXTURE, `t=${FIXTURE_T},v1=${flipped}`, FIXTURE_SECRET, FIXTURE_T), {
      ok: false,
      reason: "mismatch",
    });
    assert.equal(verifyStripeSignature(FIXTURE, FIXTURE_HEADER, "whsec_other", FIXTURE_T).ok, false);
    // The timestamp is signed: moving it to look fresh breaks the signature.
    assert.deepEqual(verifyStripeSignature(FIXTURE, `t=${FIXTURE_T + 1},v1=${FIXTURE_V1}`, FIXTURE_SECRET, FIXTURE_T), {
      ok: false,
      reason: "mismatch",
    });
  });

  it("refuses a replay outside the 300 s tolerance, in either direction", () => {
    assert.equal(verifyStripeSignature(FIXTURE, FIXTURE_HEADER, FIXTURE_SECRET, FIXTURE_T + 300).ok, true);
    assert.deepEqual(verifyStripeSignature(FIXTURE, FIXTURE_HEADER, FIXTURE_SECRET, FIXTURE_T + 301), {
      ok: false,
      reason: "stale_timestamp",
    });
    assert.deepEqual(verifyStripeSignature(FIXTURE, FIXTURE_HEADER, FIXTURE_SECRET, FIXTURE_T - 301), {
      ok: false,
      reason: "stale_timestamp",
    });
  });

  it("accepts any matching v1 among several (a secret being rolled) and ignores v0", () => {
    const other = "0".repeat(64);
    const header = `t=${FIXTURE_T},v1=${other},v0=${FIXTURE_V1},v1=${FIXTURE_V1}`;
    assert.equal(verifyStripeSignature(FIXTURE, header, FIXTURE_SECRET, FIXTURE_T).ok, true);
    assert.deepEqual(verifyStripeSignature(FIXTURE, `t=${FIXTURE_T},v0=${FIXTURE_V1}`, FIXTURE_SECRET, FIXTURE_T), {
      ok: false,
      reason: "no_v1",
    });
  });

  it("refuses a missing or malformed header", () => {
    const check = (h: string | undefined) => verifyStripeSignature(FIXTURE, h, FIXTURE_SECRET, FIXTURE_T);
    assert.deepEqual(check(undefined), { ok: false, reason: "missing_header" });
    assert.deepEqual(check(""), { ok: false, reason: "missing_header" });
    assert.deepEqual(check(`v1=${FIXTURE_V1}`), { ok: false, reason: "malformed_header" });
    assert.deepEqual(check(`t=abc,v1=${FIXTURE_V1}`), { ok: false, reason: "malformed_header" });
    assert.deepEqual(check(`t=1,t=2,v1=${FIXTURE_V1}`), { ok: false, reason: "malformed_header" });
    assert.deepEqual(check(`garbage`), { ok: false, reason: "malformed_header" });
    assert.deepEqual(check(`t=${FIXTURE_T},v1=nothex`), { ok: false, reason: "mismatch" });
  });
});
