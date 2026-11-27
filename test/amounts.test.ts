import { describe, expect, it } from 'vitest';
import {
  assertAtOrAboveFloor,
  assertQuoteAmountsSane,
  formatRawToDecimal,
  idrxToRaw,
  parseDecimalToRaw,
  rawToIdrx,
  rawToUsdt,
  usdtToRaw,
} from '../src/amounts.js';
import { AmountError } from '../src/amounts.js';

describe('USDT (6dp)', () => {
  it('1 USDT = 1,000,000 raw', () => {
    expect(usdtToRaw('1')).toBe(1_000_000n);
    expect(usdtToRaw('1.50')).toBe(1_500_000n);
    expect(usdtToRaw('0.10')).toBe(100_000n);
    expect(usdtToRaw('2.50')).toBe(2_500_000n);
  });
  it('round-trips exactly', () => {
    expect(rawToUsdt(1_845_177n)).toBe('1.845177');
    expect(rawToUsdt(1_000_000n)).toBe('1');
    expect(rawToUsdt(100_000n)).toBe('0.1');
  });
  it('rejects floats / excess precision / negatives', () => {
    expect(() => usdtToRaw('1.1234567')).toThrow(AmountError); // 7dp > 6dp
    expect(() => usdtToRaw('-1')).toThrow(AmountError);
    expect(() => usdtToRaw('abc')).toThrow(AmountError);
    expect(() => usdtToRaw('')).toThrow(AmountError);
  });
});

describe('IDRX (2dp) — the decimals trap', () => {
  it('1 IDRX = 100 raw, NOT 1e6 or 1e18', () => {
    expect(idrxToRaw('1')).toBe(100n);
    expect(idrxToRaw('18451.77')).toBe(1_845_177n);
    expect(idrxToRaw('0.01')).toBe(1n);
  });
  it('live-verified preview: 1,845,177 raw = 18,451.77 IDRX', () => {
    expect(rawToIdrx(1_845_177n)).toBe('18451.77');
    expect(rawToIdrx(100n)).toBe('1');
    expect(rawToIdrx(1n)).toBe('0.01');
  });
  it('rejects 3+ decimal places (IDRX cannot represent them)', () => {
    expect(() => idrxToRaw('1.005')).toThrow(AmountError);
    expect(() => idrxToRaw('18451.771')).toThrow(AmountError);
  });
  it('parse/format are exact inverses, no float involved', () => {
    for (const s of ['0', '0.01', '1', '18.45', '18451.77', '9990000053.19']) {
      expect(rawToIdrx(idrxToRaw(s))).toBe(s);
    }
    expect(formatRawToDecimal(999000005319n, 2)).toBe('9990000053.19'); // live totalSupply
  });
});

describe('hard floor (1 USDT)', () => {
  it('accepts exactly 1 USDT', () => {
    expect(() => assertAtOrAboveFloor(1_000_000n)).not.toThrow();
    expect(() => assertAtOrAboveFloor(5_000_000n)).not.toThrow();
  });
  it('rejects anything below — including the 0.10 USDT faucet amount', () => {
    expect(() => assertAtOrAboveFloor(999_999n)).toThrow(/below the Textile hard floor/);
    expect(() => assertAtOrAboveFloor(100_000n)).toThrow(/0.1 USDT is below/);
    expect(() => assertAtOrAboveFloor(0n)).toThrow(AmountError);
  });
});

describe('quote sanity', () => {
  it('accepts a sane quote (live preview shape: sell 1M, pays 1M, buys 1845177)', () => {
    expect(() => assertQuoteAmountsSane(1_000_000n, 1_000_000n, 1_845_177n)).not.toThrow();
  });
  it('rejects takerPays above the sell cap', () => {
    expect(() => assertQuoteAmountsSane(1_000_000n, 1_000_001n, 1_845_177n)).toThrow(/exceeds the requested sell cap/);
  });
  it('rejects a zero buyAmount', () => {
    expect(() => assertQuoteAmountsSane(1_000_000n, 1_000_000n, 0n)).toThrow(/buys nothing/);
  });
  it('parseDecimalToRaw rejects non-string-safe input', () => {
    expect(() => parseDecimalToRaw('1e6', 6, 'USDT')).toThrow(AmountError);
  });
});
