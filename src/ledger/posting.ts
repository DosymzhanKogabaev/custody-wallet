export interface PostingLine {
  accountId: string;
  /** Signed, in base units. Positive is a credit. */
  amount: bigint;
}

/** A posting that can never be valid: a bug in the caller, not a user error. */
export class InvalidPostingError extends Error {
  override name = 'InvalidPostingError';
}

/**
 * The rules every ledger transaction follows. The database enforces the same
 * ones at commit; checking here first gives a clear error at the call site.
 */
export function assertBalanced(lines: readonly PostingLine[]): void {
  if (lines.length < 2) {
    throw new InvalidPostingError('a ledger transaction needs at least two lines');
  }
  const seen = new Set<string>();
  let sum = 0n;
  for (const line of lines) {
    if (line.amount === 0n) {
      throw new InvalidPostingError(`zero amount for account ${line.accountId}`);
    }
    if (seen.has(line.accountId)) {
      throw new InvalidPostingError(`account ${line.accountId} appears twice; merge the lines`);
    }
    seen.add(line.accountId);
    sum += line.amount;
  }
  if (sum !== 0n) {
    throw new InvalidPostingError(`lines sum to ${sum}, not zero`);
  }
}

/**
 * Accounts are updated in a fixed order (by id), so two transactions touching
 * the same accounts always lock them in the same order and cannot deadlock.
 */
export function inLockOrder(lines: readonly PostingLine[]): PostingLine[] {
  return [...lines].sort((a, b) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0));
}
