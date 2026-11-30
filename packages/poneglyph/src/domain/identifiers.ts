import { parsed, rejected, type ParseResult } from "./result.js";

declare const uriBrand: unique symbol;
declare const transactionIdBrand: unique symbol;
declare const clientRequestTokenBrand: unique symbol;

export type Uri = string & { readonly [uriBrand]: "Uri" };
export type TransactionId = Uri & { readonly [transactionIdBrand]: "TransactionId" };
export type ClientRequestToken = string & { readonly [clientRequestTokenBrand]: "ClientRequestToken" };

export const MAX_URI_LENGTH = 2_048;
export const MAX_TRANSACTION_ID_BYTES = 256;
export const MAX_CLIENT_REQUEST_TOKEN_BYTES = 256;

export function parseUri(input: unknown, path = "uri"): ParseResult<Uri> {
  if (typeof input !== "string" || input.length === 0) {
    return rejected(path, "expected a non-empty URI string");
  }
  if (input.length > MAX_URI_LENGTH) {
    return rejected(path, `URI cannot exceed ${MAX_URI_LENGTH} characters`);
  }

  try {
    return parsed(new URL(input).href as Uri);
  } catch {
    return rejected(path, "expected an absolute URI with a scheme");
  }
}

export function parseTransactionId(
  input: unknown,
  path = "txId",
): ParseResult<TransactionId> {
  if (typeof input === "string" && new TextEncoder().encode(input).byteLength > MAX_TRANSACTION_ID_BYTES) {
    return rejected(path, `transaction ID cannot exceed ${MAX_TRANSACTION_ID_BYTES} UTF-8 bytes`);
  }
  const uri = parseUri(input, path);
  return uri.ok ? parsed(uri.value as TransactionId) : uri;
}

export function parseClientRequestToken(
  input: unknown,
  path = "clientRequestToken",
): ParseResult<ClientRequestToken> {
  if (typeof input !== "string" || input.length === 0) {
    return rejected(path, "expected a non-empty client request token");
  }
  if (new TextEncoder().encode(input).byteLength > MAX_CLIENT_REQUEST_TOKEN_BYTES) {
    return rejected(path, `client request token cannot exceed ${MAX_CLIENT_REQUEST_TOKEN_BYTES} UTF-8 bytes`);
  }
  return parsed(input as ClientRequestToken);
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** Base62 digits of a 128-bit id at fixed width: 62^22 > 2^128, and fixed width sorts like the number. */
export const BASE62_ID_LENGTH = 22;

/** A 128-bit id (16 bytes, such as a UUID) in fixed-width base62, in the alphabet's ASCII order. */
export function encodeBase62Id(bytes: Uint8Array): string {
  if (bytes.byteLength !== 16) throw new RangeError("a base62 id encodes exactly 16 bytes");
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  let digits = "";
  for (let i = 0; i < BASE62_ID_LENGTH; i++) {
    digits = BASE62[Number(value % 62n)]! + digits;
    value /= 62n;
  }
  return digits;
}

/** A new transaction id, `poneglyph:tx:` and 22 base62 digits of a random 128-bit id. */
export function newTransactionId(): TransactionId {
  return `poneglyph:tx:${encodeBase62Id(crypto.getRandomValues(new Uint8Array(16)))}` as TransactionId;
}
