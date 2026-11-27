/**
 * onchain.ts — read-only preflight + tagged on-chain calls (Celo mainnet).
 *
 * Every transaction this agent sends is tagged with the ERC-8021
 * attribution suffix (tagCalldata) at the call site — approve (incl.
 * the USDT reset-to-0), swap, IDRX payout, ERC-8004 register.
 *
 * Preflight (read-only, public RPC — safe to run any time):
 * confirms the contracts the build depends on still have bytecode on
 * Celo mainnet, and re-reads IDRX/USDT decimals so a proxy upgrade
 * that changed them would fail loudly instead of silently mis-pricing.
 */
import {
  createPublicClient,
  decodeEventLog,
  encodeFunctionData,
  erc20Abi,
  http,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { celo } from 'viem/chains';
import {
  ERC20_ABI,
  ERC721_TRANSFER_EVENT,
  ERC8004_IDENTITY_ABI,
  ERC8004_IDENTITY_REGISTRY,
  IDRX_ADDRESS,
  IDRX_DECIMALS,
  TEXTILE_REACTOR_ADDRESS,
  USDT_ADDRESS,
  USDT_DECIMALS,
} from './config.js';
import { tagCalldata } from './attribution.js';
import type { TxSender } from './signer.js';

export function createPublicClientFor(rpcUrl: string): PublicClient {
  return createPublicClient({ chain: celo, transport: http(rpcUrl) }) as unknown as PublicClient;
}

export interface PreflightResult {
  chainId: number;
  contractsWithCode: Record<string, boolean>;
  usdtDecimals: number;
  idrxDecimals: number;
}

/** Read-only checks against the live chain. Throws on any mismatch. */
export async function preflightOnchain(
  pub: PublicClient,
  chainIdExpected = 42220,
): Promise<PreflightResult> {
  const chainId = await pub.getChainId();
  if (chainId !== chainIdExpected) {
    throw new Error(`Connected chain id is ${chainId}, expected Celo mainnet ${chainIdExpected}.`);
  }
  const addresses: Record<string, Address> = {
    USDT: USDT_ADDRESS,
    IDRX: IDRX_ADDRESS,
    TextileReactor: TEXTILE_REACTOR_ADDRESS,
    ERC8004IdentityRegistry: ERC8004_IDENTITY_REGISTRY,
  };
  const contractsWithCode: Record<string, boolean> = {};
  for (const [name, address] of Object.entries(addresses)) {
    const code = await pub.getBytecode({ address });
    contractsWithCode[name] = !!code && code !== '0x';
    if (!contractsWithCode[name]) {
      throw new Error(`Preflight failed: ${name} at ${address} has no bytecode on this chain.`);
    }
  }
  const usdtDecimals = await pub.readContract({
    address: USDT_ADDRESS,
    abi: ERC20_ABI,
    functionName: 'decimals',
  });
  const idrxDecimals = await pub.readContract({
    address: IDRX_ADDRESS,
    abi: ERC20_ABI,
    functionName: 'decimals',
  });
  if (usdtDecimals !== USDT_DECIMALS) {
    throw new Error(`USDT decimals changed: live ${usdtDecimals}, expected ${USDT_DECIMALS}. STOP — re-verify.`);
  }
  if (idrxDecimals !== IDRX_DECIMALS) {
    throw new Error(
      `IDRX decimals changed: live ${idrxDecimals}, expected ${IDRX_DECIMALS}. STOP — re-verify. ` +
        `The 2-decimal assumption is load-bearing for every amount in this demo.`,
    );
  }
  return { chainId, contractsWithCode, usdtDecimals, idrxDecimals };
}

export async function erc20Balance(pub: PublicClient, token: Address, owner: Address): Promise<bigint> {
  return pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [owner] });
}

export async function erc20Allowance(
  pub: PublicClient,
  token: Address,
  owner: Address,
  spender: Address,
): Promise<bigint> {
  return pub.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [owner, spender] });
}

export interface SentTx {
  hash: Hex;
  to: Address;
  purpose: string;
}

/**
 * Approve `amount` USDT to the reactor, tagged.
 * USDT-style tokens reject approve(non-zero -> non-zero): if the current
 * allowance is non-zero and short, FIRST send approve(reactor, 0) and
 * wait for its receipt, then approve the full amount. Each step waits
 * for its receipt — broadcasting approve + swap in the same block risks
 * the swap landing first and reverting (Textile docs).
 */
export async function approveUsdtToReactor(
  deps: { pub: PublicClient; sender: TxSender },
  opts: { reactor: Address; amount: bigint; attributionCode: string; approvalData?: Hex },
): Promise<SentTx[]> {
  const sent: SentTx[] = [];
  const allowance = await erc20Allowance(deps.pub, USDT_ADDRESS, deps.sender.address, opts.reactor);
  if (allowance >= opts.amount) return sent; // already covered — no tx needed
  if (allowance > 0n) {
    const resetData = tagCalldata(
      encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [opts.reactor, 0n] }),
      opts.attributionCode,
    );
    const resetHash = await deps.sender.sendTransaction({ to: USDT_ADDRESS, data: resetData, value: 0n });
    sent.push({ hash: resetHash, to: USDT_ADDRESS, purpose: 'approve-reset-to-0' });
    await deps.pub.waitForTransactionReceipt({ hash: resetHash });
  }
  // Prefer Textile's own approval calldata when supplied and valid;
  // otherwise build approve(reactor, takerPays) ourselves. A truncated
  // approval payload (bare selector) is never broadcast.
  let approveData: Hex;
  if (opts.approvalData && opts.approvalData.length >= 138) {
    approveData = opts.approvalData;
  } else {
    approveData = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'approve',
      args: [opts.reactor, opts.amount],
    });
  }
  const tagged = tagCalldata(approveData, opts.attributionCode);
  const hash = await deps.sender.sendTransaction({ to: USDT_ADDRESS, data: tagged, value: 0n });
  sent.push({ hash, to: USDT_ADDRESS, purpose: 'approve' });
  await deps.pub.waitForTransactionReceipt({ hash });
  return sent;
}

/** Broadcast the tagged Textile swap (transactions.swap, executeBatch). */
export async function broadcastSwap(
  deps: { pub: PublicClient; sender: TxSender },
  opts: { to: Address; data: Hex; value: bigint; attributionCode: string },
): Promise<Hex> {
  const tagged = tagCalldata(opts.data, opts.attributionCode);
  const hash = await deps.sender.sendTransaction({ to: opts.to, data: tagged, value: opts.value });
  const receipt = await deps.pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`Swap tx ${hash} landed with status ${receipt.status} — the swap did not settle.`);
  }
  return hash;
}

/** Tagged IDRX transfer to the recipient. Returns the tx hash. */
export async function payoutIdrx(
  deps: { pub: PublicClient; sender: TxSender },
  opts: { recipient: Address; amountRaw: bigint; attributionCode: string },
): Promise<Hex> {
  if (opts.recipient.toLowerCase() === deps.sender.address.toLowerCase()) {
    throw new Error('Payout recipient is the taker itself — paying yourself is self-trading and scores zero. Refusing.');
  }
  const data = tagCalldata(
    encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [opts.recipient, opts.amountRaw] }),
    opts.attributionCode,
  );
  const hash = await deps.sender.sendTransaction({ to: IDRX_ADDRESS, data, value: 0n });
  const receipt = await deps.pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`IDRX payout tx ${hash} landed with status ${receipt.status}.`);
  }
  return hash;
}

/**
 * Register the agent on the ERC-8004 Identity Registry (tagged).
 * `agentURI` should point at the agent's public metadata (e.g. the
 * GitHub repo / agent card). Returns { hash, agentId } — agentId is
 * read from the ERC-721 Transfer event in the receipt (mint to the
 * taker). UNCERTAINTY: the exact agentURI content/format the
 * hackathon expects is NOT specified in the verified rules; the
 * caller supplies it. Registration is a mainnet tx (faucet CELO gas).
 */
export async function registerAgent8004(
  deps: { pub: PublicClient; sender: TxSender },
  opts: { agentURI: string; attributionCode: string },
): Promise<{ hash: Hex; agentId: bigint | null }> {
  const data = tagCalldata(
    encodeFunctionData({ abi: ERC8004_IDENTITY_ABI, functionName: 'register', args: [opts.agentURI] }),
    opts.attributionCode,
  );
  const hash = await deps.sender.sendTransaction({ to: ERC8004_IDENTITY_REGISTRY, data, value: 0n });
  const receipt = await deps.pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`ERC-8004 register tx ${hash} landed with status ${receipt.status}.`);
  }
  let agentId: bigint | null = null;
  for (const log of receipt.logs) {
    try {
      const decoded = decodeEventLog({
        abi: [ERC721_TRANSFER_EVENT],
        data: log.data,
        topics: log.topics,
      });
      if (
        decoded.eventName === 'Transfer' &&
        (decoded.args as { from: Address; to: Address; tokenId: bigint }).to.toLowerCase() ===
          deps.sender.address.toLowerCase()
      ) {
        agentId = (decoded.args as { tokenId: bigint }).tokenId;
      }
    } catch {
      // Not a Transfer log from this registry — ignore.
    }
  }
  return { hash, agentId };
}
