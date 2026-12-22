#!/usr/bin/env python3
"""Dalmatian eoa_approval filter, attached by the rule compiler (src/compiler) as the trigger condition of every
monitor with `check: { type: eoa_approval }`. 

Reads the MonitorMatch JSON on stdin. The engine puts every matching log of the transaction in one match, so
each matched Approval is checked: eth_getCode(spender) at the matched block. Prints "false" (allow → alert)
iff some Approval has value > 0 AND a spender that is an EOA (code == "0x"); otherwise prints "true"
(filter out). Stdlib only.

Per OZ filter-script semantics: only the LAST printed line is evaluated;
"true" = filter the match out, "false" = let it through to the trigger.

The spender and the amount are read by name (`spender`, and `value` or `amount`); the control plane and the
compiler admit an eoa_approval monitor only on an Approval event declared with those names. ETH_RPC_URL is the
engine's own RPC secret, inherited from the engine process. When the code cannot be read (no ETH_RPC_URL, an RPC
error) the script exits non-zero, and the engine treats a failed trigger condition as not filtering: the match
goes through and the team gets the alert rather than losing it.
"""
import json
import os
import sys
import urllib.request

ZERO_CODE = "0x"


def _get_code(rpc_url, address, block_tag):
    payload = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "eth_getCode",
                          "params": [address, block_tag]}).encode()
    req = urllib.request.Request(rpc_url, data=payload,
                                 headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=10) as r:
        body = json.loads(r.read())
    if body.get("error"):
        raise RuntimeError(f"RPC error: {body['error']}")
    return body.get("result") or ZERO_CODE


def _spenders(data):
    """The spenders of the matched Approvals with a non-zero amount, in log order, and the match's block."""
    evm = data["monitor_match"]["EVM"]
    events = (evm.get("matched_on_args") or {}).get("events") or []
    spenders = []
    for event in events:
        args = {a.get("name"): a.get("value") for a in (event.get("args") or [])}
        spender = (args.get("spender") or "").lower()
        raw_amount = args.get("value")
        if raw_amount is None:
            raw_amount = args.get("amount")
        try:
            value = int(raw_amount or "0")
        except (ValueError, TypeError):
            value = 0
        if spender and value > 0 and spender not in spenders:
            spenders.append(spender)
    block = evm.get("transaction", {}).get("blockNumber") or "latest"
    return spenders, block


def main():
    spenders, block = _spenders(json.load(sys.stdin))
    if not spenders:
        print("true")
        return 0

    rpc_url = os.environ.get("ETH_RPC_URL")
    if not rpc_url:
        sys.stderr.write("missing ETH_RPC_URL\n")
        return 1  # non-zero: the engine lets the match through

    for spender in spenders:
        try:
            code = _get_code(rpc_url, spender, block)
        except Exception as e:  # noqa: BLE001
            sys.stderr.write(f"eth_getCode failed: {e}\n")
            return 1  # non-zero: the engine lets the match through
        if code == ZERO_CODE:
            print("false")
            return 0
    print("true")
    return 0


if __name__ == "__main__":
    sys.exit(main())
