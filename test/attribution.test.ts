import { describe, expect, it } from 'vitest';
import { concat, type Hex } from 'viem';
import {
  alreadyTagged,
  assertLiveAttributionCode,
  attributionSuffix,
  decodeCalldataCodes,
  existingTagCodes,
  isAssignedCodeShape,
  isPlaceholderCode,
  tagCalldata,
} from '../src/attribution.js';
import { codeFromRepo } from '@celo/attribution-tags';

const ASSIGNED_EXAMPLE = 'celo_321f7b9760c9'; // real registered example from BUILDERS.md
const PLACEHOLDER = 'celo_test1234';

describe('attribution suffix construction', () => {
  it('toDataSuffix round-trips through fromDataSuffix', () => {
    const suffix = attributionSuffix(ASSIGNED_EXAMPLE);
    expect(typeof suffix).toBe('string');
    // ERC-8021 wire format: code bytes, then a length byte, then the
    // 0x8021… marker at the very end.
    expect(suffix.endsWith('80218021802180218021802180218021')).toBe(true);
    expect(decodeCalldataCodes(suffix)).toEqual([ASSIGNED_EXAMPLE]);
  });

  it('tagCalldata appends the suffix and decodes back', () => {
    const callData = '0x095ea7b3' as Hex; // approve selector
    const tagged = tagCalldata(callData, ASSIGNED_EXAMPLE);
    expect(tagged.startsWith(callData)).toBe(true);
    expect(tagged.length).toBeGreaterThan(callData.length);
    expect(decodeCalldataCodes(tagged)).toEqual([ASSIGNED_EXAMPLE]);
    expect(alreadyTagged(tagged)).toBe(true);
    expect(existingTagCodes(tagged)).toEqual([ASSIGNED_EXAMPLE]);
  });

  it('tagCalldata never double-tags (indexers read only the last tag)', () => {
    const callData = '0xa9059cbb' as Hex; // transfer selector
    const once = tagCalldata(callData, ASSIGNED_EXAMPLE);
    const twice = tagCalldata(once, ASSIGNED_EXAMPLE);
    expect(twice).toBe(once);
    expect(decodeCalldataCodes(twice)).toEqual([ASSIGNED_EXAMPLE]);
  });

  it('untagged data decodes to null', () => {
    expect(decodeCalldataCodes('0x095ea7b3' as Hex)).toBeNull();
    expect(alreadyTagged('0x095ea7b3' as Hex)).toBe(false);
  });

  it('concat of real calldata + suffix still decodes (encodeFunctionData shape)', () => {
    const callData = concat([
      '0xa9059cbb0000000000000000000000001111111111111111111111111111111111111111' as Hex,
      '0x000000000000000000000000000000000000000000000000000000000001845177' as Hex,
    ]);
    const tagged = tagCalldata(callData, ASSIGNED_EXAMPLE);
    expect(decodeCalldataCodes(tagged)).toEqual([ASSIGNED_EXAMPLE]);
  });
});

describe('live-code gate', () => {
  it('accepts a well-formed assigned code', () => {
    expect(() => assertLiveAttributionCode(ASSIGNED_EXAMPLE)).not.toThrow();
    expect(isAssignedCodeShape(ASSIGNED_EXAMPLE)).toBe(true);
    expect(isPlaceholderCode(ASSIGNED_EXAMPLE)).toBe(false);
  });

  it('refuses the local-dev placeholder in live mode', () => {
    expect(isPlaceholderCode(PLACEHOLDER)).toBe(true);
    expect(() => assertLiveAttributionCode(PLACEHOLDER)).toThrow(/placeholder/);
  });

  it('refuses malformed codes (uppercase, wrong length, missing prefix)', () => {
    for (const bad of ['celo_321F7B9760C9', 'celo_321f7b97', 'celo_321f7b9760c9ff', '321f7b9760c9', 'celo_test1234']) {
      expect(isAssignedCodeShape(bad)).toBe(false);
      if (bad !== PLACEHOLDER) expect(() => assertLiveAttributionCode(bad)).toThrow();
    }
  });

  it('refuses a code that does not match codeFromRepo(slug)', () => {
    const repo = 'gigahierz/trading-bot-updown';
    const expected = codeFromRepo(repo); // celo_7b3c251337be per BUILDERS.md
    expect(expected).toBe('celo_7b3c251337be');
    expect(() => assertLiveAttributionCode(ASSIGNED_EXAMPLE, repo)).toThrow(/does not match codeFromRepo/);
    expect(() => assertLiveAttributionCode(expected, repo)).not.toThrow();
  });
});
