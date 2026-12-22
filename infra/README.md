# Lookout infrastructure

OpenTofu for one Lookout environment (`staging` or `prod`) in an AWS account of its own. Nothing in
this repository deploys it; [`docs/self-hosting.md`](../docs/self-hosting.md) has the steps to apply it yourself.

| File             | What                                                                                |
| ---------------- | ----------------------------------------------------------------------------------- |
| `dynamodb.tf`    | teams, plans (TTL), alerts (history) and deliveries (router dedupe/progress) tables |
| `queues.tf`      | apply queue (FIFO) and delivery queue, each with a DLQ                              |
| `bus.tf`         | alert bus and the rule that feeds the delivery queue                                |
| `lambda.tf`      | API, rule compiler, router and alert ingest Lambdas from esbuild bundles            |
| `api_gateway.tf` | HTTP API for the control plane, plus the IAM-authorized alert ingest route          |
| `engine.tf`      | shared engine on ECS Fargate, EFS (block state, reload snapshots, status), ECR      |
| `status.tf`      | engine status relay: the engine's status file into the teams table, every minute    |
| `network.tf`     | VPC with public subnets, DynamoDB gateway endpoint, security groups                 |
| `kms.tf`         | looks up the admin-owned secret keys and parameters (`account/secrets.tf`)          |
| `alarms.tf`      | DLQ depth, Lambda errors, engine task count, to the ops topic                       |
| `account/`       | CI roles and the workload permissions boundary; applied by an administrator         |
| `environments/`  | non-secret per-environment settings                                                 |
| `tests/`         | offline `tofu test` with mocked providers                                           |

Account ID, region, state bucket and state key are passed on the command line,
never taken from committed files.

## Checks (offline, no AWS access)

```bash
cd infra
tofu fmt -check -recursive
tofu init -backend=false
tofu validate
tofu test
```

## Lambda bundles

`scripts/bundles.sh`, run from the repository root after `npm run build`, collects
`dist/lambda` (API), `dist/compiler`, `dist/router`, `dist/ingest`, `dist/status-relay`,
`dist/billing-sweeper`, `dist/signup-sweeper` and `dist/ops-notify` into
`infra/.build/bundles/`. A
bundle that does not exist yet is replaced by a placeholder that throws, with a warning.
