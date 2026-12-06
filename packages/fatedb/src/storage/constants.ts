// The limits a caller can reach (RFD0008, "Retraction and limits"). Everything else is internal.

/** Facts in one transaction. */
export const MAX_TRANSACTION_FACTS = 1_000;
/** UTF-8 bytes of one transaction's facts as JSON, however the caller sent them. */
export const MAX_TRANSACTION_BYTES = 1_000_000;
/** Bytes of any request body the graph routes read; above it the body is cancelled unread. */
export const MAX_REQUEST_BYTES = 1_100_000;
/** Fact writes one query may read from the index and the caller's own writes. */
export const MAX_QUERY_TUPLES = 50_000;
/** Rows one query may answer with. */
export const MAX_QUERY_RESULTS = 10_000;
/** Bytes of one query's answer. */
export const MAX_QUERY_RESPONSE_BYTES = 2_000_000;
/** How long a query may run before it is stopped and answered with 504. */
export const QUERY_TIMEOUT_MS = 10_000;
/** How long a snapshot read waits for the watermark to reach the caller's writes. */
export const SNAPSHOT_WAIT_MS = 5_000;
/** Reads started again because a partition trimmed rows the read needed (rule trimmedTailsRestartReads). */
export const MAX_READ_RESTARTS = 4;
/** How far a read token's clock may be ahead of the graph's: tokens come from partitions, so not far. */
export const MAX_CLOCK_AHEAD_EPOCHS = 40;
