import { describe, expect, it } from 'vitest';
import { encodeFunctionData } from 'viem';
import {
  CELO_CHAIN_ID,
  ERC8004_IDENTITY_REGISTRY,
  IDRX_ADDRESS,
  IDRX_DECIMALS,
  MIN_SELL_USDT_RAW,
  TEXTILE_REACTOR_ADDRESS,
  USDT_ADDRESS,
  USDT_DECIMALS,
  loadConfig,
  ERC8004_IDENTITY_ABI,
} from '../src/config.js';

describe('config — verified constants (do not change from memory)', () => {
  it('chain, tokens, reactor, registry match the verification log', () => {
    expect(CELO_CHAIN_ID).toBe(42220);
    expect(USDT_ADDRESS).toBe('0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e');
    expect(IDRX_ADDRESS).toBe('0x18Bc5bcC660cf2B9cE3cd51a404aFe1a0cBD3C22');
    expect(TEXTILE_REACTOR_ADDRESS).toBe('0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3');
    expect(ERC8004_IDENTITY_REGISTRY).toBe('0x8004A169FB4a3325136EB29fA0ceB6D2e539a432');
  });

  it('decimals: USDT 6, IDRX 2 — the trap is encoded', () => {
    expect(USDT_DECIMALS).toBe(6);
    expect(IDRX_DECIMALS).toBe(2);
  });

  it('floor is exactly 1 USDT in raw units', () => {
    expect(MIN_SELL_USDT_RAW).toBe(1_000_000n);
  });

  it('ERC-8004 register(string) encodes to selector 0xf2c298be', () => {
    const data = encodeFunctionData({
      abi: ERC8004_IDENTITY_ABI,
      functionName: 'register',
      args: ['https://github.com/elguse/celo-freelancer-payout-agent'],
    });
    expect(data.slice(0, 10)).toBe('0xf2c298be');
  });

  it('loadConfig defaults to the placeholder code + tester taker', () => {
    const cfg = loadConfig({});
    expect(cfg.attributionCode).toBe('celo_test1234');
    expect(cfg.takerAddress).toBe('0x4758E33dF536bF641BAE5F64963B6Aa88347e2C4');
    expect(cfg.rpcUrl).toBe('https://forno.celo.org');
    expect(cfg.textileApiBase).toBe('https://api.textilecredit.com/v2');
  });

  it('loadConfig rejects a malformed attribution code', () => {
    expect(() => loadConfig({ ATTRIBUTION_CODE: 'CEL0_BAD!' })).toThrow(/not a valid attribution code/);
    expect(() => loadConfig({ TAKER_ADDRESS: '0x123' })).toThrow(/not an address/);
  });
});
