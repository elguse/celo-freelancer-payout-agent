/**
 * textile.ts — Textile FX v2 RFQ API client (keyless path).
 *
 * Verified 28 Nov 2026 (verify-textile-api.md; docs.textilecredit.com):
 * - Base: https://api.textilecredit.com/v2. All amounts are STRINGS in
 *   atomic/base units; rates are RAY-scaled (1e27) strings.
 * - GET  /v2/rfq/levels?chainId=42220   — no auth. Per-pair ladder + floor.
 * - POST /v2/rfq/preview               — no auth, indicative only, does
 *   NOT enforce the floor.
 * - POST /v2/rfq/request               — API key OR wallet signature.
 *   Keyless: send UNSIGNED first; on 401 proof_of_control_required,
 *   sign TakerControl once and resend. One proof covers ~12 h.
 * - POST /v2/rfq/{id}/submit           — { txHash }, header
 *   X-Rfq-Claim: <claimToken>. Idempotent on the same hash.
 * - GET  /v2/rfq/{id}                  — status + settled amounts.
 * - POST /v2/rfq/{id}/cancel           — release a live quote.
 * - Client timeout 75 s (worst-case server hold ~70 s). Quote TTL 60 s.
 * - Max 4 outstanding RFQs; claimToken returned exactly once — store it.
 * - ALWAYS broadcast transactions.swap (executeBatch on the reactor);
 *   NEVER the top-level encodedOrder/signature (first order only).
 * - takerPays is exactly what leaves the wallet — approve THAT to the
 *   reactor. For USDT, reset a non-zero allowance to 0 first.
 *
 * The client takes `fetch` and a `signTakerControl` callback as injected
 * dependencies, so tests run against mocks and the parent can supply
 * the signature via its own wallet tooling.
 */
import { CELO_CHAIN_ID, IDRX_ADDRESS, TEXTILE_API_BASE, TEXTILE_CLIENT_TIMEOUT_MS, TEXTILE_REACTOR_ADDRESS, USDT_ADDRESS } from './config.js';
import type { Address, Hex } from 'viem';
import type { TakerProof, TakerProofSigner } from './takerProof.js';
import { signTakerControl } from './takerProof.js';

export class TextileError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly code?: string,
    public readonly reason?: string,
  ) {
    super(message);
    this.name = 'TextileError';
  }
}

export interface RfqLevel {
  pair?: string;
  minSellAmount?: string;
  maxSellAmount?: string;
  [k: string]: unknown;
}

export interface PreviewResult {
  status: string;
  sellAmount: string;
  buyAmount: string;
  feeAmount: string;
  takerPays: string;
  rateRay?: string;
  reason?: string;
  raw: Record<string, unknown>;
}

export interface FirmQuote {
  rfqId: string;
  claimToken: string;
  status: string;
  quote: {
    sellAmount: string;
    buyAmount: string;
    feeAmount: string;
    takerPays: string;
    rateRay?: string;
    expiresAt: string;
    orderDeadline?: string;
    latestOrderDeadline?: string;
    reactor: Address;
    taker: Address;
  };
  transactions: {
    approval?: { to: Address; data: Hex; value: string; chainId: number };
    swap: { to: Address; data: Hex; value: string; chainId: number };
  };
  raw: Record<string, unknown>;
}

export interface RfqStatus {
  rfqId: string;
  status: string;
  sellAmount?: string;
  buyAmount?: string;
  feeAmount?: string;
  txHash?: string | null;
  failReason?: string | null;
  noQuoteReason?: string | null;
  raw: Record<string, unknown>;
}

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface TextileClientOptions {
  baseUrl?: string;
  apiKey?: string;
  fetchFn?: FetchFn;
  timeoutMs?: number;
  /** Injected TakerControl signer (parent wallet tooling / env key). */
  takerProofSigner?: TakerProofSigner;
  /** Pre-signed proof (from --taker-proof file); used verbatim, once. */
  preSignedProof?: TakerProof;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

export class TextileClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly fetchFn: FetchFn;
  private readonly timeoutMs: number;
  private readonly takerProofSigner?: TakerProofSigner;
  private preSignedProof?: TakerProof;

  constructor(opts: TextileClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? TEXTILE_API_BASE).replace(/\/$/, '');
    this.apiKey = opts.apiKey;
    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = opts.timeoutMs ?? TEXTILE_CLIENT_TIMEOUT_MS;
    this.takerProofSigner = opts.takerProofSigner;
    this.preSignedProof = opts.preSignedProof;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
      ...extra,
    };
  }

  private async callJson(path: string, init: RequestInit): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await this.fetchFn(`${this.baseUrl}${path}`, {
      ...init,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    let json: Record<string, unknown> = {};
    try {
      json = (await res.json()) as Record<string, unknown>;
    } catch {
      // Non-JSON error body — keep status, surface below.
    }
    return { status: res.status, json };
  }

  private errorFrom(status: number, json: Record<string, unknown>, fallback: string): TextileError {
    const err = isRecord(json.error) ? json.error : {};
    const code = typeof err.code === 'string' ? err.code : undefined;
    const message = typeof err.message === 'string' ? err.message : fallback;
    const reason =
      isRecord(err.details) && typeof err.details.reason === 'string'
        ? (err.details.reason as string)
        : undefined;
    return new TextileError(`${fallback} (HTTP ${status}${code ? `: ${code}` : ''}: ${message})`, status, code, reason);
  }

  /** GET /v2/rfq/levels?chainId=42220 — no auth. */
  async levels(chainId: number = CELO_CHAIN_ID): Promise<Record<string, unknown>> {
    const { status, json } = await this.callJson(`/rfq/levels?chainId=${chainId}`, { method: 'GET' });
    if (status !== 200) throw this.errorFrom(status, json, 'Failed to fetch RFQ levels');
    return isRecord(json.data) ? json.data : json;
  }

  /**
   * Find one directed pair entry inside a levels payload.
   * Live shape (re-verified 28 Nov 2026):
   *   { data: { chainId, asOf, pairs: [{ sellToken, buyToken,
   *     sellDecimals, buyDecimals, minSellAmount, maxSellAmount,
   *     levels: [...] }, ...] } }
   * Direction matters: USDT->IDRX min is 1,000,000 raw (1 USDT) while
   * IDRX->USDT min is 1,847,500 raw (18,475 IDRX) — a naive match on
   * "contains both addresses" returns the REVERSE pair (it comes first
   * in the array) and would wrongly reject a 1 USDT payout. Match on
   * the explicit sellToken/buyToken fields, case-insensitively.
   */
  static findPairLevel(
    levels: Record<string, unknown>,
    sellToken: Address = USDT_ADDRESS,
    buyToken: Address = IDRX_ADDRESS,
  ): RfqLevel | undefined {
    const pairs = (levels as { pairs?: unknown }).pairs;
    const list = Array.isArray(pairs) ? pairs : [];
    for (const p of list) {
      if (!isRecord(p)) continue;
      if (
        typeof p.sellToken === 'string' &&
        typeof p.buyToken === 'string' &&
        p.sellToken.toLowerCase() === sellToken.toLowerCase() &&
        p.buyToken.toLowerCase() === buyToken.toLowerCase()
      ) {
        return p as RfqLevel;
      }
    }
    return undefined;
  }

  /** Backwards-compatible alias: the USDT->IDRX level. */
  static findUsdtToIdrxLevel(levels: Record<string, unknown>): RfqLevel | undefined {
    return TextileClient.findPairLevel(levels, USDT_ADDRESS, IDRX_ADDRESS);
  }

  /** POST /v2/rfq/preview — no auth, indicative only. */
  async preview(args: {
    chainId?: number;
    sellToken?: Address;
    buyToken?: Address;
    sellAmount: string;
  }): Promise<PreviewResult> {
    const { status, json } = await this.callJson('/rfq/preview', {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        chainId: args.chainId ?? CELO_CHAIN_ID,
        sellToken: args.sellToken ?? USDT_ADDRESS,
        buyToken: args.buyToken ?? IDRX_ADDRESS,
        sellAmount: args.sellAmount,
      }),
    });
    if (status !== 200) throw this.errorFrom(status, json, 'Preview failed');
    const data = isRecord(json.data) ? json.data : {};
    return {
      status: typeof data.status === 'string' ? data.status : 'unknown',
      sellAmount: String(data.sellAmount ?? args.sellAmount),
      buyAmount: String(data.buyAmount ?? '0'),
      feeAmount: String(data.feeAmount ?? '0'),
      takerPays: String(data.takerPays ?? args.sellAmount),
      rateRay: typeof data.rateRay === 'string' ? data.rateRay : undefined,
      reason: typeof data.reason === 'string' ? data.reason : undefined,
      raw: data,
    };
  }

  /**
   * POST /v2/rfq/request — firm quote.
   * Keyless flow: send unsigned first; on 401 proof_of_control_required,
   * sign TakerControl once (injected signer or pre-signed proof) and
   * resend. With an API key, no proof is sent at all (docs: a sent proof
   * is ignored). `no_quote` is a 200, not an error — returned as a
   * FirmQuote-shaped object with status "no_quote" and no transactions.
   */
  async requestFirmQuote(args: {
    chainId?: number;
    sellToken?: Address;
    buyToken?: Address;
    sellAmount: string;
    taker: Address;
  }): Promise<FirmQuote> {
    const body: Record<string, unknown> = {
      chainId: args.chainId ?? CELO_CHAIN_ID,
      sellToken: args.sellToken ?? USDT_ADDRESS,
      buyToken: args.buyToken ?? IDRX_ADDRESS,
      sellAmount: args.sellAmount,
      taker: args.taker,
    };
    const send = async (extra: Record<string, unknown> = {}) => {
      const { status, json } = await this.callJson('/rfq/request', {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ ...body, ...extra }),
      });
      return { status, json };
    };

    let { status, json } = await send();
    if (status === 401) {
      const err = isRecord(json.error) ? json.error : {};
      const reason =
        isRecord(err.details) && typeof err.details.reason === 'string'
          ? (err.details.reason as string)
          : undefined;
      if (reason === 'proof_of_control_required' && !this.apiKey) {
        const proof = await this.obtainTakerProof(args.chainId ?? CELO_CHAIN_ID);
        ({ status, json } = await send({ takerProof: proof }));
      } else {
        throw this.errorFrom(status, json, 'Firm quote request unauthorized');
      }
    }
    if (status === 400) throw this.errorFrom(status, json, 'Firm quote request rejected (400 — e.g. below the $1 floor)');
    if (status === 429) throw this.errorFrom(status, json, 'Firm quote rate-limited (429 — max 4 outstanding RFQs?)');
    if (status !== 200) throw this.errorFrom(status, json, 'Firm quote request failed');

    const data = isRecord(json.data) ? json.data : {};
    const quoteStatus = typeof data.status === 'string' ? data.status : 'unknown';
    if (quoteStatus === 'no_quote') {
      throw new TextileError(
        `No firm quote: ${typeof data.reason === 'string' ? data.reason : 'no_valid_quote'}` +
          `${typeof data.availableSellAmount === 'string' ? ` (availableSellAmount: ${data.availableSellAmount})` : ''}` +
          `${typeof data.retryAfterMs === 'number' ? ` — retry after ${data.retryAfterMs}ms` : ''}`,
        200,
        'no_quote',
        typeof data.reason === 'string' ? data.reason : undefined,
      );
    }
    if (quoteStatus !== 'quoted') {
      throw new TextileError(`Unexpected firm-quote status: ${quoteStatus}`, 200, quoteStatus);
    }
    return this.parseFirmQuote(data);
  }

  /** Validate a quoted response and normalise it. Throws on any mismatch. */
  private parseFirmQuote(data: Record<string, unknown>): FirmQuote {
    const rfqId = data.rfqId;
    const claimToken = data.claimToken;
    const quote = isRecord(data.quote) ? data.quote : {};
    const transactions = isRecord(data.transactions) ? data.transactions : {};
    const swap = isRecord(transactions.swap) ? transactions.swap : {};
    if (typeof rfqId !== 'string' || rfqId === '') {
      throw new TextileError('Firm quote is missing rfqId — refusing to proceed.');
    }
    if (typeof claimToken !== 'string' || claimToken === '') {
      throw new TextileError('Firm quote is missing claimToken (returned exactly once) — refusing to proceed.');
    }
    if (typeof swap.to !== 'string' || typeof swap.data !== 'string') {
      throw new TextileError('Firm quote is missing transactions.swap — refusing to proceed.');
    }
    // HARD CHECKS — the swap must target the verified reactor on Celo.
    if (swap.to.toLowerCase() !== TEXTILE_REACTOR_ADDRESS.toLowerCase()) {
      throw new TextileError(
        `Firm quote swap targets ${swap.to}, not the verified Textile reactor ` +
          `${TEXTILE_REACTOR_ADDRESS}. Refusing to broadcast.`,
      );
    }
    if (Number(swap.chainId) !== CELO_CHAIN_ID) {
      throw new TextileError(`Firm quote swap chainId is ${swap.chainId}, expected ${CELO_CHAIN_ID}.`);
    }
    if (typeof quote.reactor === 'string' && quote.reactor.toLowerCase() !== TEXTILE_REACTOR_ADDRESS.toLowerCase()) {
      throw new TextileError(`Firm quote reactor ${quote.reactor} != verified reactor ${TEXTILE_REACTOR_ADDRESS}.`);
    }
    const approval = isRecord(transactions.approval) ? transactions.approval : undefined;
    if (approval && typeof approval.to === 'string' && approval.to.toLowerCase() !== USDT_ADDRESS.toLowerCase()) {
      throw new TextileError(`Firm quote approval targets ${approval.to}, not USDT ${USDT_ADDRESS}.`);
    }
    return {
      rfqId,
      claimToken,
      status: 'quoted',
      quote: {
        sellAmount: String(quote.sellAmount ?? ''),
        buyAmount: String(quote.buyAmount ?? ''),
        feeAmount: String(quote.feeAmount ?? ''),
        takerPays: String(quote.takerPays ?? ''),
        rateRay: typeof quote.rateRay === 'string' ? quote.rateRay : undefined,
        expiresAt: String(quote.expiresAt ?? ''),
        orderDeadline: typeof quote.orderDeadline === 'string' ? quote.orderDeadline : undefined,
        latestOrderDeadline: typeof quote.latestOrderDeadline === 'string' ? quote.latestOrderDeadline : undefined,
        reactor: (typeof quote.reactor === 'string' ? quote.reactor : TEXTILE_REACTOR_ADDRESS) as Address,
        taker: (typeof quote.taker === 'string' ? quote.taker : '') as Address,
      },
      transactions: {
        ...(approval
          ? {
              approval: {
                to: approval.to as Address,
                data: approval.data as Hex,
                value: String(approval.value ?? '0'),
                chainId: Number(approval.chainId ?? CELO_CHAIN_ID),
              },
            }
          : {}),
        swap: {
          to: swap.to as Address,
          data: swap.data as Hex,
          value: String(swap.value ?? '0'),
          chainId: Number(swap.chainId ?? CELO_CHAIN_ID),
        },
      },
      raw: data,
    };
  }

  private async obtainTakerProof(chainId: number): Promise<TakerProof> {
    if (this.preSignedProof) {
      const proof = this.preSignedProof;
      this.preSignedProof = undefined; // one-time use; a fresh proof per request
      return proof;
    }
    if (!this.takerProofSigner) {
      throw new TextileError(
        'Textile asked for proof of control (401 proof_of_control_required) but no ' +
          'TakerControl signer is configured. Supply one: run `payout-agent ' +
          'request-signature`, have the taker wallet sign the printed EIP-712 ' +
          'TakerControl challenge, and re-run with --taker-proof <file>; or set ' +
          'TAKER_PRIVATE_KEY for the dedicated agent wallet.',
        401,
        'proof_of_control_required',
      );
    }
    return signTakerControl(this.takerProofSigner, chainId);
  }

  /** POST /v2/rfq/{id}/submit — { txHash }, header X-Rfq-Claim. */
  async submit(rfqId: string, claimToken: string, txHash: Hex): Promise<RfqStatus> {
    const { status, json } = await this.callJson(`/rfq/${encodeURIComponent(rfqId)}/submit`, {
      method: 'POST',
      headers: this.headers({ 'X-Rfq-Claim': claimToken }),
      body: JSON.stringify({ txHash }),
    });
    if (status !== 200) throw this.errorFrom(status, json, 'RFQ submit failed');
    return this.parseStatus(isRecord(json.data) ? json.data : {});
  }

  /** GET /v2/rfq/{id} — status + settled amounts. */
  async getStatus(rfqId: string, claimToken: string): Promise<RfqStatus> {
    const { status, json } = await this.callJson(`/rfq/${encodeURIComponent(rfqId)}`, {
      method: 'GET',
      headers: this.headers({ 'X-Rfq-Claim': claimToken }),
    });
    if (status !== 200) throw this.errorFrom(status, json, 'RFQ status check failed');
    return this.parseStatus(isRecord(json.data) ? json.data : {});
  }

  /** POST /v2/rfq/{id}/cancel — release a live quote. */
  async cancel(rfqId: string, claimToken: string): Promise<RfqStatus> {
    const { status, json } = await this.callJson(`/rfq/${encodeURIComponent(rfqId)}/cancel`, {
      method: 'POST',
      headers: this.headers({ 'X-Rfq-Claim': claimToken }),
      body: JSON.stringify({}),
    });
    if (status !== 200) throw this.errorFrom(status, json, 'RFQ cancel failed');
    return this.parseStatus(isRecord(json.data) ? json.data : {});
  }

  private parseStatus(data: Record<string, unknown>): RfqStatus {
    return {
      rfqId: String(data.rfqId ?? ''),
      status: String(data.status ?? 'unknown'),
      sellAmount: typeof data.sellAmount === 'string' ? data.sellAmount : undefined,
      buyAmount: typeof data.buyAmount === 'string' ? data.buyAmount : undefined,
      feeAmount: typeof data.feeAmount === 'string' ? data.feeAmount : undefined,
      txHash: typeof data.txHash === 'string' ? (data.txHash as Hex) : null,
      failReason: typeof data.failReason === 'string' ? data.failReason : null,
      noQuoteReason: typeof data.noQuoteReason === 'string' ? data.noQuoteReason : null,
      raw: data,
    };
  }

  /**
   * Poll GET /v2/rfq/{id} until a terminal status. Terminal: filled,
   * failed, expired, no_quote. Note the docs caveat: a late-indexed fill
   * can flip failed/expired to filled within 24 h — the caller records
   * the first terminal status and the on-chain receipt is the ground
   * truth for whether the swap actually landed.
   */
  async pollUntilSettled(
    rfqId: string,
    claimToken: string,
    opts: { intervalMs?: number; timeoutMs?: number } = {},
  ): Promise<RfqStatus> {
    const intervalMs = opts.intervalMs ?? 5_000;
    const timeoutMs = opts.timeoutMs ?? 120_000;
    const deadline = Date.now() + timeoutMs;
    const terminal = new Set(['filled', 'failed', 'expired', 'no_quote']);
    let last: RfqStatus | undefined;
    while (Date.now() < deadline) {
      last = await this.getStatus(rfqId, claimToken);
      if (terminal.has(last.status)) return last;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new TextileError(
      `RFQ ${rfqId} did not reach a terminal status within ${timeoutMs}ms ` +
        `(last seen: ${last?.status ?? 'unknown'}). The swap receipt on-chain is ` +
        `the ground truth — check it before retrying.`,
    );
  }
}
