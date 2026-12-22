// The /v1/schema document, as the mock serves it. `networks` lists the chains the
// engine runs; it is configuration (LOOKOUT_NETWORKS), defaulting to the mock's.
import type { ChannelType } from "./types.js";

export const CHANNEL_TYPES: ChannelType[] = ["discord", "slack", "webhook"];
export const DEFAULT_NETWORKS = ["ethereum_mainnet"];

export function schemaDocument(networks: string[]) {
  return {
    version: 1 as const,
    fields: {
      name: "unique monitor name",
      network: "network to watch; see the networks below",
      address: "contract address to watch; set exactly one of address and addresses",
      addresses: "2 to 20 contract addresses that share the same events and functions; counts as one monitor",
      events:
        'list of event signatures, such as "event Upgraded(address indexed implementation)"; set at least one of events, functions and transaction',
      functions:
        'list of function signatures, such as "function sweep(address token, address to, uint256 amount)"; matches only a transaction sent straight to the address, never the same call made through a Safe, timelock, router or multicall',
      transaction:
        'optional { status, expression }; status is "any" (the only status available with functions or on its own: reverted transactions match too), or "success" with events only; expression is a condition over value, from, to, hash, gas_price, gas_limit, nonce and input, or null',
      expression:
        'optional condition over the parameter names of the listed events and functions, such as "from == 0x0000000000000000000000000000000000000000", or null to match every one',
      check:
        "optional check over time; see the checks below. rate_limit and supply_change need the monitor's one event to be Transfer(from, to, amount), oracle_change AnswerUpdated(current, roundId, updatedAt), eoa_approval Approval(owner, spender, value). balance_below and reserve_below need Transfer too, on one address (the token), with the expression \"from == <holder> OR to == <holder>\" (or null, and no other) so only the holder's transfers are matched; each alerts once when the balance falls below the line and once when it recovers, and reads only when the holder's balance moves. depeg wakes on any match, such as the pool's Swap, and reads the pool and feeds at most once a minute",
      severity: "INFO, HIGH or CRITICAL",
      channels: "names of the channels that receive alerts",
      enabled: "true to run the monitor, false to pause it",
      reason:
        "optional; why the monitor exists, in one line of up to 300 characters. Every alert from the monitor shows it",
    },
    networks,
    severities: ["INFO", "HIGH", "CRITICAL"],
    channel_types: CHANNEL_TYPES,
    checks: {
      frequency: {
        window_seconds: "integer, seconds, at most 604800 (7 days)",
        threshold: "integer, alerts when more matches than this fall within the window",
      },
      rate_limit: {
        direction: "mint or burn",
        limit: "decimal string, whole token units summed over the window",
        decimals: "integer, token decimals",
        window_seconds: "integer, seconds, at most 604800 (7 days)",
      },
      supply_change: {
        percent: "fraction, 0.05 is 5 percent",
        window_seconds: "integer, seconds, at most 604800 (7 days)",
        decimals: "integer, token decimals",
      },
      oracle_change: {
        percent: "fraction, 0.05 is 5 percent",
        window_seconds: "integer, seconds, at most 604800 (7 days)",
        decimals: "integer, feed decimals",
      },
      depeg: {
        pool: "pool address",
        token0_decimals: "integer, token decimals",
        token1_decimals: "integer, token decimals",
        warn_band: "[low, high], price of token0 in token1",
        critical_band: "[low, high], price of token0 in token1",
        feeds: "[feed0, feed1], oracle feed addresses",
      },
      balance_below: {
        holder: "address whose balance of the watched token is read, such as a treasury or vault",
        decimals: "integer, token decimals",
        min: "decimal string, whole token units; alerts when the balance falls below it",
      },
      reserve_below: {
        holder: "address whose balance of the watched token is read, such as a vault",
        decimals: "integer, token decimals",
        reserve: "address of the contract that states what the holder must cover",
        reserve_function:
          'view function on it with no arguments that returns one uint256, such as "redemptionReserve()"',
        reserve_decimals: "integer, decimals of the number it returns",
        ratio: "fraction of that number the balance must cover; 1 is all of it, 0.2 is 20 percent",
      },
      eoa_approval: {},
    },
  };
}
