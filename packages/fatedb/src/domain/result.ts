export type ParseError = Readonly<{
  path: string;
  message: string;
  offset?: number;
}>;

/**
 * What an operation answers: its value, or why it has none. A plain object, so it is the same in
 * process, over Workers RPC and from a Durable Object's method (RFD0015).
 */
export type Result<T, E> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; error: E }>;

export type ParseResult<T> = Result<T, ParseError>;

export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

export function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}

export function parsed<T>(value: T): ParseResult<T> {
  return { ok: true, value };
}

export function rejected<T = never>(
  path: string,
  message: string,
  offset?: number,
): ParseResult<T> {
  const error = offset === undefined ? { path, message } : { path, message, offset };
  return { ok: false, error };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
