Stripe webhook fixtures for test/billing/webhook.test.ts and test/billing/signature.test.ts.

- `events/*.json`: event payloads trimmed from the shapes Stripe documents for each type, with the ids the tests
  arrange in the fake Stripe (team `acme`, attempt `upg_0123456789abcdef01234567`). The tests sign each one with the
  test secret at send time; `api_version` is the one pinned in src/billing/stripe.ts.
- `signed-event.json`: one payload whose bytes are signed below, computed with openssl rather than the code under
  test, so the scheme itself is checked (HMAC-SHA256 over `<t>.<raw body>`, hex):

      printf '%s' "1765130400." | cat - signed-event.json \
        | openssl dgst -sha256 -hmac whsec_fixture_secret_do_not_use -hex
      => c94940db09467a8c68d4dc73502257364026ccf6bc4a45e9c29eb9a5e43873a7

  The file has no trailing newline and must stay byte for byte as it is (test/fixtures/ is outside prettier).
