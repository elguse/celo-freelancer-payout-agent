import { describe, expect, it } from 'vitest';
import { recoverTypedDataAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  buildProofOfFundsChallenge,
  buildTakerControlChallenge,
  parseTakerProof,
  signTakerControl,
} from '../src/takerProof.js';

// Throwaway test key ONLY — never a real wallet.
const TEST_KEY = '0x0000000000000000000000000000000000000000000000000000000000000001' as Hex;
const account = privateKeyToAccount(TEST_KEY);

describe('TakerControl EIP-712 challenge', () => {
  it('has the exact documented domain / types / message fields', () => {
    const c = buildTakerControlChallenge(account.address, 42220, 1756400000000);
    expect(c.domain).toEqual({ name: 'Textile Taker Control', version: '1', chainId: 42220 });
    expect(c.primaryType).toBe('TakerControl');
    expect(c.types.TakerControl).toEqual([
      { name: 'taker', type: 'address' },
      { name: 'chainId', type: 'uint256' },
      { name: 'nonce', type: 'bytes32' },
      { name: 'issuedAt', type: 'uint256' },
    ]);
    expect(c.message.taker).toBe(account.address);
    expect(c.message.chainId).toBe(42220n);
    expect(c.message.issuedAt).toBe(1756400000000n);
    expect(c.message.nonce).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('fresh challenges use fresh nonces and millisecond issuedAt', () => {
    const a = buildTakerControlChallenge(account.address);
    const b = buildTakerControlChallenge(account.address);
    expect(a.message.nonce).not.toBe(b.message.nonce);
    expect(Number(a.message.issuedAt)).toBeGreaterThan(1_700_000_000_000); // ms, not seconds
  });

  it('a signature over the challenge recovers to the taker', async () => {
    const signer = {
      address: account.address as Address,
      signTypedData: async (args: {
        domain: { name: string; version: string; chainId: number };
        types: Record<string, Array<{ name: string; type: string }>>;
        primaryType: string;
        message: Record<string, unknown>;
      }) => account.signTypedData(args as never),
    };
    const proof = await signTakerControl(signer, 42220);
    // Rebuild the exact challenge that was signed is impossible (fresh
    // nonce) — instead verify the proof shape and re-sign deterministically:
    expect(proof.nonce).toMatch(/^0x[0-9a-f]{64}$/);
    expect(proof.signature).toMatch(/^0x[0-9a-f]{130}$/);
    expect(typeof proof.issuedAt).toBe('number');

    // Deterministic round-trip: sign a FIXED challenge, recover it.
    const fixed = buildTakerControlChallenge(account.address, 42220, 1756400000000);
    const sig = await account.signTypedData({
      domain: fixed.domain,
      types: fixed.types,
      primaryType: fixed.primaryType,
      message: fixed.message,
    });
    const recovered = await recoverTypedDataAddress({
      domain: fixed.domain,
      types: fixed.types,
      primaryType: fixed.primaryType,
      message: fixed.message,
      signature: sig,
    });
    expect(recovered.toLowerCase()).toBe(account.address.toLowerCase());
  });

  it('Proof-of-Funds v2 variant has the documented purpose + wallet field', () => {
    const c = buildProofOfFundsChallenge(account.address, 42220, 1756400000000);
    expect(c.domain).toEqual({ name: 'Textile Proof of Funds', version: '2', chainId: 42220 });
    expect(c.message.purpose).toBe(
      'Proves you control this wallet and its funds. Moves no funds and approves no transfer, trade or allowance.',
    );
    expect(c.message.wallet).toBe(account.address);
  });
});

describe('parseTakerProof (proofs supplied by parent tooling)', () => {
  const fresh = () => ({
    nonce: `0x${'ab'.repeat(32)}`,
    issuedAt: Date.now(),
    signature: `0x${'11'.repeat(65)}`,
  });
  it('accepts a well-formed fresh proof', () => {
    const parsed = parseTakerProof(fresh());
    expect(parsed.nonce).toBe(fresh().nonce);
    expect('scheme' in parsed).toBe(false);
  });
  it('rejects a stale proof (60 s window)', () => {
    const p = fresh();
    p.issuedAt = Date.now() - 120_000;
    expect(() => parseTakerProof(p)).toThrow(/within 60 s/);
  });
  it('rejects malformed nonce / signature', () => {
    expect(() => parseTakerProof({ ...fresh(), nonce: '0x1234' })).toThrow(/nonce/);
    expect(() => parseTakerProof({ ...fresh(), signature: '0x1234' })).toThrow(/signature/);
    expect(() => parseTakerProof({ ...fresh(), issuedAt: 1756400000 })).toThrow(); // seconds, not ms — stale
    expect(() => parseTakerProof(null)).toThrow();
  });
});
