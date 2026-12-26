# Pattern catalog

Walk every row for every contract. A row applies when the source or ABI shows what the second column names. The event names here are what to look for in the ABI.

Put a pattern's events on one contract into one monitor. Split only where the severity differs or the Notes ask for a second monitor. A privileged setter whose event an earlier row already monitors needs no second monitor. Treasury outflow gets its own monitor whenever it applies.

When the same contract is deployed at several addresses, write one monitor with `addresses` (a list of 2 to 20, each in quotes as `address` is) in place of `address`; it counts as one monitor.

| Pattern | Look for in source | Events | Default | Notes |
| --- | --- | --- | --- | --- |
| Proxy upgrade (UUPS, transparent, beacon) | `UUPSUpgradeable`, `_authorizeUpgrade`, `ERC1967Proxy`, `TransparentUpgradeableProxy`, `ProxyAdmin`, `UpgradeableBeacon`, `BeaconProxy` | `Upgraded`, `AdminChanged`, `BeaconUpgraded` | HIGH | |
| Access control | `AccessControl`, `onlyRole`, `grantRole`, role constants such as `PAUSER_ROLE` | `RoleGranted`, `RoleRevoked`, `RoleAdminChanged` | HIGH | A second monitor at CRITICAL for the default admin role (`role == 0x00…00`). |
| Ownership | `Ownable`, `Ownable2Step`, `onlyOwner`, `transferOwnership` | `OwnershipTransferred`, `OwnershipTransferStarted` | HIGH | CRITICAL when `newOwner` is the zero address. |
| Pause | `Pausable`, `whenNotPaused`, `pause()` | `Paused`, `Unpaused` | HIGH | |
| Mint and burn | `_mint`, `_burn`, public `mint` or `burn` functions | `Transfer` with `from` or `to` the zero address | HIGH | To alert on totals instead, offer a second monitor on `Transfer` with a `rate_limit` or `supply_change` check (see Checks). |
| Privileged setters | Functions behind `onlyOwner`, `onlyRole` or a `msg.sender` check, and the events they `emit` | Each event emitted by a function behind an owner or role modifier | HIGH | Project specific; from the ABI. |
| Timelock | `TimelockController`, `schedule`, `execute`, a timelock address in the deployments | `CallScheduled`, `CallExecuted`, `Cancelled`, `MinDelayChange` | INFO, HIGH for `MinDelayChange` | |
| Price feed dependency | `AggregatorV3Interface`, `latestRoundData`, feed addresses in config | `AnswerUpdated` on the feed | HIGH | With an `oracle_change` check (see Checks). Do not add the event monitor without it: it alerts on every update. |
| Treasury outflow | A treasury or multisig address in config or deployments | `Transfer` with `from` a named treasury and `to` outside its allow list | HIGH | Ask for the treasury address, the addresses it normally pays (its allow list) and any amount threshold; never guess them. Condition under Conditions. |
| Safe signers and settings | A Safe address in config or deployments (`safe`, `multisig`), or an address whose code is a Safe proxy | `AddedOwner`, `RemovedOwner`, `ChangedThreshold`, `EnabledModule`, `DisabledModule`, `ChangedGuard`, `ChangedFallbackHandler`, and `ChangedModuleGuard` on Safe 1.5.0 and later | HIGH | On the Safe's own address. A Safe is a proxy that keeps its singleton address in storage slot 0, not in the EIP-1967 slot: read slot 0 and take the event fragments from that singleton's verified ABI. The version decides whether the parameters are `indexed` (1.3.0 does not index them, 1.4.1 does), so never write these fragments from memory. |
| Privileged function with no event | A function behind `onlyOwner`, `onlyRole` or a `msg.sender` check whose body has no `emit` and that calls no internal function that emits | none; `functions` with the function's fragment | HIGH | Sees direct calls only; say so. Skip view functions and functions an earlier row covers by their event. |
| Keeper or bot calls | Functions meant for a bot: `onlyKeeper`, `onlyBot`, `rebalance`, `harvest`, `poke` | none; `functions` with `transaction: { status: failure, expression: null }` | HIGH | Alerts when the bot's call reverts. Never add `events` to it. Only where `dalmatian schema` offers `failure` with `functions`; otherwise leave it out and say reverted calls are not covered. |
| Approval to a plain account | An ERC-20 token of the project | `Approval` | HIGH | With `check: { type: eoa_approval }`; the monitor carries that one event and nothing else. Offer it; add it only if the user wants it. |
| Burst of activity | Deposit, withdraw or bridge functions and their events | Deposit, withdraw or bridge events | INFO | With a `frequency` check (see Checks). Do not add the event monitor without it: it alerts on every event. |
| Peg | A stablecoin of the project with a DEX pool that has `slot0` and `observe` (Uniswap v3 style), and price feeds for both pool tokens | `Swap` on the pool | HIGH | With a `depeg` check, on the pool's address (see Checks). Ask for the pool, the two feeds and the warn and critical bands; never guess them. |

## Conditions

Write zero values in full:

- Mint: `from == 0x0000000000000000000000000000000000000000`. Burn, when the contract can burn: `to == 0x0000000000000000000000000000000000000000`. Add these monitors in every case.
- Default admin role, on `RoleGranted` and `RoleRevoked`: `role == 0x0000000000000000000000000000000000000000000000000000000000000000`. Keep the HIGH monitor for all role events as well.
- Ownership renounced, on `OwnershipTransferred`: `newOwner == 0x0000000000000000000000000000000000000000`. Keep the HIGH ownership monitor as well.
- Treasury outflow, on each token's `Transfer`: `from == <treasury> AND to != <allowed 1> AND to != <allowed 2>`, one `to !=` term per allowed address, with `AND value >= <threshold>` only when the user gave a threshold. Without an allow list, `from == <treasury>` and the threshold. A transfer to a bridge counts as leaving unless the bridge is on the list.

## Checks

A check makes a monitor alert on activity over time or on a value read from the chain, not on each match. Dalmatian runs every check `dalmatian schema` lists. A monitor carries at most one check, and the check decides the event the monitor watches. Take each check's fields and units from `dalmatian schema`. Ask for every threshold a check needs; without an answer, leave the check out and list it under what is not covered.

- `eoa_approval`: an approval whose spender is a plain account, not a contract. Event: `Approval(owner, spender, value)`.
- `frequency`: more matches than `threshold` within `window_seconds`, such as a burst of withdrawals. Any events; every match counts.
- `rate_limit`: the amount minted or burned (`direction`) within the window goes over `limit`. Event: `Transfer(from, to, amount)`.
- `supply_change`: total supply moves by more than `percent` within the window. Event: `Transfer(from, to, amount)`; supply is read on each mint or burn.
- `oracle_change`: a price feed's answer moves by more than `percent` within the window. Event: `AnswerUpdated(current, roundId, updatedAt)` on the feed.
- `depeg`: the pool's price of token0 in token1 (spot and 30-minute average) leaves `warn_band` or `critical_band`, confirmed by the ratio of the two `feeds`. Wakes on any match, such as the pool's `Swap`, and reads the pool and feeds at most once a minute.
- `balance_below`: a holder's balance of the watched token falls below `min`, such as a treasury running low. Event: `Transfer` on the token, with the expression `from == <holder> OR to == <holder>` or null. Alerts once on the fall and once on recovery, and reads only when the holder's balance moves.
- `reserve_below`: a holder's balance falls below `ratio` of what `reserve_function` on `reserve` returns, such as a vault against `redemptionReserve()`. Same event, expression and alerts as `balance_below`.

## Severity

- HIGH: a privileged change that should be rare and known in advance.
- CRITICAL: only a condition that means something is wrong now.
- INFO: context.
