# Contributing

Thanks for looking at Dalmatian's API. For the `dalmatian` command, the agent skills or the mock server, go to [dalmatian-skills](https://github.com/manifest-finance/dalmatian-skills) instead. Report a vulnerability as [SECURITY.md](SECURITY.md) describes, never in an issue.

## What we accept

**We are not accepting pull requests yet.** Issues are welcome: open one to report a bug, ask a question or suggest a change. Say what you did, what you expected and what happened, and leave out secrets and real webhook URLs.

The code is source available under [PolyForm Shield 1.0.0](LICENSE).

## Setup

You need Node 22 (see [`.nvmrc`](.nvmrc)) with npm, plus `python3` and `bash`, which some tests run. Docker is needed only for the DynamoDB tests. No AWS, WorkOS or Stripe account is needed.

```sh
npm ci
```

The [README](README.md#run-the-api-locally) shows how to run the API locally.

## Checks

If you change the code for your own use, these are the checks CI runs:

```sh
npm run typecheck
npm run lint                # ESLint, then Prettier in check mode; npm run fmt fixes both
npm run check:contract      # the generated contract matches api/openapi.yaml
npm run check:alert-types   # the generated alert types match schema/
npm test
npm run build
```

CI also runs the DynamoDB tests, which `npm test` skips unless `DYNAMODB_ENDPOINT` is set. Run them when you change `src/store/` or anything that depends on it; [docs/development.md](docs/development.md#commands) has the commands.

If you change `infra/`, run its offline checks too. They need [OpenTofu](https://opentofu.org) 1.11 or later and no AWS access, but `tofu init` downloads the providers:

```sh
cd infra
tofu fmt -check -recursive
tofu init -backend=false
tofu validate
tofu test
```

## Files that are generated or copied

- `api/openapi.yaml` is a copy of the contract in dalmatian-skills. After it changes here, run `npm run gen:contract`.
- `src/contract/spec.generated.ts` and `src/alerts/generated/` are generated. Run `npm run gen:contract` or `npm run gen:alert-types` instead of editing them.
- `src/mcp/patterns.md` is a byte-for-byte copy of `skills/dalmatian-monitor/patterns.md` in dalmatian-skills.

## Deploys

Nothing in this repository deploys. Its workflows only run checks, with no cloud credentials or secrets.
