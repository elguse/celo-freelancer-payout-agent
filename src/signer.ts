/**
 * signer.ts — wallet / transaction-sender abstractions.
 *
 * The agent never embeds a private key. Live signing comes from ONE of:
 *  (a) TAKER_PRIVATE_KEY in the environment at runtime (dedicated
 *      agent/tester wallet only; the key is never written to disk by
 *      this code), or
 *  (b) an injected signer object supplied by the parent's wallet
 *      tooling, implementing TxSender / TakerProofSigner.
 *
 * The TakerControl proof is a separate injected dependency from the
 * on-chain tx sender on purpose: the parent may supply the off-chain
 * proof from its wallet tooling while the agent wallet key signs the
 * on-chain txs — or vice versa. See takerProof.ts for the exact
 * EIP-712 payload that needs signing.
 */
import { createWalletClient, http, type Address, type Hex, type WalletClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { celo } from 'viem/chains';
import type { TakerProofSigner } from './takerProof.js';

/** Minimal interface for broadcasting tagged on-chain transactions. */
export interface TxSender {
  readonly address: Address;
  sendTransaction(tx: { to: Address; data: Hex; value: bigint }): Promise<Hex>;
}

/** A viem wallet client wrapped as a TxSender + TakerProofSigner. */
export class ViemWalletSender implements TxSender, TakerProofSigner {
  readonly address: Address;
  private readonly wallet: WalletClient;

  constructor(wallet: WalletClient, address: Address) {
    this.wallet = wallet;
    this.address = address;
  }

  async sendTransaction(tx: { to: Address; data: Hex; value: bigint }): Promise<Hex> {
    return this.wallet.sendTransaction({
      account: this.address,
      chain: celo,
      to: tx.to,
      data: tx.data,
      value: tx.value,
    });
  }

  async signTypedData(args: {
    domain: { name: string; version: string; chainId: number };
    types: Record<string, Array<{ name: string; type: string }>>;
    primaryType: string;
    message: Record<string, unknown>;
  }): Promise<Hex> {
    // Cast: viem's WalletClient.signTypedData is generic over the
    // concrete typed-data shape; this wrapper is intentionally shape-agnostic.
    const sign = this.wallet.signTypedData as unknown as (args: unknown) => Promise<Hex>;
    return sign({
      account: this.address,
      domain: args.domain,
      types: args.types,
      primaryType: args.primaryType,
      message: args.message,
    });
  }
}

/**
 * Build a live sender from TAKER_PRIVATE_KEY (env, transient).
 * Throws if the key is absent — live mode fails closed rather than
 * pretending to sign. The derived address must match the configured
 * taker address; a mismatch is a hard error (a quote is bound to the
 * taker that requested it).
 */
export function createSenderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  rpcUrl: string,
  expectedTaker?: Address,
): ViemWalletSender {
  const key = env.TAKER_PRIVATE_KEY?.trim();
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new Error(
      'Live mode needs a signing key: set TAKER_PRIVATE_KEY in the environment ' +
        '(dedicated agent/tester wallet only), or run a no-key mode ' +
        '(preview / dry-run / request-signature). No private key is stored in this repo.',
    );
  }
  const account = privateKeyToAccount(key as Hex);
  if (expectedTaker && account.address.toLowerCase() !== expectedTaker.toLowerCase()) {
    throw new Error(
      `TAKER_PRIVATE_KEY belongs to ${account.address}, but the configured taker is ` +
        `${expectedTaker}. The RFQ is bound to the taker that requests it — fix the key or the taker address.`,
    );
  }
  const wallet = createWalletClient({ account, chain: celo, transport: http(rpcUrl) });
  return new ViemWalletSender(wallet, account.address);
}

/** Test/demo helper: a sender backed by a throwaway in-memory key. */
export function createTestSender(privateKey: Hex, rpcUrl = 'http://127.0.0.1:8545'): ViemWalletSender {
  const account = privateKeyToAccount(privateKey);
  const wallet = createWalletClient({ account, chain: celo, transport: http(rpcUrl) });
  return new ViemWalletSender(wallet, account.address);
}
