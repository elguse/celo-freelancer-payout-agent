/**
 * config.ts — every constant in this file is copied from the verified
 * sources in ~/workspace/celo-hackathon/ (VERIFY-LOG.md, verify-onchain.md,
 * verify-textile-api.md). Do NOT change an address/amount/URL from memory:
 * re-read it from those files (or a live re-verification) first.
 *
 * Verified values (28 Nov 2026, Forno blocks 83,918,550–83,918,599):
 * - Celo mainnet chain id 42220; RPC https://forno.celo.org
 * - USDT 0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e, 6 decimals
 * - IDRX 0x18Bc5bcC660cf2B9cE3cd51a404aFe1a0cBD3C22, **2 decimals**
 * - Textile LimitOrderReactor 0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3
 * - ERC-8004 Identity Registry 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432
 * - Textile v2 RFQ API https://api.textilecredit.com/v2
 * - USDT->IDRX floor: minSellAmount exactly 1 USDT = 1_000_000 raw
 *   (live-verified via GET /v2/rfq/levels?chainId=42220)
 * - Tester / payout wallet 0x4758E33dF536bF641BAE5F64963B6Aa88347e2C4
 */
import type { Address, Hex } from 'viem';

export const CELO_CHAIN_ID = 42220 as const;
export const CELO_RPC_URL = 'https://forno.celo.org';
export const TEXTILE_API_BASE = 'https://api.textilecredit.com/v2';

export const USDT_ADDRESS = '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e' as Address;
export const IDRX_ADDRESS = '0x18Bc5bcC660cf2B9cE3cd51a404aFe1a0cBD3C22' as Address;
export const TEXTILE_REACTOR_ADDRESS =
  '0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3' as Address;
export const ERC8004_IDENTITY_REGISTRY =
  '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432' as Address;
/** Reputation Registry — live, but not used by this build. Kept for reference. */
export const ERC8004_REPUTATION_REGISTRY =
  '0x8004BAa17C55a88189AE136b182e5fdA19dE9b63' as Address;

export const USDT_DECIMALS = 6 as const;
/**
 * THE DECIMALS TRAP: IDRX has 2 decimals, not 6 or 18.
 * 1 IDRX = 100 raw units. Every conversion in amounts.ts goes through
 * this constant; never hard-code a scale elsewhere.
 */
export const IDRX_DECIMALS = 2 as const;

/** Hard Textile RFQ floor for USDT->IDRX: exactly 1 USDT, in raw units. */
export const MIN_SELL_USDT_RAW = 1_000_000n;

/** Textile client timeout: worst-case server hold ~70s, so 75s (docs). */
export const TEXTILE_CLIENT_TIMEOUT_MS = 75_000;
/** Quote TTL: 60s by default; expiresAt is the accept cutoff. */
export const QUOTE_TTL_MS = 60_000;
/** Max outstanding RFQs per taker (keyless path). */
export const MAX_OUTSTANDING_RFQS = 4;

/** Tester / payout wallet (EVM, works on Celo). Verified empty on Celo
 *  28 Nov ~06:00 WIB (CELO 0, USDT 0, IDRX 0) — funding is a parent/user
 *  step, see README.md. */
export const TESTER_WALLET = '0x4758E33dF536bF641BAE5F64963B6Aa88347e2C4' as Address;

/**
 * Attribution code placeholder for LOCAL DEVELOPMENT ONLY.
 * Per celo-org/attribution-tags BUILDERS.md, local dev uses
 * `celo_test1234`. The assigned code comes from Loops registration AFTER
 * the public GitHub repo exists (derived from the `owner/repo` slug via
 * codeFromRepo()). Live mode REFUSES to run with this placeholder —
 * see attribution.ts — because a tx sent before the assigned code is
 * wired in cannot be re-tagged later.
 */
export const ATTRIBUTION_PLACEHOLDER = 'celo_test1234' as const;

/** `celo_` + exactly 12 lowercase hex chars. */
export const ATTRIBUTION_CODE_RE = /^celo_[0-9a-f]{12}$/;

export interface AgentConfig {
  rpcUrl: string;
  textileApiBase: string;
  attributionCode: string;
  githubRepo?: string;
  takerAddress: Address;
  textileApiKey?: string;
  /** Path to a pre-signed TakerControl proof JSON (parent wallet tooling). */
  takerProofJsonPath?: string;
}

/**
 * Load config from the environment. Throws on a missing/invalid
 * attribution code so a misconfigured run fails loudly, never silently
 * untagged. The placeholder is allowed here (dry-run / tests need it);
 * live mode rejects it separately in attribution.assertLiveAttributionCode().
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const attributionCode = (env.ATTRIBUTION_CODE ?? ATTRIBUTION_PLACEHOLDER).trim();
  if (!/^[a-z0-9_]{1,32}$/.test(attributionCode)) {
    throw new Error(
      `ATTRIBUTION_CODE ${JSON.stringify(attributionCode)} is not a valid ` +
        `attribution code (must match /^[a-z0-9_]{1,32}$/).`,
    );
  }
  const takerAddress = (env.TAKER_ADDRESS ?? TESTER_WALLET) as Address;
  if (!/^0x[0-9a-fA-F]{40}$/.test(takerAddress)) {
    throw new Error(`TAKER_ADDRESS ${JSON.stringify(takerAddress)} is not an address.`);
  }
  return {
    rpcUrl: env.RPC_URL ?? CELO_RPC_URL,
    textileApiBase: env.TEXTILE_API_BASE ?? TEXTILE_API_BASE,
    attributionCode,
    githubRepo: env.GITHUB_REPO?.trim() || undefined,
    takerAddress,
    textileApiKey: env.TEXTILE_API_KEY?.trim() || undefined,
    takerProofJsonPath: env.TAKER_PROOF_JSON?.trim() || undefined,
  };
}

/** Minimal ERC-20 ABI (allowance / approve / transfer / balanceOf / decimals). */
export const ERC20_ABI = [
  {
    type: 'function',
    name: 'allowance',
    stateMutability: 'view',
    inputs: [
      { name: 'owner', type: 'address' },
      { name: 'spender', type: 'address' },
    ],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'approve',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'spender', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
  {
    type: 'function',
    name: 'transfer',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'to', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'decimals',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint8' }],
  },
] as const;

/**
 * ERC-8004 Identity Registry — minimal ABI.
 * register(string agentURI) returns (uint256 agentId), selector 0xf2c298be
 * (EIP-8004; verified live: registry name "AgentIdentity", symbol "AGENT",
 * version "2.0.0"). The function was NOT called during verification
 * (state-changing); this ABI is used only by the live `register-agent`
 * command, after funding.
 */
export const ERC8004_IDENTITY_ABI = [
  {
    type: 'function',
    name: 'register',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'agentURI', type: 'string' }],
    outputs: [{ name: 'agentId', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'name',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'string' }],
  },
  {
    type: 'function',
    name: 'getVersion',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'string' }],
  },
] as const;

/** ERC-721 Transfer event — used to read the agentId out of a register receipt. */
export const ERC721_TRANSFER_EVENT = {
  type: 'event',
  name: 'Transfer',
  inputs: [
    { name: 'from', type: 'address', indexed: true },
    { name: 'to', type: 'address', indexed: true },
    { name: 'tokenId', type: 'uint256', indexed: true },
  ],
} as const;

export type { Hex };
