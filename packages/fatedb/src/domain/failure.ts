import type { ParseError } from "./result.js";

// Why a graph operation has no answer (RFD0015): plain objects, so they cross Workers RPC and
// Durable Object calls as they are. The kind says what the caller can do about it.

/** The request cannot be right, and fails the same way again: it may say where (`path`, `offset`). */
type Invalid = Readonly<{ kind: "invalid"; message: string; path?: string; offset?: number }>;
/** The app's grants do not allow it. */
type Denied = Readonly<{ kind: "denied"; message: string }>;
/** Past a limit: split the write, or narrow the query. */
type TooLarge = Readonly<{ kind: "too-large"; message: string }>;
/** The client request token was used with different facts. */
type Conflict = Readonly<{ kind: "conflict"; message: string }>;
/**
 * Try again later, after `retryAfter` seconds if given. A write may have been stored: replay it
 * with the same client request token and facts, and it is stored once.
 */
type Unavailable = Readonly<{ kind: "unavailable"; message: string; retryAfter?: number }>;

export type ReadFailure = Invalid | Denied | TooLarge | Unavailable;
export type WriteFailure = ReadFailure | Conflict;

export type Operation = "read" | "write";

export function invalid(error: ParseError): ReadFailure {
  return { kind: "invalid", message: error.message, path: error.path, ...(error.offset === undefined ? {} : { offset: error.offset }) };
}

export function denied(message: string): ReadFailure {
  return { kind: "denied", message };
}

/** A failure that is no fault of the request: the graph could not answer, or not as the API does. */
export function unavailable(operation: Operation, message: string, retryAfter?: number): ReadFailure {
  const said = operation === "write" ? `${message}; the write may have been stored: replay it with the same client request token and facts` : message;
  return { kind: "unavailable", message: said, ...(retryAfter === undefined ? {} : { retryAfter }) };
}

/** An HTTP answer that is not a success, as the instance's routes give it (storage/http.ts). */
export function httpFailure(operation: Operation, status: number, message: string, retryAfter: string | null): WriteFailure {
  if (status === 401 || status === 403) return { kind: "denied", message };
  if (status === 409) return operation === "write" ? { kind: "conflict", message } : { kind: "invalid", message };
  if (status === 413) return { kind: "too-large", message };
  if (status === 429 || status >= 500) {
    const seconds = retryAfter !== null && /^[0-9]{1,6}$/.test(retryAfter) ? Number(retryAfter) : undefined;
    // The instance's own 5xx messages already say what to do with a write.
    return { kind: "unavailable", message, ...(seconds === undefined ? {} : { retryAfter: seconds }) };
  }
  return { kind: "invalid", message };
}

/** A failure a read can have: a conflict is a write's. */
export function forRead(failure: WriteFailure): ReadFailure {
  return failure.kind === "conflict" ? { kind: "invalid", message: failure.message } : failure;
}
