import { describe, expect, it } from 'vitest';
import type { Address } from 'viem';
import { createDryRunDeps } from '../src/dryRun.js';
import { runPayout } from '../src/payout.js';
import { decodeCalldataCodes } from '../src/attribution.js';
import { IDRX_ADDRESS, TEXTILE_REACTOR_ADDRESS, USDT_ADDRESS } from '../src/config.js';
import { encodeFunctionData, erc20Abi } from 'viem';

const TAKER = '0x4758E33dF536bF641BAE5F64963B6Aa88347e2C4' as Address;
const RECIPIENT = '0x1111111111111111111111111111111111111111' as Address;
const CODE = 'celo_test1234';

describe('dry-run: full payout pipeline on mocks', () => {
  it('runs end to end: 1 USDT -> 18451.77 IDRX -> recipient, all txs tagged', async () => {
    const deps = createDryRunDeps(TAKER);
    const summary = await runPayout(deps, {
      amountUsdt: '1',
      recipient: RECIPIENT,
      confirmRecipientIndependent: true,
      attributionCode: CODE,
      live: false,
    });
    expect(summary.mode).toBe('dry-run');
    expect(summary.chainId).toBe(42220);
    expect(summary.rfqId).toBe('rfq_dryrun_0001');
    expect(summary.buyAmountIdrx).toBe('18451.77');
    expect(summary.buyAmountRaw).toBe('1845177');
    expect(summary.rfqStatus).toBe('filled');
    expect(summary.payoutAmountIdrx).toBe('18451.77');
    expect(summary.swapTxHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(summary.payoutTxHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(summary.approveTxHashes).toHaveLength(1); // allowance 0 -> approve only
    expect(summary.idrxBalanceBeforeRaw).toBe('0');
    expect(summary.idrxBalanceAfterRaw).toBe('1845177');
    expect(summary.recipientIdrxAfterRaw).toBe('1845177');
    // Every tx the mock sender saw carries the attribution code.
    expect(deps.sender.sent.length).toBeGreaterThanOrEqual(3);
    for (const tx of deps.sender.sent) {
      expect(decodeCalldataCodes(tx.data)).toContain(CODE);
    }
    // The swap went to the verified reactor.
    const swap = deps.sender.sent.find((t) => t.to.toLowerCase() === TEXTILE_REACTOR_ADDRESS.toLowerCase());
    expect(swap).toBeDefined();
  });

  it('USDT reset-to-0: a short non-zero allowance triggers reset then approve', async () => {
    const deps = createDryRunDeps(TAKER, { initialAllowance: 500_000n }); // 0.5 USDT < 1 USDT needed
    const summary = await runPayout(deps, {
      amountUsdt: '1',
      recipient: RECIPIENT,
      confirmRecipientIndependent: true,
      attributionCode: CODE,
      live: false,
    });
    expect(summary.approveTxHashes).toHaveLength(2);
    // First approve tx is the reset: approve(reactor, 0).
    const first = deps.sender.sent.find((t) => t.to.toLowerCase() === USDT_ADDRESS.toLowerCase());
    expect(first).toBeDefined();
    const expectedReset = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'approve',
      args: [TEXTILE_REACTOR_ADDRESS, 0n],
    });
    expect(first!.data.startsWith(expectedReset)).toBe(true);
    expect(summary.rfqStatus).toBe('filled');
  });

  it('standing allowance covering takerPays sends no approve tx', async () => {
    const deps = createDryRunDeps(TAKER, { initialAllowance: 1_000_000n });
    const summary = await runPayout(deps, {
      amountUsdt: '1',
      recipient: RECIPIENT,
      confirmRecipientIndependent: true,
      attributionCode: CODE,
      live: false,
    });
    expect(summary.approveTxHashes).toHaveLength(0);
    expect(summary.rfqStatus).toBe('filled');
  });

  it('rejects below-floor amounts before any network call', async () => {
    const deps = createDryRunDeps(TAKER);
    await expect(
      runPayout(deps, {
        amountUsdt: '0.10',
        recipient: RECIPIENT,
        confirmRecipientIndependent: true,
        attributionCode: CODE,
        live: false,
      }),
    ).rejects.toThrow(/below the Textile hard floor/);
    expect(deps.sender.sent).toHaveLength(0); // nothing sent
  });

  it('rejects recipient == taker (self-payment)', async () => {
    const deps = createDryRunDeps(TAKER);
    await expect(
      runPayout(deps, {
        amountUsdt: '1',
        recipient: TAKER,
        confirmRecipientIndependent: true,
        attributionCode: CODE,
        live: false,
      }),
    ).rejects.toThrow(/taker wallet itself/);
  });

  it('refuses to pay without the recipient-independence attestation', async () => {
    const deps = createDryRunDeps(TAKER);
    await expect(
      runPayout(deps, {
        amountUsdt: '1',
        recipient: RECIPIENT,
        confirmRecipientIndependent: false,
        attributionCode: CODE,
        live: false,
      }),
    ).rejects.toThrow(/confirm-recipient-independent/);
  });

  it('rejects an invalid recipient address', async () => {
    const deps = createDryRunDeps(TAKER);
    await expect(
      runPayout(deps, {
        amountUsdt: '1',
        recipient: 'not-an-address' as Address,
        confirmRecipientIndependent: true,
        attributionCode: CODE,
        live: false,
      }),
    ).rejects.toThrow(/not a valid address/);
  });

  it('payout amount is capped at what was received', async () => {
    const deps = createDryRunDeps(TAKER);
    await expect(
      runPayout(deps, {
        amountUsdt: '1',
        recipient: RECIPIENT,
        confirmRecipientIndependent: true,
        payoutIdrxAmount: '99999',
        attributionCode: CODE,
        live: false,
      }),
    ).rejects.toThrow(/invalid/);
  });

  it('IDRX payout uses the 2-decimal transfer encoding (recipient gets 1,845,177 raw)', async () => {
    const deps = createDryRunDeps(TAKER);
    await runPayout(deps, {
      amountUsdt: '1',
      recipient: RECIPIENT,
      confirmRecipientIndependent: true,
      attributionCode: CODE,
      live: false,
    });
    const payoutTx = deps.sender.sent.find((t) => t.to.toLowerCase() === IDRX_ADDRESS.toLowerCase());
    expect(payoutTx).toBeDefined();
    const expected = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'transfer',
      args: [RECIPIENT, 1_845_177n],
    });
    expect(payoutTx!.data.startsWith(expected)).toBe(true);
  });
});
