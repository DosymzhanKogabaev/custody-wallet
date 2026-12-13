/**
 * Errors the API reports to the operator with a stable `code`. Anything that is
 * not a DomainError is a bug and becomes a 500 without internal details.
 */
export abstract class DomainError extends Error {
  abstract readonly code: string;
  abstract readonly status: number;

  constructor(
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class NotFoundError extends DomainError {
  readonly code = 'not_found';
  readonly status = 404;
}

export class InsufficientFundsError extends DomainError {
  readonly code = 'insufficient_funds';
  readonly status = 422;
}

/** The same idempotency key was reused for a different operation. */
export class IdempotencyConflictError extends DomainError {
  readonly code = 'idempotency_conflict';
  readonly status = 409;
}
