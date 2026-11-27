#!/usr/bin/env node
/**
 * cli.ts — freelancer-payout agent CLI.
 *
 *   payout-agent preview [--amount 1]
 *       Levels + indicative preview. No auth, no signature, no tx.
 *
 *   payout-agent request-signature [--taker 0x...] [--out taker-proof.json]
 *       Print the EXACT EIP-712 TakerControl challenge the taker wallet
 *       must sign (domain, types, message) and save it to a file.
 *       The parent's wallet tooling signs it and hands back
 *       { nonce, issuedAt, signature }; re-run payout with
 *       --taker-proof <file>. No key, no tx, nothing signed here.
 *
 *   payout-agent payout --recipient 0x... [--amount 1]
 *       [--confirm-recipient-independent] [--dry-run] [--out summary.json]
 *       [--taker-proof <file>] [--payout-idrx <amount>]
 *       Full flow: preview -> firm RFQ -> approve -> swap -> submit/poll
 *       -> IDRX payout. Live mode sends REAL mainnet txs with REAL
 *       USDT (>= 1) — it refuses to run with the placeholder attribution
 *       code, with a recipient == taker, or without the independence
 *       attestation. --dry-run runs the identical pipeline on mocks.
 *
 *   payout-agent register-agent --agent-uri <uri>
 *       Register the agent on the ERC-8004 Identity Registry (tagged
 *       mainnet tx). Needs TAKER_PRIVATE_KEY + faucet CELO.
 *
 *   payout-agent verify-tx --hash 0x...
 *       Decode the attribution codes on a past tx (read-only).
 *
 * Environment: see .env.example. No private key is ever written to disk
 * by this CLI; TAKER_PRIVATE_KEY is read from the environment only.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createPublicClient, http, type Address, type Hex } from 'viem';
import { celo } from 'viem/chains';
import { verifyTx } from '@celo/attribution-tags';
import { CELO_CHAIN_ID, loadConfig } from './config.js';
import { rawToIdrx, rawToUsdt } from './amounts.js';
import { assertLiveAttributionCode } from './attribution.js';
import { createPublicClientFor, preflightOnchain, registerAgent8004 } from './onchain.js';
import { createSenderFromEnv } from './signer.js';
import { buildTakerControlChallenge, parseTakerProof, type TakerProof } from './takerProof.js';
import { TextileClient } from './textile.js';
import { runPayout, type PayoutSummary } from './payout.js';
import { createDryRunDeps } from './dryRun.js';

type Args = Record<string, string | boolean>;

function parseArgs(argv: string[]): Args {
  const args: Args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    } else if (!args._cmd) {
      args._cmd = a;
    }
  }
  return args;
}

function usage(): never {
  console.log(`
Freelancer-payout agent — Celo Track 1 (USDT -> IDRX via Textile FX)

  payout-agent preview [--amount 1]
  payout-agent request-signature [--taker 0x...] [--out taker-proof-challenge.json]
  payout-agent payout --recipient 0x... [--amount 1] [--confirm-recipient-independent]
                      [--dry-run] [--out payout-summary.json]
                      [--taker-proof <file>] [--payout-idrx <amount>]
  payout-agent register-agent --agent-uri <uri>
  payout-agent verify-tx --hash 0x...

See README.md for the full demo runbook. Live payout sends real mainnet txs.
`);
  process.exit(2);
}

function loadTakerProof(path: string): TakerProof {
  return parseTakerProof(JSON.parse(readFileSync(path, 'utf8')));
}

function printSummary(summary: PayoutSummary): void {
  console.log('\n=== PAYOUT VERIFICATION SUMMARY ===');
  console.log(`mode:              ${summary.mode}`);
  console.log(`chain:             Celo mainnet (${summary.chainId})`);
  console.log(`taker:             ${summary.taker}`);
  console.log(`recipient:         ${summary.recipient}`);
  console.log(`sold:              ${summary.sellAmountUsdt} USDT (${summary.sellAmountRaw} raw)`);
  console.log(`rfqId:             ${summary.rfqId}`);
  console.log(`bought:            ${summary.buyAmountIdrx} IDRX (${summary.buyAmountRaw} raw)`);
  console.log(`fee:               ${summary.feeAmountRaw} raw (takerPays ${summary.takerPaysRaw} raw)`);
  console.log(`attribution code:  ${summary.attributionCode}`);
  console.log(`approve txs:       ${summary.approveTxHashes.join(', ') || '(none needed)'}`);
  console.log(`swap tx:           ${summary.swapTxHash}`);
  console.log(`rfq status:        ${summary.rfqStatus}`);
  console.log(`payout tx:         ${summary.payoutTxHash}`);
  console.log(`paid out:          ${summary.payoutAmountIdrx} IDRX (${summary.payoutAmountRaw} raw)`);
  console.log(`taker IDRX:        ${rawToIdrx(BigInt(summary.idrxBalanceBeforeRaw))} -> ${rawToIdrx(BigInt(summary.idrxBalanceAfterRaw))}`);
  console.log(`recipient IDRX:    ${rawToIdrx(BigInt(summary.recipientIdrxBeforeRaw))} -> ${rawToIdrx(BigInt(summary.recipientIdrxAfterRaw))}`);
  console.log('====================================\n');
  console.log('Verify on Celoscan: https://celoscan.io/tx/' + summary.swapTxHash);
  console.log('                    https://celoscan.io/tx/' + summary.payoutTxHash);
}

async function cmdPreview(args: Args): Promise<void> {
  const config = loadConfig();
  const amount = String(args.amount ?? process.env.PAYOUT_AMOUNT_USDT ?? '1');
  const client = new TextileClient({ baseUrl: config.textileApiBase, apiKey: config.textileApiKey });
  const levels = await client.levels(CELO_CHAIN_ID);
  const level = TextileClient.findUsdtToIdrxLevel(levels);
  console.log(`USDT->IDRX levels (chain ${CELO_CHAIN_ID}):`);
  console.log(`  minSellAmount: ${level?.minSellAmount ?? '(not parsed)'} raw` +
    (level?.minSellAmount ? ` = ${rawToUsdt(BigInt(level.minSellAmount as string))} USDT` : ''));
  console.log(`  maxSellAmount: ${level?.maxSellAmount ?? '(not parsed)'}`);
  const { usdtToRaw } = await import('./amounts.js');
  const preview = await client.preview({ sellAmount: usdtToRaw(amount).toString() });
  console.log(`preview ${amount} USDT -> ${rawToIdrx(BigInt(preview.buyAmount))} IDRX ` +
    `(fee ${preview.feeAmount} raw, takerPays ${rawToUsdt(BigInt(preview.takerPays))} USDT, status ${preview.status})`);
}

async function cmdRequestSignature(args: Args): Promise<void> {
  const config = loadConfig();
  const taker = (String(args.taker ?? config.takerAddress)) as Address;
  const challenge = buildTakerControlChallenge(taker, CELO_CHAIN_ID);
  const out = String(args.out ?? 'taker-proof-challenge.json');
  // BigInts (chainId, issuedAt) serialise as JSON numbers for the file.
  const serialised = JSON.stringify(challenge, (_k, v) => (typeof v === 'bigint' ? Number(v) : v), 2);
  writeFileSync(out, serialised + '\n');
  console.log('TakerControl challenge written to ' + out);
  console.log(serialised);
  console.log(`
WHAT NEEDS SIGNING — hand this to the taker wallet (parent wallet tooling):
  EIP-712 typed data, primary type "TakerControl".
  domain:  { name: "Textile Taker Control", version: "1", chainId: 42220 }
  message: taker=${taker} (must recover to this address)
           chainId=42220, nonce=${challenge.message.nonce},
           issuedAt=${challenge.message.issuedAt} (Unix MILLISECONDS)
  This signature moves NO funds and approves NOTHING. It is valid for
  60 seconds from issuedAt — sign it promptly, then re-run:
    payout-agent payout --recipient 0x... --amount 1 --taker-proof <signed-proof.json>
  where <signed-proof.json> is {"nonce": ..., "issuedAt": ..., "signature": "0x..."}.
  One proof covers ~12 h of firm requests for this taker + chain.`);
}

async function cmdPayout(args: Args): Promise<void> {
  const config = loadConfig();
  const dryRun = Boolean(args['dry-run']);
  const recipient = String(args.recipient ?? '');
  if (!recipient) {
    console.error('ERROR: --recipient 0x... is required (a wallet OUTSIDE the team).');
    usage();
  }
  const amount = String(args.amount ?? process.env.PAYOUT_AMOUNT_USDT ?? '1');
  const outPath = String(args.out ?? 'payout-summary.json');

  if (dryRun) {
    console.log('DRY RUN — mocked Textile + mocked chain. No mainnet, no signature, no funds.');
    const deps = createDryRunDeps(config.takerAddress);
    const summary = await runPayout(deps, {
      amountUsdt: amount,
      recipient: recipient as Address,
      confirmRecipientIndependent: Boolean(args['confirm-recipient-independent']),
      payoutIdrxAmount: args['payout-idrx'] ? String(args['payout-idrx']) : undefined,
      attributionCode: config.attributionCode,
      githubRepo: config.githubRepo,
      live: false,
    });
    printSummary(summary);
    writeFileSync(outPath, JSON.stringify(summary, null, 2) + '\n');
    console.log(`Summary written to ${outPath} (dry-run; hashes are fake).`);
    // Prove the mock txs carried the tag: every sent tx must decode to our code.
    const { decodeCalldataCodes } = await import('./attribution.js');
    for (const tx of deps.sender.sent) {
      const codes = decodeCalldataCodes(tx.data);
      if (!codes?.includes(config.attributionCode)) {
        throw new Error(`DRY-RUN CHECK FAILED: tx to ${tx.to} carries no attribution suffix (codes: ${codes}).`);
      }
    }
    console.log(`Tag check passed: all ${deps.sender.sent.length} dry-run txs carry "${config.attributionCode}".`);
    return;
  }

  // ---- LIVE ----
  console.log('LIVE RUN — Celo mainnet. Real USDT, real txs. Press Ctrl-C now to abort.');
  assertLiveAttributionCode(config.attributionCode, config.githubRepo);
  const takerProof = args['taker-proof'] ? loadTakerProof(String(args['taker-proof'])) : undefined;
  const sender = createSenderFromEnv(process.env, config.rpcUrl, config.takerAddress);
  const pub = createPublicClientFor(config.rpcUrl);
  const textile = new TextileClient({
    baseUrl: config.textileApiBase,
    apiKey: config.textileApiKey,
    takerProofSigner: sender,
    preSignedProof: takerProof,
  });
  const summary = await runPayout(
    { textile, pub, sender },
    {
      amountUsdt: amount,
      recipient: recipient as Address,
      confirmRecipientIndependent: Boolean(args['confirm-recipient-independent']),
      payoutIdrxAmount: args['payout-idrx'] ? String(args['payout-idrx']) : undefined,
      attributionCode: config.attributionCode,
      githubRepo: config.githubRepo,
      live: true,
    },
  );
  printSummary(summary);
  writeFileSync(outPath, JSON.stringify(summary, null, 2) + '\n');
  console.log(`Summary written to ${outPath}.`);
  // Close the loop (BUILDERS.md): verify the tag is really on-chain.
  const client = createPublicClient({ chain: celo, transport: http(config.rpcUrl) });
  for (const hash of [summary.swapTxHash, summary.payoutTxHash]) {
    const decoded = await verifyTx({ client, hash });
    console.log(`verifyTx ${hash}: ${decoded ? JSON.stringify(decoded.codes) : 'UNTAGGED (null)'}`);
    if (!decoded?.codes.includes(config.attributionCode)) {
      console.error(`WARNING: ${hash} does not decode to the assigned code on-chain. Record this in VERIFY-LOG.md.`);
    }
  }
}

async function cmdRegisterAgent(args: Args): Promise<void> {
  const config = loadConfig();
  const agentURI = String(args['agent-uri'] ?? '');
  if (!agentURI) {
    console.error('ERROR: --agent-uri <uri> is required (e.g. the public GitHub repo URL).');
    usage();
  }
  assertLiveAttributionCode(config.attributionCode, config.githubRepo);
  const sender = createSenderFromEnv(process.env, config.rpcUrl, config.takerAddress);
  const pub = createPublicClientFor(config.rpcUrl);
  const pre = await preflightOnchain(pub, CELO_CHAIN_ID);
  console.log(`Preflight OK: chain ${pre.chainId}, registry live.`);
  const { hash, agentId } = await registerAgent8004(
    { pub, sender },
    { agentURI, attributionCode: config.attributionCode },
  );
  console.log(`ERC-8004 registered: tx ${hash}`);
  console.log(`agentId: ${agentId === null ? '(could not parse from receipt — check Celoscan)' : agentId.toString()}`);
  console.log(`Verify: https://celoscan.io/tx/${hash}`);
  console.log(`Registry: https://celoscan.io/address/${'0x8004A169FB4a3325136EB29fA0ceB6D2e539a432'}`);
}

async function cmdVerifyTx(args: Args): Promise<void> {
  const config = loadConfig();
  const hash = String(args.hash ?? '');
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) {
    console.error('ERROR: --hash 0x... (64 hex chars) is required.');
    usage();
  }
  const client = createPublicClient({ chain: celo, transport: http(config.rpcUrl) });
  const decoded = await verifyTx({ client, hash: hash as Hex });
  console.log(decoded ? `codes: ${decoded.codes.join(', ')} (schema ${decoded.schemaId})` : 'UNTAGGED — no ERC-8021 suffix found');
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cmd = String(args._cmd ?? '');
  try {
    if (cmd === 'preview') await cmdPreview(args);
    else if (cmd === 'request-signature') await cmdRequestSignature(args);
    else if (cmd === 'payout') await cmdPayout(args);
    else if (cmd === 'register-agent') await cmdRegisterAgent(args);
    else if (cmd === 'verify-tx') await cmdVerifyTx(args);
    else usage();
  } catch (err) {
    console.error(`\nFAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

await main();
