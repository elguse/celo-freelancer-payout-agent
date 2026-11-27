import { describe, expect, it, vi } from 'vitest';
import type { Address, Hex } from 'viem';
import { TextileClient, TextileError } from '../src/textile.js';
import { TEXTILE_REACTOR_ADDRESS } from '../src/config.js';

const TAKER = '0x4758E33dF536bF641BAE5F64963B6Aa88347e2C4' as Address;

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

/** Mock fetch that replays the LIVE-verified API behaviour. */
function mockFetchFactory() {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchFn = async (input: string, init?: RequestInit): Promise<Response> => {
    const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
    calls.push({ url: input, body });
    if (input.includes('/rfq/levels')) {
      return jsonResponse({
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
    if (input.endsWith('/rfq/preview')) {
      return jsonResponse({
        data: { status: 'preview', sellAmount: '1000000', buyAmount: '1845177', feeAmount: '199', takerPays: '1000000', rateRay: '1845177000000000000000000000' },
      });
    }
    if (input.endsWith('/rfq/request')) {
      if (!body.takerProof) {
        return jsonResponse(
          { error: { code: 'unauthorized', message: 'Sign the quote request with the taker wallet to request a firm quote', details: { reason: 'proof_of_control_required' } } },
          401,
        );
      }
      return jsonResponse({
        data: {
          rfqId: 'rfq_test_1',
          claimToken: 'rfqc_test_1',
          status: 'quoted',
          quote: {
            sellAmount: '1000000', buyAmount: '1845177', feeAmount: '199', takerPays: '1000000',
            rateRay: '1845177000000000000000000000', expiresAt: new Date(Date.now() + 60_000).toISOString(),
            reactor: TEXTILE_REACTOR_ADDRESS, taker: TAKER,
          },
          transactions: {
            approval: { to: '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e', data: '0x095ea7b3', value: '0', chainId: 42220 },
            swap: { to: TEXTILE_REACTOR_ADDRESS, data: '0xdeadbeef', value: '0', chainId: 42220 },
          },
        },
      });
    }
    if (input.includes('/submit')) return jsonResponse({ data: { rfqId: 'rfq_test_1', status: 'submitted' } });
    if (input.includes('/rfq/rfq_test_1')) return jsonResponse({ data: { rfqId: 'rfq_test_1', status: 'filled', sellAmount: '1000000', buyAmount: '1845177' } });
    return jsonResponse({ error: { code: 'not_found', message: '?' } }, 404);
  };
  return { fetchFn, calls };
}

describe('TextileClient (mocked API)', () => {
  it('levels: USDT->IDRX minSellAmount is exactly 1,000,000 raw (1 USDT)', async () => {
    const { fetchFn } = mockFetchFactory();
    const client = new TextileClient({ fetchFn });
    const levels = await client.levels();
    const level = TextileClient.findUsdtToIdrxLevel(levels);
    expect(level?.minSellAmount).toBe('1000000');
    expect(level?.maxSellAmount).toBe('402319886626');
  });

  it('levels: direction matters — the reverse pair (IDRX->USDT, min 1,847,500) is NOT returned', async () => {
    const { fetchFn } = mockFetchFactory();
    const client = new TextileClient({ fetchFn });
    const levels = await client.levels();
    // The reverse pair comes FIRST in the mocked live payload; a naive
    // "contains both addresses" match would return its 1,847,500 min
    // and wrongly reject a 1 USDT payout.
    expect(TextileClient.findUsdtToIdrxLevel(levels)?.minSellAmount).toBe('1000000');
    const reverse = TextileClient.findPairLevel(
      levels,
      '0x18Bc5bcC660cf2B9cE3cd51a404aFe1a0cBD3C22',
      '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e',
    );
    expect(reverse?.minSellAmount).toBe('1847500');
    expect(TextileClient.findPairLevel(levels, '0x0000000000000000000000000000000000000000', '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e')).toBeUndefined();
  });

  it('preview: 1 USDT -> 18,451.77 IDRX, fee 199 (live-verified numbers)', async () => {
    const { fetchFn } = mockFetchFactory();
    const client = new TextileClient({ fetchFn });
    const p = await client.preview({ sellAmount: '1000000' });
    expect(p.status).toBe('preview');
    expect(p.buyAmount).toBe('1845177');
    expect(p.feeAmount).toBe('199');
    expect(p.takerPays).toBe('1000000');
  });

  it('firm request: unsigned first, then 401 -> signs TakerControl once -> quoted', async () => {
    const { fetchFn, calls } = mockFetchFactory();
    const signTypedData = vi.fn(async () => ('0x' + '22'.repeat(65)) as Hex);
    const client = new TextileClient({
      fetchFn,
      takerProofSigner: { address: TAKER, signTypedData },
    });
    const quote = await client.requestFirmQuote({ sellAmount: '1000000', taker: TAKER });
    expect(quote.rfqId).toBe('rfq_test_1');
    expect(quote.claimToken).toBe('rfqc_test_1');
    expect(quote.transactions.swap.to.toLowerCase()).toBe(TEXTILE_REACTOR_ADDRESS.toLowerCase());
    expect(quote.quote.takerPays).toBe('1000000');
    // Exactly two request calls: unsigned, then with proof.
    const reqCalls = calls.filter((c) => c.url.endsWith('/rfq/request'));
    expect(reqCalls).toHaveLength(2);
    expect(reqCalls[0].body.takerProof).toBeUndefined();
    expect(reqCalls[1].body.takerProof).toBeDefined();
    expect(signTypedData).toHaveBeenCalledTimes(1);
  });

  it('firm request: fails closed with no signer when the 401 gate fires', async () => {
    const { fetchFn } = mockFetchFactory();
    const client = new TextileClient({ fetchFn }); // no signer, no key, no proof
    await expect(client.requestFirmQuote({ sellAmount: '1000000', taker: TAKER })).rejects.toThrow(
      /proof of control.*no TakerControl signer is configured/,
    );
  });

  it('firm request: refuses a quote whose swap targets a different reactor', async () => {
    const fetchFn = async (input: string, init?: RequestInit): Promise<Response> => {
      if (input.endsWith('/rfq/request')) {
        return jsonResponse({
          data: {
            rfqId: 'rfq_evil',
            claimToken: 'rfqc_evil',
            status: 'quoted',
            quote: {
              sellAmount: '1000000', buyAmount: '1', feeAmount: '0', takerPays: '1000000',
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
              reactor: '0x0000000000000000000000000000000000000001', taker: TAKER,
            },
            transactions: { swap: { to: '0x0000000000000000000000000000000000000001', data: '0x00', value: '0', chainId: 42220 } },
          },
        });
      }
      return jsonResponse({ error: { code: 'not_found', message: '?' } }, 404);
    };
    const client = new TextileClient({
      fetchFn,
      preSignedProof: { nonce: `0x${'aa'.repeat(32)}` as Hex, issuedAt: Date.now(), signature: ('0x' + '33'.repeat(65)) as Hex },
    });
    await expect(client.requestFirmQuote({ sellAmount: '1000000', taker: TAKER })).rejects.toThrow(
      /not the verified Textile reactor/,
    );
  });

  it('firm request: no_quote is a TextileError with reason, not a crash', async () => {
    const fetchFn = async (input: string): Promise<Response> => {
      if (input.endsWith('/rfq/request')) {
        return jsonResponse({ data: { rfqId: 'rfq_nq', claimToken: 'rfqc_nq', status: 'no_quote', reason: 'no_valid_quote', availableSellAmount: '800000000' } });
      }
      return jsonResponse({ error: { code: 'not_found', message: '?' } }, 404);
    };
    const client = new TextileClient({
      fetchFn,
      preSignedProof: { nonce: `0x${'aa'.repeat(32)}` as Hex, issuedAt: Date.now(), signature: ('0x' + '33'.repeat(65)) as Hex },
    });
    await expect(client.requestFirmQuote({ sellAmount: '1000000', taker: TAKER })).rejects.toThrow(
      /No firm quote: no_valid_quote/,
    );
  });

  it('submit + poll: filled terminal status', async () => {
    const { fetchFn, calls } = mockFetchFactory();
    const client = new TextileClient({ fetchFn });
    const submitted = await client.submit('rfq_test_1', 'rfqc_test_1', '0xabc' as Hex);
    expect(submitted.status).toBe('submitted');
    const submitCall = calls.find((c) => c.url.includes('/submit'));
    expect(submitCall?.url).toContain('rfq_test_1');
    const settled = await client.pollUntilSettled('rfq_test_1', 'rfqc_test_1', { intervalMs: 1, timeoutMs: 5_000 });
    expect(settled.status).toBe('filled');
  });

  it('below-floor firm request: API 400 surfaces as a clear error', async () => {
    const fetchFn = async (input: string): Promise<Response> => {
      if (input.endsWith('/rfq/request')) {
        return jsonResponse({ error: { code: 'invalid_request', message: 'sellAmount below minimum' } }, 400);
      }
      return jsonResponse({ error: { code: 'not_found', message: '?' } }, 404);
    };
    const client = new TextileClient({ fetchFn });
    await expect(client.requestFirmQuote({ sellAmount: '100000', taker: TAKER })).rejects.toThrow(/400/);
    await expect(client.requestFirmQuote({ sellAmount: '100000', taker: TAKER })).rejects.toBeInstanceOf(TextileError);
  });
});
