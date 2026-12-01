export type ErrorCode =
  | "UNAUTHENTICATED"
  | "NOT_PROVISIONED"
  | "ACCOUNT_SUSPENDED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "INVALID_INPUT"
  | "CONFLICT"
  | "RATE_LIMITED";

export class AppError extends Error {
  constructor(
    public code: ErrorCode,
    public reason: string,
  ) {
    super(`${code}: ${reason}`);
    this.name = "AppError";
  }
}

export type Result<T> = { ok: true; data: T } | { ok: false; code: ErrorCode };
