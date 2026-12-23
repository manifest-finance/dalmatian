# Development

Commands, code layout and test helpers for working on this repository. The settings are in [configuration.md](configuration.md), and how the service works is in [design.md](design.md).

The contract is `api/openapi.yaml`, shared with [dalmatian-skills](https://github.com/manifest-finance/dalmatian-skills), whose mock server implements it too. The mock's contract tests, ported to `test/contract/`, are this service's acceptance suite.

## Commands

| Command                  | What it does                                                                                                                                                                                                                                                    |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm test`               | Mocha over `test/**/*.test.ts`. The DynamoDB tests run only with `DYNAMODB_ENDPOINT`.                                                                                                                                                                           |
| `npm run typecheck`      | `tsc --noEmit`                                                                                                                                                                                                                                                  |
| `npm run lint`           | ESLint, then Prettier in check mode                                                                                                                                                                                                                             |
| `npm run build`          | Bundles the nine Lambdas, each `dist/<dir>/index.mjs` (handler `index.handler`): API `dist/lambda`, compiler `dist/compiler` (with its notify script), router `dist/router`, ingest, status-relay, billing-sweeper, signup-sweeper, ops-notify and usage-rollup |
| `npm run gen:contract`   | Regenerates `src/contract/spec.generated.ts` after `api/openapi.yaml` changes                                                                                                                                                                                   |
| `npm run check:contract` | Fails when the generated contract has drifted from `api/openapi.yaml`                                                                                                                                                                                           |
| `npm start`              | Serves the API on `http://127.0.0.1:48611` over `node:http`, in-memory by default; see [Run the API locally](../README.md#run-the-api-locally)                                                                                                                  |
| `npm run compile-rules`  | Compiles monitors files (`dalmatian.yaml`) into an engine snapshot directory ([Rule compiler](design.md#rule-compiler))                                                                                                                                         |

`npm test` needs no AWS account, network service or credentials. Without `DYNAMODB_ENDPOINT` it skips the DynamoDB tests and reports them as pending. To run them too, start DynamoDB Local in one shell and the tests in another:

```sh
docker run --rm -p 127.0.0.1:8000:8000 amazon/dynamodb-local:3.3.2
DYNAMODB_ENDPOINT=http://127.0.0.1:8000 npm test
```

[CONTRIBUTING.md](../CONTRIBUTING.md) lists every check CI runs.

## Layout

| Path                                             | Contents                                                                                                                                       |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/app.ts`                                     | The routes and their checks, as a transport-free `request -> response` function                                                                |
| `src/http.ts`, `src/local.ts`                    | `node:http` adapter and the local entry point                                                                                                  |
| `src/lambda.ts`                                  | API Gateway HTTP API (payload 2.0) entry point                                                                                                 |
| `src/apply-queue.ts`                             | The compile trigger apply sends to the rule compiler (SQS FIFO, one message per network)                                                       |
| `src/compiler/lambda.ts`, `src/alerts/lambda.ts` | The compiler and router Lambda entry points (apply queue, delivery queue)                                                                      |
| `src/config.ts`                                  | Environment configuration and assembly                                                                                                         |
| `src/domain/monitors.ts`                         | `normalise`, `validate`, `diff`, `listKey`, ported from the mock, plus marked tightenings                                                      |
| `src/domain/requests.ts`                         | Request body schemas (Ajv)                                                                                                                     |
| `src/contract/`                                  | The contract as code, and the response check ported from `mock/contract.ts`                                                                    |
| `src/auth/`                                      | `TokenVerifier`: team tokens, static `LOOKOUT_TOKEN`, and a JWT verifier shaped for WorkOS                                                     |
| `src/store/`                                     | Storage interfaces, the in-memory stores and the DynamoDB stores with their table definitions                                                  |
| `src/secrets/`                                   | `SecretCipher` for channel secrets: `KmsCipher` when deployed, `LocalKeyCipher` locally                                                        |
| `src/billing/`                                   | Paid-plan upgrades: the Stripe client, the upgrade and billing-portal decisions, the subscription sync, and the plan listing (`GET /v1/plans`) |
| `src/public.ts`                                  | What anyone may read without a token: the index, the OpenAPI document and the plans; and which paths send CORS headers                         |
| `src/compiler/`                                  | Rule compiler: monitors to engine snapshot, and the notify script it attaches                                                                  |
| `test/contract/`                                 | The mock's `monitors`, `auth` and `control` tests, ported                                                                                      |
| `test/support/server.ts`                         | Test server: the production app plus test-only seams                                                                                           |
| `test/support/fake-stripe.ts`                    | An in-memory Stripe for the billing tests, with idempotency replay and injected faults; CI never calls Stripe                                  |

Every response is checked against the contract before it is sent; a mismatch is answered `500 internal` and logged.

## Test seams

`test/support/server.ts` builds the production app over the in-memory stores and seeds what the mock seeded: teams `acme` and `globex`, the bearers `test-token` and `other-token`, and the `security` channel. Tests arrange state through its seams (`team()`, `seedMonitors`, `seedAlerts`, `backtest.set`) in place of `mock.state`, and `startTestServer({ seedRoutes: true })` adds the mock's `POST /__mock/seed` for driving the dalmatian-skills scenarios over HTTP. The production handler has no seed route; a test asserts it.
