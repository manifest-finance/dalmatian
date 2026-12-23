# Dalmatian API

Dalmatian watches smart contracts on Ethereum mainnet and sends alerts to Discord, Slack or a webhook. You choose which events, function calls and transactions to watch, usually by letting a coding agent propose them. It only alerts: it never signs a transaction, pauses a contract or blocks anything.

This repository is the service behind it: the API, the compiler that turns monitors into rules for the monitoring engine, the alert router and the AWS infrastructure.

## Do you need this repository?

| You want to                                   | Go to                                                                                                                                                                                                                           |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Get alerts about your contracts               | **The hosted service.** Start at [usedalmatian.com](https://usedalmatian.com). You do not need this repository.                                                                                                                 |
| Use the `dalmatian` command or the skills     | [dalmatian-skills](https://github.com/manifest-finance/dalmatian-skills)                                                                                                                                                        |
| Run the whole service in your own AWS account | **Self-host.** Read [docs/self-hosting.md](docs/self-hosting.md) first: it is possible, but it is not a supported product and needs an AWS account of its own, a sign-in provider, an engine image and an Ethereum RPC endpoint |
| Read or change the code                       | Carry on here                                                                                                                                                                                                                   |

## Quick start

You need Node 22 (see [`.nvmrc`](.nvmrc)), plus `python3` and `bash`, which some tests run.

```sh
npm ci
npm test
```

No AWS account or credentials are needed. The DynamoDB tests are skipped unless you [run DynamoDB Local](docs/development.md#commands).

## Run the API locally

`npm start` serves the API on `http://127.0.0.1:48611` with an in-memory store. It needs a static token, a data key and the two sign-in endpoints it publishes. With a static token nothing calls those endpoints, so placeholders work:

```sh
export LOOKOUT_TOKEN="$(openssl rand -hex 32)"
export LOOKOUT_TOKEN_USER_ID=local-user
export LOOKOUT_TOKEN_EMAIL=local@example.com
export LOOKOUT_SECRET_KEY="$(openssl rand -base64 32)"
export LOOKOUT_OAUTH_DEVICE_AUTHORIZATION_ENDPOINT=https://idp.example.com/device
export LOOKOUT_OAUTH_TOKEN_ENDPOINT=https://idp.example.com/token
npm start
```

In another shell, give the `dalmatian` command the same token (print it in the first shell with `echo "$LOOKOUT_TOKEN"`):

```sh
export DALMATIAN_API_URL=http://127.0.0.1:48611
export DALMATIAN_TOKEN=<the value of LOOKOUT_TOKEN>
dalmatian whoami        # local@example.com, in the team acme
```

`pull`, `plan`, `apply` and `status` work against it. **It never watches a chain or sends an alert**: no engine, compiler or router runs, and everything is lost when it stops. `status` reports an applied monitor as `active` even so.

## Documentation

- [docs/development.md](docs/development.md): commands, code layout and test helpers.
- [docs/configuration.md](docs/configuration.md): every environment variable.
- [docs/design.md](docs/design.md): the rule compiler, MCP server, teams, tokens, DynamoDB design and limits.
- [src/alerts/README.md](src/alerts/README.md): how an alert is delivered.
- [infra/README.md](infra/README.md): the AWS infrastructure.
- [docs/self-hosting.md](docs/self-hosting.md): running the service in your own account.

**About the name Lookout.** Dalmatian was called Lookout until 2026-12-15. Code identifiers keep the old name: the package name, the `LOOKOUT_*` environment variables, the `lookout-<env>-*` resources, the `lookout.*.v1` schemas and the token prefixes. Comments that say `lookout-skills` mean dalmatian-skills, and `lookout-api` means this repository.

## Contributing and security

Issues are welcome; pull requests are not accepted yet. See [CONTRIBUTING.md](CONTRIBUTING.md). Report a vulnerability privately, as [SECURITY.md](SECURITY.md) describes, never in a public issue.

## Licence

Dalmatian is two separate programs with two separate licences:

- **This service** (the API, compiler, alert router and infrastructure) is published under [PolyForm Shield 1.0.0](LICENSE). You may use, change and share it for any purpose except providing a product that competes with it, or with a product the licensor or its affiliates provide using it. The fonts in `src/mcp/assets/` are under the SIL Open Font License 1.1; see [NOTICE](NOTICE).
- **The engine** that reads the chain is a modified [OpenZeppelin Monitor](https://github.com/OpenZeppelin/openzeppelin-monitor), under the [GNU AGPL 3.0](https://github.com/manifest-finance/dalmatian-engine/blob/main/LICENSE). Its source is in [manifest-finance/dalmatian-engine](https://github.com/manifest-finance/dalmatian-engine).

The engine runs as its own process in its own container. It reads rule files this service writes, and alerts come back over HTTPS. Each licence covers its own program only.

Required Notice: Copyright Villcaso Corporation (https://usedalmatian.com)
