/**
 * dryRun.ts — the full payout flow against MOCKS, touching nothing.
 *
 * No mainnet calls, no signatures, no funds. The mock Textile client
 * returns the LIVE-VERIFIED preview numbers (1 USDT -> 18,451.77 IDRX,
 * fee 199 raw, takerPays 1,000,000 — verify-textile-api.md §4) and a
 * firm quote shaped exactly like the real API; the mock chain pretends
 * the approve / swap / payout txs land and moves the balances.
 * The same runPayout() pipeline executes, so a passing dry-run proves
 * the wiring (floor check, proof retry, allowance reset, expiry
 * re-check, tagging, balance verification) — not the live makers.
 */
import type { Address, Hex, PublicClient } from 'viem';
import { IDRX_ADDRESS, TEXTILE_REACTOR_ADDRESS, USDT_ADDRESS } from './config.js';
import { encodeFunctionData, erc20Abi } from 'viem';
import type { PayoutDeps } from './payout.js';
import { TextileClient, type FirmQuote, type PreviewResult } from './textile.js';
import type { TxSender } from './signer.js';

/** Canned numbers = the live-verified 1 USDT preview (see header). */
export const DRY_RUN_PREVIEW: PreviewResult = {
  status: 'preview',
  sellAmount: '1000000',
  buyAmount: '1845177',
  feeAmount: '199',
  takerPays: '1000000',
  rateRay: '1845177000000000000000000000',
  raw: {},
};

export function dryRunFirmQuote(taker: Address, sellAmountRaw: string): FirmQuote {
  // Deterministic fake executeBatch calldata: a plausible-looking
  // 0x-prefixed payload. It is NEVER broadcast — the mock sender just
  // records it. The test asserts the attribution suffix was appended.
  const fakeSwapData = '0xdeadbeef00000000000000000000000000000000000000000000000000000000' as Hex;
  return {
    rfqId: 'rfq_dryrun_0001',
    claimToken: 'rfqc_dryrun_0001',
    status: 'quoted',
    quote: {
      sellAmount: sellAmountRaw,
      buyAmount: '1845177',
      feeAmount: '199',
      takerPays: sellAmountRaw,
      rateRay: '1845177000000000000000000000',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      orderDeadline: new Date(Date.now() + 60_000).toISOString(),
      latestOrderDeadline: new Date(Date.now() + 60_000).toISOString(),
      reactor: TEXTILE_REACTOR_ADDRESS,
      taker,
    },
    transactions: {
      // Full approve(reactor, takerPays) calldata, as the real API returns
      // (NOT the truncated "0x095ea7b3…" shown in the docs example).
      approval: {
        to: USDT_ADDRESS,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: 'approve',
          args: [TEXTILE_REACTOR_ADDRESS, BigInt(sellAmountRaw)],
        }),
        value: '0',
        chainId: 42220,
      },
      swap: { to: TEXTILE_REACTOR_ADDRESS, data: fakeSwapData, value: '0', chainId: 42220 },
    },
    raw: {},
  };
}

interface MockChainState {
  usdt: Map<string, bigint>;
  idrx: Map<string, bigint>;
  celo: Map<string, bigint>;
  allowance: Map<string, bigint>;
  receipts: Map<Hex, { status: 'success' }>;
  sent: Array<{ to: Address; data: Hex; value: bigint; hash: Hex }>;
  counter: number;
}

function key(addr: Address): string {
  return addr.toLowerCase();
}

/** A mock viem PublicClient: only the methods the pipeline uses. */
export function createMockPublicClient(state: MockChainState, taker: Address): PublicClient {
  const client = {
    getChainId: async () => 42220,
    getBytecode: async () => '0x60006000' as Hex,
    getBalance: async ({ address }: { address: Address }) => state.celo.get(key(address)) ?? 0n,
    readContract: async (args: Record<string, unknown>) => {
      const fn = args.functionName as string;
      const a = args.args as unknown[] | undefined;
      if (fn === 'decimals') return args.address === IDRX_ADDRESS ? 2 : 6;
      if (fn === 'balanceOf') {
        const owner = key(a![0] as Address);
        return args.address === IDRX_ADDRESS
          ? (state.idrx.get(owner) ?? 0n)
          : (state.usdt.get(owner) ?? 0n);
      }
      if (fn === 'allowance') {
        return state.allowance.get(`${key(a![0] as Address)}:${key(a![1] as Address)}`) ?? 0n;
      }
      throw new Error(`mock readContract: unsupported ${fn}`);
    },
    waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      const receipt = state.receipts.get(hash);
      if (!receipt) throw new Error(`mock: no receipt for ${hash}`);
      // The mock swap "settles": move USDT out / IDRX in for the taker.
      // Which tx it is, is decided by the sender (see createMockSender):
      // the sender records the intent on the receipt entry.
      return { status: receipt.status, logs: [], blockNumber: 1n } as unknown as Awaited<
        ReturnType<PublicClient['waitForTransactionReceipt']>
      >;
    },
  } as unknown as PublicClient;
  return client;
}

/**
 * Mock sender: records every tx, returns deterministic fake hashes,
 * and applies the balance effects when the receipt is awaited.
 * approve(0) resets allowance; approve(N) sets it; the swap moves
 * takerPays USDT -> IDRX at the canned rate; transfer moves IDRX.
 */
export function createMockSender(
  state: MockChainState,
  taker: Address,
  opts: { initialAllowance?: bigint } = {},
): TxSender & { sent: MockChainState['sent'] } {
  if (opts.initialAllowance !== undefined) {
    state.allowance.set(`${key(taker)}:${key(TEXTILE_REACTOR_ADDRESS)}`, opts.initialAllowance);
  }
  const sender: TxSender & { sent: MockChainState['sent'] } = {
    address: taker,
    sent: state.sent,
    async sendTransaction(tx: { to: Address; data: Hex; value: bigint }): Promise<Hex> {
      state.counter += 1;
      const hash = `0x${state.counter.toString(16).padStart(64, '0')}` as Hex;
      state.sent.push({ ...tx, hash });
      state.receipts.set(hash, { status: 'success' });
      // Apply balance effects immediately (mock chain "mines" instantly).
      // Detect the call by its first 4 bytes / destination:
      //  - approve to USDT: data 0x095ea7b3 + spender + amount
      //  - swap to reactor: any data -> settle the canned quote
      //  - transfer to IDRX: data 0x a9059cbb + recipient + amount
      const data = tx.data.toLowerCase();
      // Amount / recipient sit at FIXED offsets in the calldata
      // (selector 4B + arg1 32B + arg2 32B); anything after byte 68 is
      // the ERC-8021 attribution suffix and must NOT be parsed as an amount.
      // Short calldata (e.g. a bare selector) has no args to parse.
      const arg2 = data.length >= 138 ? BigInt(`0x${data.slice(74, 138)}`) : 0n;
      if (tx.to.toLowerCase() === USDT_ADDRESS.toLowerCase() && data.startsWith('0x095ea7b3')) {
        state.allowance.set(`${key(taker)}:${key(TEXTILE_REACTOR_ADDRESS)}`, arg2);
      } else if (tx.to.toLowerCase() === TEXTILE_REACTOR_ADDRESS.toLowerCase()) {
        // Settle: debit 1,000,000 USDT, credit 1,845,177 IDRX (canned quote).
        const usdtBal = state.usdt.get(key(taker)) ?? 0n;
        state.usdt.set(key(taker), usdtBal - 1_000_000n);
        const idrxBal = state.idrx.get(key(taker)) ?? 0n;
        state.idrx.set(key(taker), idrxBal + 1_845_177n);
      } else if (tx.to.toLowerCase() === IDRX_ADDRESS.toLowerCase() && data.startsWith('0xa9059cbb')) {
        const recipient = `0x${data.slice(34, 74)}` as Address;
        state.idrx.set(key(taker), (state.idrx.get(key(taker)) ?? 0n) - arg2);
        state.idrx.set(key(recipient), (state.idrx.get(key(recipient)) ?? 0n) + arg2);
      }
      return hash;
    },
  };
  return sender;
}

/** Mock Textile client backed by canned responses (no network). */
export function createMockTextileClient(taker: Address): TextileClient {
  let submitted = false;
  const fetchFn = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = input;
    const body = init?.body ? JSON.parse(init.body as string) : {};
    const json = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.includes('/rfq/levels')) {
      // Real live shape: { data: { chainId, asOf, pairs: [...] } } with
      // BOTH directions present — the reverse pair (IDRX->USDT, min
      // 1,847,500) comes first in the live array, so the parser must
      // match direction, not just "contains both addresses".
      return json({
        data: {
          chainId: 42220,
          asOf: '2026-11-27T22:55:39.754Z',
          pairs: [
            {
              sellToken: '0x18Bc5bcC660cf2B9cE3cd51a404aFe1a0cBD3C22',
              buyToken: '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e',
              sellDecimals: 2, buyDecimals: 6,
              minSellAmount: '1847500', maxSellAmount: '31157476624',
            },
            {
              sellToken: '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e',
              buyToken: '0x18Bc5bcC660cf2B9cE3cd51a404aFe1a0cBD3C22',
              sellDecimals: 6, buyDecimals: 2,
              minSellAmount: '1000000', maxSellAmount: '402319886626',
            },
          ],
        },
      });
    }
    if (url.endsWith('/rfq/preview')) {
      return json({ data: { ...DRY_RUN_PREVIEW, raw: undefined } });
    }
    if (url.endsWith('/rfq/request')) {
      if (!body.takerProof) {
        // First call: the 401 gate, exactly like the live API.
        return json(
          {
            error: {
              code: 'unauthorized',
              message: 'Sign the quote request with the taker wallet to request a firm quote',
              details: { reason: 'proof_of_control_required' },
            },
          },
          401,
        );
      }
      const quote = dryRunFirmQuote(taker, String(body.sellAmount ?? '1000000'));
      return json({ data: quote });
    }
    if (url.includes('/submit')) {
      submitted = true;
      return json({ data: { rfqId: 'rfq_dryrun_0001', status: 'submitted', txHash: body.txHash } });
    }
    if (url.includes('/rfq/rfq_dryrun_0001')) {
      return json({
        data: {
          rfqId: 'rfq_dryrun_0001',
          status: submitted ? 'filled' : 'quoted',
          sellAmount: '1000000',
          buyAmount: '1845177',
          feeAmount: '199',
        },
      });
    }
    return json({ error: { code: 'not_found', message: 'mock: unknown path' } }, 404);
  };
  // The mock 401 retry needs a signer; give it a dummy that returns a
  // fixed signature — the mock fetch never verifies it.
  const dummySigner = {
    address: taker,
    signTypedData: async () => '0x' + '11'.repeat(65) as Hex,
  };
  return new TextileClient({ fetchFn, takerProofSigner: dummySigner });
}

/** Build the full dry-run dependency set for one taker + recipient. */
export function createDryRunDeps(taker: Address, opts: { initialAllowance?: bigint } = {}): PayoutDeps & {
  state: MockChainState;
  sender: TxSender & { sent: MockChainState['sent'] };
} {
  const state: MockChainState = {
    usdt: new Map([[key(taker), 5_000_000n]]), // 5 USDT
    idrx: new Map([[key(taker), 0n]]),
    celo: new Map([[key(taker), 250_000_000_000_000_000n]]), // 0.25 CELO
    allowance: new Map(),
    receipts: new Map(),
    sent: [],
    counter: 0,
  };
  const pub = createMockPublicClient(state, taker);
  const sender = createMockSender(state, taker, opts);
  const textile = createMockTextileClient(taker);
  return { textile, pub, sender, state };
}
