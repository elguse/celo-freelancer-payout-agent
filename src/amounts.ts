/**
 * amounts.ts — USDT (6dp) / IDRX (2dp) conversions.
 *
 * THE DECIMALS TRAP: IDRX has 2 decimals — 1 IDRX = 100 raw units.
 * USDT has 6 decimals — 1 USDT = 1,000,000 raw units.
 * All parsing is exact decimal-string math on bigint. Floating point is
 * never used for money: `parseFloat("1.005") * 1e6` style code is banned
 * here by construction (inputs are strings, parsed digit by digit).
 */
import { IDRX_DECIMALS, MIN_SELL_USDT_RAW, USDT_DECIMALS } from './config.js';

export class AmountError extends Error {}

/** Parse an exact decimal string into raw units at `decimals` places. */
export function parseDecimalToRaw(value: string, decimals: number, label: string): bigint {
  const s = value.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) {
    throw new AmountError(
      `${label}: ${JSON.stringify(value)} is not a non-negative decimal string ` +
        `(use a string like "1" or "1.50", never a float).`,
    );
  }
  const [whole, frac = ''] = s.split('.');
  if (frac.length > decimals) {
    throw new AmountError(
      `${label}: ${JSON.stringify(value)} has more than ${decimals} decimal ` +
        `places, which ${label} cannot represent exactly.`,
    );
  }
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0');
}

/** Format raw units back to an exact decimal string at `decimals` places. */
export function formatRawToDecimal(raw: bigint, decimals: number): string {
  if (raw < 0n) throw new AmountError('Cannot format a negative raw amount.');
  const scale = 10n ** BigInt(decimals);
  const whole = raw / scale;
  const frac = (raw % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return frac === '' ? whole.toString() : `${whole}.${frac}`;
}

/** "1" / "1.50" USDT -> raw (6dp). */
export function usdtToRaw(usdt: string): bigint {
  return parseDecimalToRaw(usdt, USDT_DECIMALS, 'USDT');
}

/** Raw USDT (6dp) -> "1.5" etc. */
export function rawToUsdt(raw: bigint): string {
  return formatRawToDecimal(raw, USDT_DECIMALS);
}

/** "18451.77" IDRX -> raw (2dp). 1 IDRX = 100 raw. */
export function idrxToRaw(idrx: string): bigint {
  return parseDecimalToRaw(idrx, IDRX_DECIMALS, 'IDRX');
}

/** Raw IDRX (2dp) -> human string. E.g. 1845177n -> "18451.77". */
export function rawToIdrx(raw: bigint): string {
  return formatRawToDecimal(raw, IDRX_DECIMALS);
}

/**
 * Enforce the HARD Textile floor: USDT->IDRX minSellAmount is exactly
 * 1 USDT (1_000_000 raw), live-verified. Below the floor the firm
 * /request call is rejected with HTTP 400 — fail here, before any
 * network call, with a plain message.
 */
export function assertAtOrAboveFloor(sellAmountRaw: bigint): void {
  if (sellAmountRaw < MIN_SELL_USDT_RAW) {
    throw new AmountError(
      `Sell amount ${rawToUsdt(sellAmountRaw)} USDT is below the Textile ` +
        `hard floor of ${rawToUsdt(MIN_SELL_USDT_RAW)} USDT ` +
        `(${MIN_SELL_USDT_RAW} raw) for USDT->IDRX on Celo mainnet. ` +
        `Demo amount must be >= 1 USDT; the 0.10 USDT faucet amount cannot fund a swap.`,
    );
  }
}

/**
 * Sanity-check a firm quote against the request: takerPays must be
 * positive and never exceed the requested sell cap (docs: "Never more
 * than the sellAmount you requested"), buyAmount must be positive.
 * Throws AmountError on any violation — a bad quote is never executed.
 */
export function assertQuoteAmountsSane(
  sellAmountRaw: bigint,
  takerPaysRaw: bigint,
  buyAmountRaw: bigint,
): void {
  if (buyAmountRaw <= 0n) {
    throw new AmountError(`Quote buyAmount is ${buyAmountRaw} raw — a quote that buys nothing must never be executed.`);
  }
  if (takerPaysRaw <= 0n) {
    throw new AmountError(`Quote takerPays is ${takerPaysRaw} raw — nothing to approve/swap.`);
  }
  if (takerPaysRaw > sellAmountRaw) {
    throw new AmountError(
      `Quote takerPays ${rawToUsdt(takerPaysRaw)} USDT exceeds the requested ` +
        `sell cap ${rawToUsdt(sellAmountRaw)} USDT. Refusing to execute.`,
    );
  }
}
