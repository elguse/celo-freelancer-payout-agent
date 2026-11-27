/**
 * payout.ts — the end-to-end freelancer-payout pipeline.
 *
 * Flow (all steps logged; any failure aborts before the next
 * state-changing step):
 *   1. Validate inputs: amount >= 1 USDT floor, recipient is a valid
 *      address, recipient != taker, caller confirms the recipient is
 *      outside the team (Track 1: payments must reach a recipient
 *      outside the team; self-trading / arbitrage scores zero).
 *   2. (Live only) on-chain preflight: contracts have code, decimals
 *      still 6 / 2, USDT + CELO balances sufficient.
 *   3. Levels check (no auth): confirm the live USDT->IDRX floor.
 *   4. Preview (no auth): indicative rate for the record.
 *   5. Firm RFQ request (unsigned -> 401 -> TakerControl proof).
 *   6. Validate the quote (reactor, chain, taker, amounts, expiry).
 *   7. Approve takerPays to the reactor (USDT reset-to-0 first if
 *      a non-zero allowance is short), waiting for each receipt.
 *   8. Re-check expiresAt; broadcast the tagged swap within the window.
 *   9. Submit the tx hash to Textile (X-Rfq-Claim) + poll to filled.
 *  10. Verify the IDRX balance actually increased by the settled amount.
 *  11. Pay the IDRX to the recipient (tagged transfer) and verify the
 *      recipient's balance increased.
 *  12. Return a verification summary (tx hashes, amounts, rfqId,
 *      attribution code). The claimToken is NEVER included in the
 *      summary — it is a one-time credential for this RFQ only.
 *
 * The pipeline takes all I/O as injected dependencies, so the SAME
 * code runs live and in dry-run (mock Textile + mock chain) — see
 * dryRun.ts. No step here touches mainnet unless the injected deps
 * are the live ones.
 */
import type { Address, Hex, PublicClient } from 'viem';
import {
  CELO_CHAIN_ID,
  IDRX_ADDRESS,
  TEXTILE_REACTOR_ADDRESS,
  USDT_ADDRESS,
} from './config.js';
import { assertAtOrAboveFloor, assertQuoteAmountsSane, idrxToRaw, rawToIdrx, rawToUsdt, usdtToRaw } from './amounts.js';
import { assertLiveAttributionCode } from './attribution.js';
import {
  approveUsdtToReactor,
  broadcastSwap,
  erc20Balance,
  payoutIdrx,
  preflightOnchain,
} from './onchain.js';
import type { TxSender } from './signer.js';
import type { FirmQuote, TextileClient } from './textile.js';
import { TextileClient as TextileClientClass } from './textile.js';

export interface PayoutOptions {
  /** Human USDT amount, e.g. "1" or "2.50". Must be >= 1. */
  amountUsdt: string;
  recipient: Address;
  /** Caller attests the recipient wallet is outside the team. */
  confirmRecipientIndependent: boolean;
  /** Payout amount in IDRX (human). Default: everything received. */
  payoutIdrxAmount?: string;
  attributionCode: string;
  githubRepo?: string;
  /** Live mode enforces the assigned-code gate + on-chain preflight. */
  live: boolean;
  /** Skip the on-chain preflight (dry-run only). */
  skipPreflight?: boolean;
}

export interface PayoutStep {
  name: string;
  detail: string;
  txHash?: Hex;
}

export interface PayoutSummary {
  mode: 'live' | 'dry-run';
  chainId: number;
  taker: Address;
  recipient: Address;
  sellAmountUsdt: string;
  sellAmountRaw: string;
  rfqId: string;
  buyAmountIdrx: string;
  buyAmountRaw: string;
  feeAmountRaw: string;
  takerPaysRaw: string;
  rateRay?: string;
  attributionCode: string;
  approveTxHashes: Hex[];
  swapTxHash: Hex;
  rfqStatus: string;
  payoutTxHash: Hex;
  payoutAmountIdrx: string;
  payoutAmountRaw: string;
  idrxBalanceBeforeRaw: string;
  idrxBalanceAfterRaw: string;
  recipientIdrxBeforeRaw: string;
  recipientIdrxAfterRaw: string;
  steps: PayoutStep[];
}

export interface PayoutDeps {
  textile: TextileClient;
  pub: PublicClient;
  sender: TxSender;
}

function isAddress(v: string): v is Address {
  return /^0x[0-9a-fA-F]{40}$/.test(v);
}

export async function runPayout(deps: PayoutDeps, opts: PayoutOptions): Promise<PayoutSummary> {
  const steps: PayoutStep[] = [];
  const log = (name: string, detail: string, txHash?: Hex) => {
    steps.push({ name, detail, txHash });
    console.log(`  [${name}] ${detail}${txHash ? ` — ${txHash}` : ''}`);
  };

  // --- 1. Input validation (before any network call) -------------------
  const sellRaw = usdtToRaw(opts.amountUsdt);
  assertAtOrAboveFloor(sellRaw);
  if (!isAddress(opts.recipient)) {
    throw new Error(`Recipient ${JSON.stringify(opts.recipient)} is not a valid address.`);
  }
  if (opts.recipient.toLowerCase() === deps.sender.address.toLowerCase()) {
    throw new Error('Recipient is the taker wallet itself — self-payment scores zero and is refused.');
  }
  if (!opts.confirmRecipientIndependent) {
    throw new Error(
      'Refusing to pay: pass --confirm-recipient-independent to attest the recipient ' +
        'wallet is outside the team (Track 1 requires the IDRX payment to reach a ' +
        'recipient outside the team; the agent cannot verify team membership on-chain).',
    );
  }
  if (opts.live) {
    assertLiveAttributionCode(opts.attributionCode, opts.githubRepo);
  }

  // --- 2. Live preflight (read-only) ------------------------------------
  if (opts.live && !opts.skipPreflight) {
    const pre = await preflightOnchain(deps.pub, CELO_CHAIN_ID);
    log('preflight', `chain ${pre.chainId}, contracts live, USDT ${pre.usdtDecimals}dp / IDRX ${pre.idrxDecimals}dp`);
    const usdtBal = await erc20Balance(deps.pub, USDT_ADDRESS, deps.sender.address);
    if (usdtBal < sellRaw) {
      throw new Error(
        `Taker USDT balance is ${rawToUsdt(usdtBal)} USDT, below the requested ${opts.amountUsdt} USDT. ` +
          `Fund the wallet first (see README.md "Funding").`,
      );
    }
    const celoBal = await deps.pub.getBalance({ address: deps.sender.address });
    log('preflight-balance', `USDT ${rawToUsdt(usdtBal)}, CELO ${celoBal} wei`);
    if (celoBal === 0n) {
      throw new Error('Taker CELO balance is 0 — no gas for approve/swap/payout. Claim the CELO faucet first.');
    }
  }

  // --- 3. Levels: confirm the live floor --------------------------------
  const levels = await deps.textile.levels(CELO_CHAIN_ID);
  const level = TextileClientClass.findUsdtToIdrxLevel(levels);
  if (level?.minSellAmount) {
    log('levels', `USDT->IDRX minSellAmount (live) = ${level.minSellAmount} raw (${rawToUsdt(BigInt(level.minSellAmount))} USDT)`);
    if (BigInt(level.minSellAmount) > sellRaw) {
      throw new Error(
        `Live floor is ${rawToUsdt(BigInt(level.minSellAmount))} USDT, above the requested ${opts.amountUsdt} USDT. Increase the amount.`,
      );
    }
  } else {
    log('levels', 'levels fetched (no USDT->IDRX minSellAmount entry parsed — proceeding on the verified 1 USDT floor)');
  }

  // --- 4. Preview (indicative, no auth) ----------------------------------
  const preview = await deps.textile.preview({ sellAmount: sellRaw.toString() });
  log('preview', `indicative: ${opts.amountUsdt} USDT -> ~${rawToIdrx(BigInt(preview.buyAmount))} IDRX (fee ${preview.feeAmount} raw)`);

  // --- 5. Firm quote ------------------------------------------------------
  const idrxBefore = await erc20Balance(deps.pub, IDRX_ADDRESS, deps.sender.address);
  const recipientBefore = await erc20Balance(deps.pub, IDRX_ADDRESS, opts.recipient);
  const quote: FirmQuote = await deps.textile.requestFirmQuote({
    sellAmount: sellRaw.toString(),
    taker: deps.sender.address,
  });
  log('rfq', `quoted rfqId=${quote.rfqId} buy=${rawToIdrx(BigInt(quote.quote.buyAmount))} IDRX takerPays=${rawToUsdt(BigInt(quote.quote.takerPays))} USDT expiresAt=${quote.quote.expiresAt}`);
  if (quote.quote.taker.toLowerCase() !== deps.sender.address.toLowerCase()) {
    throw new Error(`Quote taker ${quote.quote.taker} != sender ${deps.sender.address} — quote is bound to another wallet.`);
  }
  assertQuoteAmountsSane(sellRaw, BigInt(quote.quote.takerPays), BigInt(quote.quote.buyAmount));

  // --- 6/7. Approve --------------------------------------------------------
  const approveTxs = await approveUsdtToReactor(
    { pub: deps.pub, sender: deps.sender },
    {
      reactor: quote.quote.reactor,
      amount: BigInt(quote.quote.takerPays),
      attributionCode: opts.attributionCode,
      approvalData: quote.transactions.approval?.data,
    },
  );
  for (const tx of approveTxs) log('approve', `${tx.purpose} -> ${tx.to}`, tx.hash);
  if (approveTxs.length === 0) log('approve', 'standing allowance already covers takerPays — no approve tx');

  // --- 8. Re-check expiry, then broadcast the tagged swap -----------------
  if (Date.now() >= Date.parse(quote.quote.expiresAt)) {
    throw new Error(
      `Quote expired at ${quote.quote.expiresAt} during approval — NOT broadcasting. Request a new quote.`,
    );
  }
  const swapTxHash = await broadcastSwap(
    { pub: deps.pub, sender: deps.sender },
    {
      to: quote.transactions.swap.to,
      data: quote.transactions.swap.data,
      value: BigInt(quote.transactions.swap.value),
      attributionCode: opts.attributionCode,
    },
  );
  log('swap', `executeBatch -> ${TEXTILE_REACTOR_ADDRESS}`, swapTxHash);

  // --- 9. Submit + poll ----------------------------------------------------
  // NOTE: claimToken is used here and never stored in the summary.
  const submitted = await deps.textile.submit(quote.rfqId, quote.claimToken, swapTxHash);
  log('submit', `reported swap tx to Textile, RFQ status=${submitted.status}`);
  const settled = await deps.textile.pollUntilSettled(quote.rfqId, quote.claimToken);
  log('settle', `RFQ status=${settled.status}`);
  if (settled.status !== 'filled') {
    throw new Error(
      `RFQ ended ${settled.status} (failReason: ${settled.failReason ?? 'n/a'}). ` +
        `The swap receipt is the ground truth — the on-chain swap tx ${swapTxHash} ` +
        `may still have settled; verify balances before retrying.`,
    );
  }

  // --- 10. Verify IDRX actually arrived ------------------------------------
  const idrxAfter = await erc20Balance(deps.pub, IDRX_ADDRESS, deps.sender.address);
  const receivedRaw = idrxAfter - idrxBefore;
  if (receivedRaw <= 0n) {
    throw new Error(
      `Swap reported filled but taker IDRX balance did not increase ` +
        `(before ${idrxBefore}, after ${idrxAfter}). NOT paying out — investigate before proceeding.`,
    );
  }
  log('verify-swap', `IDRX received: ${rawToIdrx(receivedRaw)} (before ${rawToIdrx(idrxBefore)} -> after ${rawToIdrx(idrxAfter)})`);

  // --- 11. Payout -----------------------------------------------------------
  const payoutRaw = opts.payoutIdrxAmount ? idrxToRaw(opts.payoutIdrxAmount) : receivedRaw;
  if (payoutRaw <= 0n || payoutRaw > receivedRaw) {
    throw new Error(
      `Payout amount ${rawToIdrx(payoutRaw)} IDRX is invalid (received ${rawToIdrx(receivedRaw)} IDRX).`,
    );
  }
  const payoutTxHash = await payoutIdrx(
    { pub: deps.pub, sender: deps.sender },
    { recipient: opts.recipient, amountRaw: payoutRaw, attributionCode: opts.attributionCode },
  );
  log('payout', `${rawToIdrx(payoutRaw)} IDRX -> ${opts.recipient}`, payoutTxHash);
  const recipientAfter = await erc20Balance(deps.pub, IDRX_ADDRESS, opts.recipient);
  if (recipientAfter - recipientBefore < payoutRaw) {
    throw new Error(
      `Payout tx landed but recipient IDRX balance rose by only ` +
        `${rawToIdrx(recipientAfter - recipientBefore)} IDRX (expected ${rawToIdrx(payoutRaw)}). Investigate.`,
    );
  }
  log('verify-payout', `recipient IDRX ${rawToIdrx(recipientBefore)} -> ${rawToIdrx(recipientAfter)}`);

  return {
    mode: opts.live ? 'live' : 'dry-run',
    chainId: CELO_CHAIN_ID,
    taker: deps.sender.address,
    recipient: opts.recipient,
    sellAmountUsdt: opts.amountUsdt,
    sellAmountRaw: sellRaw.toString(),
    rfqId: quote.rfqId,
    buyAmountIdrx: rawToIdrx(BigInt(quote.quote.buyAmount)),
    buyAmountRaw: quote.quote.buyAmount,
    feeAmountRaw: quote.quote.feeAmount,
    takerPaysRaw: quote.quote.takerPays,
    rateRay: quote.quote.rateRay,
    attributionCode: opts.attributionCode,
    approveTxHashes: approveTxs.map((t) => t.hash),
    swapTxHash,
    rfqStatus: settled.status,
    payoutTxHash,
    payoutAmountIdrx: rawToIdrx(payoutRaw),
    payoutAmountRaw: payoutRaw.toString(),
    idrxBalanceBeforeRaw: idrxBefore.toString(),
    idrxBalanceAfterRaw: idrxAfter.toString(),
    recipientIdrxBeforeRaw: recipientBefore.toString(),
    recipientIdrxAfterRaw: recipientAfter.toString(),
    steps,
  };
}
