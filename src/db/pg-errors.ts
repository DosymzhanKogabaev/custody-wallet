/** The PostgreSQL error behind a failed query, whether or not the ORM wrapped it. */
export interface PgError {
  code: string;
  constraint?: string;
  message: string;
}

export function asPgError(error: unknown): PgError | undefined {
  for (let current: unknown = error; current; current = (current as { cause?: unknown }).cause) {
    if (
      typeof current === 'object' &&
      typeof (current as PgError).code === 'string' &&
      /^[0-9A-Z]{5}$/.test((current as PgError).code)
    ) {
      return current as PgError;
    }
  }
  return undefined;
}

export const PgCode = {
  checkViolation: '23514',
  uniqueViolation: '23505',
  serializationFailure: '40001',
  deadlockDetected: '40P01',
} as const;
