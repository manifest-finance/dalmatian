// The 4-byte selector of a view function with no arguments, which the notify script calls for reserve_below. It is
// computed here because the script runs on the standard library alone, which has no Keccak-256.

import { keccak_256 } from "@noble/hashes/sha3";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";

/** A function signature with no arguments, such as "redemptionReserve()". */
export const RESERVE_FUNCTION = /^[A-Za-z_$][A-Za-z0-9_$]*\(\)$/;

export function selector(signature: string): string {
  return `0x${bytesToHex(keccak_256(utf8ToBytes(signature))).slice(0, 8)}`;
}
