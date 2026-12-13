import { describe, expect, it } from 'vitest';
import { assertBalanced, inLockOrder, InvalidPostingError } from './posting.js';

describe('assertBalanced', () => {
  it('accepts lines that sum to zero', () => {
    expect(() =>
      assertBalanced([
        { accountId: 'a', amount: 10n },
        { accountId: 'b', amount: -7n },
        { accountId: 'c', amount: -3n },
      ]),
    ).not.toThrow();
  });

  it.each([
    ['a single line', [{ accountId: 'a', amount: 10n }]],
    [
      'lines that do not sum to zero',
      [
        { accountId: 'a', amount: 10n },
        { accountId: 'b', amount: -9n },
      ],
    ],
    [
      'a zero line',
      [
        { accountId: 'a', amount: 0n },
        { accountId: 'b', amount: 0n },
      ],
    ],
    [
      'the same account twice',
      [
        { accountId: 'a', amount: 5n },
        { accountId: 'a', amount: -5n },
      ],
    ],
  ])('rejects %s', (_name, lines) => {
    expect(() => assertBalanced(lines)).toThrow(InvalidPostingError);
  });

  it('keeps full precision for uint256-sized amounts', () => {
    const huge = 2n ** 255n;
    expect(() =>
      assertBalanced([
        { accountId: 'a', amount: huge },
        { accountId: 'b', amount: -huge },
      ]),
    ).not.toThrow();
  });
});

describe('inLockOrder', () => {
  it('orders lines by account id and leaves the input alone', () => {
    const lines = [
      { accountId: 'c', amount: 1n },
      { accountId: 'a', amount: 1n },
      { accountId: 'b', amount: -2n },
    ];
    expect(inLockOrder(lines).map((line) => line.accountId)).toEqual(['a', 'b', 'c']);
    expect(lines[0]?.accountId).toBe('c');
  });
});
