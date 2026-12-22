# Engine

The engine has its own repository: https://github.com/manifest-finance/dalmatian-engine. `infra/engine.tf` runs one on ECS Fargate from an image you push to the
environment's ECR repository (the output `engine_ecr_repository_url`) and name in `engine_image_ref`.

## What the engine must do

The rules, triggers and match format are those of
[OpenZeppelin Monitor](https://github.com/OpenZeppelin/openzeppelin-monitor), 1.7.0 or later. The service also
needs two things a stock build may not have:

- **Reload rules without a restart.** The engine polls `MONITOR_RELOAD_DIR` for the snapshots the compiler
  publishes (`<dir>/<version>/monitors/`, `triggers/` and `<dir>/CURRENT`, which names the active version) and
  switches to a new version between blocks.
- **Write a status file.** The engine writes `MONITOR_STATUS_FILE`, which the status relay copies into the teams
  table. `src/engine/` has the parser, and its tests show the format.

`infra/engine.tf` lists every environment variable and mount it is given. OpenZeppelin Monitor is under
AGPL-3.0: check what that asks of you before you run a modified build as a service.

## Boot config

`boot-config/` goes into the image as `/app/config`. An engine that fixes its watched networks at boot, from the
networks that have an active monitor, needs one before the first reload:

- `networks/ethereum_mainnet.json`: the network. The RPC URL comes from `ETH_RPC_URL`, which the task definition
  injects from SSM.
- `monitors/lookout_boot_placeholder.json`: one active monitor that can never match. It lists no addresses, so it
  sends nothing. It exists only so that the network is watched and reloading starts.
- `triggers/`: empty, because the engine requires the directory.
