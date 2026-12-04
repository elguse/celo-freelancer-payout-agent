# Freelancer-Payout Agent — Celo "Agents Open for Business", Track 1

**Track 1 — Stablecoin Corridors (Textile FX).** A freelancer-payout agent:
it takes **USD₮**, converts it to **IDRX** (Indonesian rupiah stablecoin)
via **Textile FX** on **Celo mainnet**, and pays the IDRX to a real
recipient **outside the team** — every transaction tagged onchain with the
ERC-8021 attribution suffix. The agent itself is registered on ERC-8004.

> **Status: code complete, tested, NOT yet run on mainnet.**
> No transaction has been sent, no signature produced, no funds spent.
> The mainnet demo is a separate, later step (see
> [Run the demo](#run-the-demo-mainnet) and
> [What is still needed](#what-is-still-needed-before-the-mainnet-demo)).

## Live demo

**Demo video (dry run, 15 s):** [demo-dry-run.mp4](demo-dry-run.mp4) — the full
payout pipeline against mocked Textile + mocked chain: levels → preview →
firm quote → approve → swap → submit/poll → verify → payout, ending with the
verification summary. No real funds move; the tx hashes in the video are mock
values.

**Live on-chain proof:** the taker wallet
[`0x4758E33dF536bF641BAE5F64963B6Aa88347e2C4`](https://celoscan.io/address/0x4758E33dF536bF641BAE5F64963B6Aa88347e2C4)
holds **0.25 CELO + 0.10 USDT** on Celo mainnet (3 txs, re-verified live
4 Dec 2026). The 0.10 USDT is below Textile's 1 USDT floor, so the live
mainnet swap is pending funding (see
[What is still needed](#what-is-still-needed-before-the-mainnet-demo)).

**Try it yourself (read-only, no funds):**
`npx tsx src/cli.ts preview --amount 1` hits the live Textile RFQ API and
shows the real 1 USDT → ~18,4xx IDRX quote. Full pipeline on mocks:
`npx tsx src/cli.ts payout --recipient 0x... --amount 1 --confirm-recipient-independent --dry-run`.

## How it works

```
payer instruction (amount USDT + recipient)
        │
        ▼
  1. levels check  GET /v2/rfq/levels          (no auth)
  2. preview       POST /v2/rfq/preview         (no auth, indicative)
  3. firm quote    POST /v2/rfq/request         (unsigned first…)
        │  …on 401 proof_of_control_required, ONE free off-chain
        │  EIP-712 TakerControl signature, then resend
        ▼
  4. approve       USDT approve(takerPays) -> Textile reactor
                   (reset allowance to 0 first if a non-zero
                   allowance is short — USDT-style tokens require it)
  5. swap          broadcast transactions.swap (executeBatch on the
                   verified reactor) within the 60 s quote window,
                   with the ERC-8021 attribution suffix appended
  6. submit+poll   POST /v2/rfq/{id}/submit, poll GET /v2/rfq/{id}
                   until `filled`
  7. verify        taker IDRX balance actually increased
  8. payout        tagged IDRX transfer to the recipient;
                   recipient balance verified to have increased
```

Textile FX is **RFQ, not an AMM**: there is no on-chain quote function.
Firm quotes come from the off-chain v2 RFQ API
(`https://api.textilecredit.com/v2`) and settle onchain via the
`LimitOrderReactor`. The swap that is broadcast is always
`transactions.swap` — never the top-level `encodedOrder`/`signature`
(first order only; executing it under-fills a bundled quote).

### Key facts (all re-verified live; see `../VERIFY-LOG.md`)

| Fact | Value |
|---|---|
| Chain | Celo mainnet, chain id **42220** |
| USD₮ | `0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e`, **6 decimals** |
| IDRX | `0x18Bc5bcC660cf2B9cE3cd51a404aFe1a0cBD3C22`, **2 decimals** |
| Textile LimitOrderReactor | `0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3` |
| ERC-8004 Identity Registry | `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432` |
| Textile floor (USDT→IDRX) | **exactly 1 USDT** (`minSellAmount = 1,000,000` raw) — hard |
| Taker fee | 2 bps (in `takerPays`) |
| Quote TTL | 60 s (`expiresAt` is the accept cutoff) |
| Textile client timeout | 75 s |
| Payout wallet (taker) | `0x4758E33dF536bF641BAE5F64963B6Aa88347e2C4` |

### The decimals trap

**IDRX has 2 decimals: 1 IDRX = 100 raw units.** USDT has 6. Every
conversion goes through `src/amounts.ts` as exact decimal-string math on
`bigint` — floating point is never used for money. Live example:
a 1 USDT preview returns `buyAmount: "1845177"` raw = **18,451.77 IDRX**
(not 1,845,177 IDRX, and not 0.000001845177 of anything).

### Attribution tag (ERC-8021)

The suffix is appended to the calldata of **every** transaction this
agent sends (approve, reset, swap, payout, ERC-8004 register) in the
tx-building code — never in a contract, and it cannot be added later.

- The code is **assigned at Loops registration**, derived from the GitHub
  `owner/repo` slug. It is read from `ATTRIBUTION_CODE` (see `.env.example`).
- **Live mode refuses to run with the placeholder** `celo_test1234`
  (the local-dev placeholder from the SDK docs), and — when
  `GITHUB_REPO` is set — refuses to run if the code does not equal
  `codeFromRepo(GITHUB_REPO)`.
- A self-derived `codeFromHostname()` code is a *different* value and
  "will silently never be credited" — this code never derives one.
- Keyless Textile callers get **no** suffix from the API
  (`data.attributionSuffix` is `null` for anonymous/wallet callers;
  `includeAttribution` is partner-key only), so this backend appends
  its own suffix to `transactions.swap.data`. If the API data ever
  already carries a suffix, we do **not** append a second one (indexers
  read only the last tag).

### No smart contract — deliberate

There is **no Foundry project and no custom contract** in this repo, by
decision (see `../BUILD-REPORT.md` for the written justification):
the whole flow is direct calls — Textile RFQ API + reactor
`executeBatch` + ERC-20 `approve`/`transfer` + ERC-8004 `register`.
A payout-helper contract would add gas, an audit surface, and a new
trust assumption while adding no verifiable value: it cannot improve
the quote, the settlement, or the attribution (the tag must live in
the tx-building code, not in a contract).

## Signing — what needs signing, and how the parent supplies it

There are **two kinds** of signing. Neither involves a private key
stored in this repo.

### 1. The TakerControl proof (off-chain, free, moves no funds)

One signature, on the first firm RFQ request (then ~12 h grant):

```
EIP-712 typed data, primary type "TakerControl"
  domain:  { name: "Textile Taker Control", version: "1", chainId: 42220 }
  types:   TakerControl { taker: address, chainId: uint256,
                         nonce: bytes32, issuedAt: uint256 }
  message: taker    = the taker wallet (must recover to it)
           chainId  = 42220
           nonce    = 32 fresh random bytes (per challenge)
           issuedAt = Unix MILLISECONDS (Date.now()), within 60 s of Textile's clock
```

Send as `takerProof: { nonce, issuedAt, signature }` in the RFQ request
body. The alternative "Textile Proof of Funds" v2 typed data (same four
fields + a fixed purpose sentence, domain
`{ name: "Textile Proof of Funds", version: "2" }`) is also accepted by
the API and is implemented in `src/takerProof.ts` for a human-readable
prompt; this build uses TakerControl v1 (the documented API default).

How it is supplied — the proof signer is an **injected dependency**:

```bash
# A. Parent wallet tooling (preferred): print the exact challenge…
npx tsx src/cli.ts request-signature --out taker-proof-challenge.json
# …have the taker wallet sign it, save {"nonce","issuedAt","signature"}
# as signed-proof.json, then:
npx tsx src/cli.ts payout --recipient 0x... --amount 1 \
  --confirm-recipient-independent --taker-proof signed-proof.json

# B. Dedicated agent wallet key (env only, never a file in this repo):
TAKER_PRIVATE_KEY=0x... npx tsx src/cli.ts payout --recipient 0x... --amount 1 \
  --confirm-recipient-independent
# The CLI signs TakerControl locally via viem in this mode.
```

### 2. On-chain transactions (approve / swap / payout / register)

These are signed by the taker wallet key (`TAKER_PRIVATE_KEY` in the
environment at runtime). If the parent's wallet tooling holds the key
instead, it can sign/broadcast the exact unsigned tx data the CLI
would send — the calldata for each step is deterministic (see
`src/onchain.ts`: `approve(reactor, takerPays)`, Textile's
`transactions.swap`, `transfer(recipient, amount)`, `register(agentURI)`),
each with the attribution suffix appended.

## Install

```bash
npm install
npm test        # 53 tests, all must pass
npm run typecheck
npm run build
```

Requires Node ≥ 20. Dependencies: `viem`, `@celo/attribution-tags`
(dev: `typescript`, `tsx`, `vitest`).

## Commands

```bash
# Read-only preview — no auth, no signature, no tx. Hits the live API.
npx tsx src/cli.ts preview [--amount 1]

# Print the exact EIP-712 TakerControl challenge to be signed.
npx tsx src/cli.ts request-signature [--taker 0x...] [--out taker-proof-challenge.json]

# Full payout flow (dry-run = mocked Textile + mocked chain; nothing real).
npx tsx src/cli.ts payout --recipient 0x... [--amount 1] \
  --confirm-recipient-independent --dry-run [--out payout-summary.json]

# Full payout flow, LIVE (real mainnet txs, real USDT — see below).
npx tsx src/cli.ts payout --recipient 0x... [--amount 1] \
  --confirm-recipient-independent [--taker-proof signed-proof.json]

# Register the agent on ERC-8004 (tagged mainnet tx).
npx tsx src/cli.ts register-agent --agent-uri https://github.com/<owner>/<repo>

# Decode the attribution codes on a past tx (read-only).
npx tsx src/cli.ts verify-tx --hash 0x...
```

Flags:

| Flag | Meaning |
|---|---|
| `--recipient 0x...` | IDRX recipient — must be a wallet **outside the team**, never the taker. |
| `--amount <usdt>` | USDT to sell. **≥ 1** (hard floor). Default `1`. |
| `--confirm-recipient-independent` | Required. Attests the recipient wallet is outside the team (Track 1 rule; the agent cannot verify team membership on-chain). Without it the CLI refuses to pay. |
| `--payout-idrx <idrx>` | Optional: pay out only this much IDRX instead of everything received. |
| `--dry-run` | Run the identical pipeline against mocks. No mainnet, no signature, no funds. |
| `--taker-proof <file>` | Pre-signed TakerControl proof JSON from the parent's wallet tooling. |
| `--out <file>` | Where to write the verification summary JSON (default `payout-summary.json`). |

## Run the demo (mainnet)

**Preconditions** (all still open at the time of writing — see
[What is still needed](#what-is-still-needed-before-the-mainnet-demo)):

1. Public GitHub repo exists under `elguse`; Loops registration done;
   assigned attribution code received.
2. `ATTRIBUTION_CODE` set to the assigned code (and `GITHUB_REPO` set
   so the CLI cross-checks it with `codeFromRepo`).
3. Taker wallet funded on Celo: **≥ 1 USDT** (+ CELO for gas, ~0.10–0.16
   CELO for the full demo; the 0.25 CELO faucet covers it). The 0.10 USDT
   faucet amount is **below** the 1 USDT floor and cannot fund the swap.
4. A recipient wallet outside the team, with its address.
5. A signing route for the TakerControl proof + on-chain txs (see
   [Signing](#signing--what-needs-signing-and-how-the-parent-supplies-it)).

**Steps:**

```bash
cp .env.example .env   # fill in ATTRIBUTION_CODE, GITHUB_REPO; never commit .env
# 0. Sanity: live levels + preview (no auth, no tx)
npx tsx src/cli.ts preview --amount 1
#    Expect: minSellAmount 1000000 raw = 1 USDT; preview ~18,4xx IDRX.

# 1. ERC-8004 registration (tagged mainnet tx, faucet CELO gas)
npx tsx src/cli.ts register-agent --agent-uri https://github.com/<owner>/<repo>
#    Record: tx hash + agentId. Verify on Celoscan.

# 2. The payout (tagged swap + tagged IDRX payout)
npx tsx src/cli.ts payout --recipient <RECIPIENT> --amount 1 \
  --confirm-recipient-independent --out payout-summary.json
#    With parent-supplied proof, add: --taker-proof signed-proof.json

# 3. Verify every tx carries the assigned code
npx tsx src/cli.ts verify-tx --hash <SWAP_TX_HASH>
npx tsx src/cli.ts verify-tx --hash <PAYOUT_TX_HASH>
#    Expect: codes: [<assigned code>] on both.

# 4. Fill in the Verification evidence section below + ../VERIFY-LOG.md
#    with the real tx hashes and before/after balances.
```

**Safety rails in the code:** live mode refuses the placeholder
attribution code; refuses amounts below the 1 USDT floor; refuses a
recipient equal to the taker; refuses to pay without the independence
attestation; validates the quote's reactor/chain/taker/amounts and
refuses a quote whose swap targets anything but the verified reactor;
re-checks `expiresAt` before broadcasting; verifies the IDRX balance
actually increased before paying out, and the recipient balance after;
never stores the `claimToken` in the summary (one-time credential).

## Tests

```bash
npm test   # vitest — 53 tests, 6 files, all passing (28 Nov 2026)
```

| File | What it covers |
|---|---|
| `test/amounts.test.ts` | USDT 6dp / IDRX 2dp conversions, the 1 USDT floor, quote sanity |
| `test/attribution.test.ts` | Suffix construction + round-trip, never double-tags, live-code gate, `codeFromRepo` mismatch |
| `test/takerProof.test.ts` | Exact EIP-712 domain/types/message, signature recovers to taker, Proof-of-Funds v2 shape, proof parsing (stale/malformed rejected) |
| `test/textile.test.ts` | Mocked RFQ client: levels (incl. direction — reverse pair must not match), preview numbers, unsigned→401→sign→quoted, no-signer fail-closed, wrong-reactor refusal, `no_quote`, submit+poll, below-floor 400 |
| `test/dryRun.test.ts` | Full pipeline on mocks: end-to-end payout, USDT reset-to-0, standing allowance, floor/self/independence rejections, 2-decimal payout encoding |
| `test/config.test.ts` | Verified constants, `register(string)` selector `0xf2c298be`, config loading |

`npm run dry-run` executes the whole flow against mocks from the CLI
and asserts every mock tx carries the attribution suffix.

## Verification evidence

> TODO — fill in after the mainnet demo run. Nothing here is real yet.

| Step | Tx hash | Evidence |
|---|---|---|
| ERC-8004 `register(string)` | TODO | agentId: TODO |
| Textile RFQ | `rfqId`: TODO | quote: TODO USDT → TODO IDRX, fee TODO |
| Approve USDT → reactor | TODO | allowance before/after: TODO |
| Swap (`executeBatch`) | TODO | Celoscan link: TODO; `verify-tx` codes: TODO |
| IDRX payout → recipient | TODO | recipient: TODO; balance before/after: TODO |

Live re-verification done during the build (read-only, no tx):

- 28 Nov 2026 ~22:56 WIB, Forno block 83,919,447: chain 42220; USDT
  code 2,227 bytes, decimals 6; IDRX code 163 bytes, decimals 2;
  reactor code 6,888 bytes; registry code 130 bytes; tester wallet
  CELO 0, USDT 0, IDRX 0 (still unfunded).
- Live levels: USDT→IDRX `minSellAmount` = `1000000` (exactly 1 USDT),
  `maxSellAmount` = `402260935580` (~$402k). Live preview:
  1 USDT → **18,453.81 IDRX**, fee 199 raw, `takerPays` 1,000,000.

## What is still needed before the mainnet demo

1. **Assigned attribution code** — from Loops registration after the
   public GitHub repo exists. Replace `celo_test1234` in `.env`; the
   CLI will refuse live runs until this is done.
2. **Funding decision (user)** — ≥ 1–5 USDT to the tester wallet
   `0x4758E33dF536bF641BAE5F64963B6Aa88347e2C4` on Celo (real money,
   tiny amount) + 0.25 CELO faucet for gas. The wallet is empty.
3. **Signing route** — TakerControl proof + approve/swap/payout txs
   via the parent's wallet tooling (or `TAKER_PRIVATE_KEY` for the
   dedicated agent wallet). See [Signing](#signing--what-needs-signing-and-how-the-parent-supplies-it).
4. **Recipient wallet** — an address outside the team, confirmed by
   whoever runs the demo.
5. **Registration + repo** — public GitHub repo under `elguse`,
   Loops registration (before 4 Dec for the AskBots round-2 review),
   ERC-8004 registration tx.
6. **Demo video** — likely expected in practice (project pages show a
   Demo video field); plan a captioned screen recording of the run.

## Uncertainties / flags (not guessed — reported plainly)

- **Below-floor 400 on firm `/request`:** docs-stated, not live-verified
  (the 401 proof gate fires first). The code enforces the floor
  client-side before any request, so this should never be hit.
- **Maker liveness at exactly $1 at demo time:** levels/preview show
  the pair priced now, but a firm request can still return `no_quote`
  if no maker covers the size in the window; the CLI surfaces the
  reason — retry, or size up slightly.
- **Proof-of-Funds v2 vs TakerControl v1:** both accepted by the API;
  this build signs v1. If the parent signs via the Textile app flow
  (which shows the v2 prompt), that proof is equally valid — pass it
  with `--taker-proof`.
- **Agent URI content for ERC-8004:** the exact metadata/URI format
  the hackathon expects is not specified in the verified rules; the
  caller supplies `--agent-uri` (repo URL recommended).
- **`includeAttribution` is partner-key only:** for the keyless path
  the API returns no suffix, so the backend appends its own. If a
  partner key is ever used with `includeAttribution: true`, the code
  must NOT also append a suffix (it already guards: already-tagged
  data is returned unchanged).
