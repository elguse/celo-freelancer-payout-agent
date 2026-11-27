/**
 * attribution.ts — ERC-8021 attribution suffix (Celo attribution tags).
 *
 * Rules (verify-rules.md + celo-org/attribution-tags BUILDERS.md):
 * - Suffix is appended to the CALLDATA of every tx to be counted, in the
 *   code that builds/sends transactions (this backend) — NEVER in a
 *   smart contract, and it cannot be added later.
 * - The code is ASSIGNED at Loops registration, derived from the GitHub
 *   `owner/repo` slug via codeFromRepo(). Format: `celo_` + 12 lowercase
 *   hex chars.
 * - TRAP: a self-derived codeFromHostname() code is a DIFFERENT value
 *   and "will silently never be credited". This build NEVER derives a
 *   code from a hostname. The only codes used are the assigned code
 *   (from env) or, for local dev/dry-run only, the placeholder
 *   `celo_test1234`.
 * - Keyless Textile callers: the RFQ API returns NO attribution suffix
 *   (data.attributionSuffix is null for anonymous/wallet callers; the
 *   includeAttribution + builderCodes option is partner-key only), so
 *   this backend appends its own suffix to transactions.swap.data
 *   itself. If the API ever returns data that already carries a suffix,
 *   we do NOT append a second one — indexers read only the last tag,
 *   so a second suffix would lose one of the two (docs, RFQ page).
 */
import { codeFromRepo, fromDataSuffix, toDataSuffix } from '@celo/attribution-tags';
import { concat, type Hex } from 'viem';
import { ATTRIBUTION_CODE_RE, ATTRIBUTION_PLACEHOLDER } from './config.js';

export class AttributionError extends Error {}

/** True when `code` is the local-dev placeholder (never credited). */
export function isPlaceholderCode(code: string): boolean {
  return code === ATTRIBUTION_PLACEHOLDER;
}

/** True when `code` has the assigned-code shape `celo_` + 12 lowercase hex. */
export function isAssignedCodeShape(code: string): boolean {
  return ATTRIBUTION_CODE_RE.test(code);
}

/**
 * Gate for LIVE runs: require a real assigned code, and — when the repo
 * slug is known — require it to match codeFromRepo(slug) exactly.
 * Throws AttributionError otherwise. Dry-run / tests bypass this gate
 * by design (they use the placeholder and never touch mainnet).
 */
export function assertLiveAttributionCode(code: string, githubRepo?: string): void {
  if (isPlaceholderCode(code)) {
    throw new AttributionError(
      'ATTRIBUTION_CODE is still the local-dev placeholder "celo_test1234". ' +
        'Live mode refuses to run: replace it with the code ASSIGNED at Loops ' +
        'registration (celo_ + 12 lowercase hex chars, derived from the GitHub ' +
        'repo slug) BEFORE the first mainnet transaction — a tx sent before ' +
        'the code is wired in cannot be re-tagged later.',
    );
  }
  if (!isAssignedCodeShape(code)) {
    throw new AttributionError(
      `ATTRIBUTION_CODE ${JSON.stringify(code)} does not look like an assigned ` +
        `code (expected "celo_" + 12 lowercase hex chars). Check the code ` +
        `Loops assigned at registration; do not guess one.`,
    );
  }
  if (githubRepo) {
    const expected = codeFromRepo(githubRepo);
    if (expected !== code) {
      throw new AttributionError(
        `ATTRIBUTION_CODE ${code} does not match codeFromRepo(${JSON.stringify(githubRepo)}) = ${expected}. ` +
          'A copied/stale code (previous registration, fork, renamed repo) tags ' +
          'transactions that credit nobody. Fix the code or the repo slug.',
      );
    }
  }
}

/** Encode the ERC-8021 suffix for `code` (throws on an invalid code). */
export function attributionSuffix(code: string): Hex {
  return toDataSuffix(code);
}

/** Does this calldata already end with an ERC-8021 suffix? */
export function alreadyTagged(data: Hex): boolean {
  return fromDataSuffix(data) !== null;
}

/** Codes already present in `data`'s suffix, if any. */
export function existingTagCodes(data: Hex): string[] {
  return fromDataSuffix(data)?.codes ?? [];
}

/**
 * Append the attribution suffix to calldata — unless the data is
 * already tagged, in which case return it unchanged (never double-tag:
 * indexers read only the last tag).
 */
export function tagCalldata(data: Hex, code: string): Hex {
  if (alreadyTagged(data)) return data;
  return concat([data, attributionSuffix(code)]);
}

/** Decode the codes carried by a full tx input (null = untagged). */
export function decodeCalldataCodes(data: Hex): string[] | null {
  const decoded = fromDataSuffix(data);
  return decoded ? decoded.codes : null;
}
