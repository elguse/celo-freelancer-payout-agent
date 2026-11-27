/**
 * takerProof.ts — the ONE off-chain signature in the Textile flow.
 *
 * WHAT NEEDS SIGNING (exact, re-verified 28 Nov 2026 from
 * docs.textilecredit.com/api/v2/authentication.html — do not sign
 * anything else for the RFQ step):
 *
 *   EIP-712 typed data, primary type `TakerControl`:
 *     domain:  { name: "Textile Taker Control", version: "1",
 *                chainId: <chainId, e.g. 42220> }
 *     types:   TakerControl {
 *                taker:    address,
 *                chainId:  uint256,
 *                nonce:    bytes32,   // 32 fresh random bytes, per challenge
 *                issuedAt: uint256,   // Unix MILLISECONDS (Date.now()), not seconds
 *              }
 *     message: taker    = the wallet the RFQ names (must recover to it),
 *              chainId  = the chain the RFQ names,
 *              nonce    = the fresh 32 random bytes,
 *              issuedAt = Unix ms at signing time; must be within 60 s of
 *                         Textile's clock (5 min for the eip191 variant).
 *
 *   Send as takerProof: { nonce, issuedAt, signature } in the
 *   POST /v2/rfq/request body. One verified proof covers ~12 h of firm
 *   requests for that taker + chain (grant bound to the caller); the
 *   client therefore sends the request UNSIGNED first and signs only on
 *   `401 proof_of_control_required` — see textile.ts.
 *
 *   The signature moves NO funds and approves NOTHING. It is not a
 *   login / SIWE session.
 *
 * HOW THE PARENT SUPPLIES IT (injected dependency — no private key in
 * this repo, ever):
 *   1. Preferred: the parent's wallet tooling signs the challenge the
 *      CLI prints (`payout-agent request-signature`) and hands back a
 *      taker-proof JSON file, passed as --taker-proof <path> (or
 *      TAKER_PROOF_JSON). The CLI then sends that proof verbatim.
 *   2. Or: TAKER_PRIVATE_KEY in the environment (dedicated agent/tester
 *      wallet only) — the CLI signs locally via viem. The key is read
 *      from the environment at runtime and never written to disk.
 *   3. Or: a custom signer object implementing TakerProofSigner
 *      (signTypedData) — see signer.ts.
 *
 * UNCERTAINTY, flagged plainly (NOTES.md §0: no guessing):
 * - The alternative "Textile Proof of Funds" v2 typed data (domain
 *   { name: "Textile Proof of Funds", version: "2" }, type ProofOfFunds
 *   { purpose: string, wallet: address, chainId, nonce, issuedAt },
 *   purpose = "Proves you control this wallet and its funds. Moves no
 *   funds and approves no transfer, trade or allowance.") is accepted
 *   by the same endpoints and is what the Textile app shows users.
 *   This build uses TakerControl v1 (the documented API default); the
 *   Proof-of-Funds variant is implemented in buildProofOfFundsChallenge()
 *   for the parent to use if a human-readable prompt is preferred.
 *   Neither variant has been signed live in this build (no key, no tx).
 */
import { randomBytes } from 'node:crypto';
import { toHex, type Address, type Hex } from 'viem';
import { CELO_CHAIN_ID } from './config.js';

export const TAKER_CONTROL_DOMAIN_NAME = 'Textile Taker Control' as const;
export const TAKER_CONTROL_DOMAIN_VERSION = '1' as const;
export const PROOF_OF_FUNDS_DOMAIN_NAME = 'Textile Proof of Funds' as const;
export const PROOF_OF_FUNDS_DOMAIN_VERSION = '2' as const;
export const PROOF_OF_FUNDS_PURPOSE =
  'Proves you control this wallet and its funds. Moves no funds and approves no transfer, trade or allowance.' as const;

/** Proof window: issuedAt must be within 60 s of Textile's clock. */
export const TAKER_PROOF_VALIDITY_MS = 60_000;

export interface TakerControlChallenge {
  domain: { name: string; version: string; chainId: number };
  types: {
    TakerControl: [
      { name: 'taker'; type: 'address' },
      { name: 'chainId'; type: 'uint256' },
      { name: 'nonce'; type: 'bytes32' },
      { name: 'issuedAt'; type: 'uint256' },
    ];
  };
  primaryType: 'TakerControl';
  message: { taker: Address; chainId: bigint; nonce: Hex; issuedAt: bigint };
}

export interface TakerProof {
  nonce: Hex;
  issuedAt: number;
  signature: Hex;
  scheme?: 'eip191';
  nonceSecret?: Hex;
}

/** Anything that can produce an EIP-712 signature for the taker wallet. */
export interface TakerProofSigner {
  readonly address: Address;
  signTypedData(args: {
    domain: { name: string; version: string; chainId: number };
    types: Record<string, Array<{ name: string; type: string }>>;
    primaryType: string;
    message: Record<string, unknown>;
  }): Promise<Hex>;
}

/** Build a fresh TakerControl challenge for `taker` on `chainId`. */
export function buildTakerControlChallenge(
  taker: Address,
  chainId: number = CELO_CHAIN_ID,
  nowMs: number = Date.now(),
): TakerControlChallenge {
  const nonce = toHex(randomBytes(32));
  return {
    domain: { name: TAKER_CONTROL_DOMAIN_NAME, version: TAKER_CONTROL_DOMAIN_VERSION, chainId },
    types: {
      TakerControl: [
        { name: 'taker', type: 'address' },
        { name: 'chainId', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
        { name: 'issuedAt', type: 'uint256' },
      ],
    },
    primaryType: 'TakerControl',
    message: { taker, chainId: BigInt(chainId), nonce, issuedAt: BigInt(nowMs) },
  };
}

/** The Proof-of-Funds v2 variant (same four fields + fixed purpose sentence). */
export function buildProofOfFundsChallenge(
  wallet: Address,
  chainId: number = CELO_CHAIN_ID,
  nowMs: number = Date.now(),
): {
  domain: { name: string; version: string; chainId: number };
  types: {
    ProofOfFunds: [
      { name: 'purpose'; type: 'string' },
      { name: 'wallet'; type: 'address' },
      { name: 'chainId'; type: 'uint256' },
      { name: 'nonce'; type: 'bytes32' },
      { name: 'issuedAt'; type: 'uint256' },
    ];
  };
  primaryType: 'ProofOfFunds';
  message: { purpose: string; wallet: Address; chainId: bigint; nonce: Hex; issuedAt: bigint };
} {
  return {
    domain: { name: PROOF_OF_FUNDS_DOMAIN_NAME, version: PROOF_OF_FUNDS_DOMAIN_VERSION, chainId },
    types: {
      ProofOfFunds: [
        { name: 'purpose', type: 'string' },
        { name: 'wallet', type: 'address' },
        { name: 'chainId', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
        { name: 'issuedAt', type: 'uint256' },
      ],
    },
    primaryType: 'ProofOfFunds',
    message: {
      purpose: PROOF_OF_FUNDS_PURPOSE,
      wallet,
      chainId: BigInt(chainId),
      nonce: toHex(randomBytes(32)),
      issuedAt: BigInt(nowMs),
    },
  };
}

/** Sign a fresh TakerControl challenge with an injected signer. */
export async function signTakerControl(
  signer: TakerProofSigner,
  chainId: number = CELO_CHAIN_ID,
): Promise<TakerProof> {
  const challenge = buildTakerControlChallenge(signer.address, chainId);
  const signature = await signer.signTypedData({
    domain: challenge.domain,
    types: challenge.types,
    primaryType: challenge.primaryType,
    message: challenge.message as unknown as Record<string, unknown>,
  });
  return {
    nonce: challenge.message.nonce,
    issuedAt: Number(challenge.message.issuedAt),
    signature,
  };
}

/** Validate a taker-proof object received from outside (file / parent tooling). */
export function parseTakerProof(raw: unknown): TakerProof {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('Taker proof must be a JSON object { nonce, issuedAt, signature }.');
  }
  const p = raw as Record<string, unknown>;
  if (typeof p.nonce !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(p.nonce)) {
    throw new Error('Taker proof nonce must be a 0x-prefixed 32-byte hex string.');
  }
  if (typeof p.issuedAt !== 'number' || !Number.isInteger(p.issuedAt)) {
    throw new Error('Taker proof issuedAt must be an integer (Unix milliseconds).');
  }
  if (typeof p.signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(p.signature)) {
    throw new Error('Taker proof signature must be a 0x-prefixed 65-byte hex string.');
  }
  const ageMs = Date.now() - p.issuedAt;
  if (Math.abs(ageMs) > TAKER_PROOF_VALIDITY_MS) {
    throw new Error(
      `Taker proof issuedAt is ${Math.round(ageMs / 1000)}s old — it must be within ` +
        `60 s of Textile's clock. Re-sign a fresh challenge.`,
    );
  }
  return {
    nonce: p.nonce as Hex,
    issuedAt: p.issuedAt,
    signature: p.signature as Hex,
    ...(p.scheme === 'eip191' ? { scheme: 'eip191' as const } : {}),
  };
}
