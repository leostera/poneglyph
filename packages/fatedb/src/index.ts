export {
  parseFactDraft, parseFactDrafts,
  type FactDraft, type NonEmptyReadonlyArray,
} from "./domain/fact.js";
export { parseGraphId, type GraphId } from "./domain/graph-id.js";
export {
  parseFactValue, toValue,
  type FactValue, type FactValueInput, type Value, type ValueList, type ValueMap,
} from "./domain/fact-value.js";
export {
  BASE62_ID_LENGTH, MAX_CLIENT_REQUEST_TOKEN_BYTES, MAX_TRANSACTION_ID_BYTES, MAX_URI_LENGTH,
  encodeBase62Id, newTransactionId, parseClientRequestToken, parseTransactionId, parseUri,
  type ClientRequestToken, type TransactionId, type Uri,
} from "./domain/identifiers.js";
export {
  parseQueryMetrics,
  type QueryMetrics, type ReadCosts,
} from "./domain/query-metrics.js";
export {
  MAX_READ_TOKEN_LENGTH, MAX_STALENESS_MS, encodeReadToken, mergeReadTokens, newReadToken, newSession,
  parseConsistency, parseMaxStalenessMs, parseReadToken,
  type Consistency, type ReadToken, type ReadTokenState,
} from "./domain/read-token.js";
export {
  MAX_SCHEMA_FIELDS, parseGraphSchemaObservation,
  type GraphSchemaObservation, type ObservedField, type ObservedValueTag,
} from "./domain/schema-observation.js";
export {
  DEFAULT_R2_PREFIX, PROJECTION_NAME, projectionEntityKey, projectionMatchesGraph,
  type ProjectionBackfillSince, type ProjectionBackfillStatus, type ProjectionBatchOptions, type ProjectionConfig,
  type ProjectionDeadLetter, type ProjectionDefinitions, type ProjectionDelivery, type ProjectionDeliveryReason,
  type ProjectionDetail, type ProjectionEntityDocument, type ProjectionEvent, type ProjectionEventKind,
  type ProjectionPartitionCursor, type ProjectionPendingBatch, type ProjectionR2SinkConfig,
  type ProjectionRetryOptions, type ProjectionSelector, type ProjectionSink, type ProjectionSinkConfig,
  type ProjectionState, type ProjectionStatus, type ProjectionWorkerSinkConfig,
  type ResolvedProjectionConfig, type ResolvedProjectionSelector, type ResolvedProjectionSink,
} from "./domain/projection.js";
export { SCHEMA, valueType, type SchemaTerm, type TermKind } from "./domain/vocabulary.js";
export {
  MAX_QUERY_CLAUSES, MAX_QUERY_MANY, createDatalogQuery,
  type BuiltinClause, type BuiltinName, type DatalogClause, type DatalogQuery, type FactClause, type Term,
} from "./datalog/ast.js";
export {
  QueryResultLimitExceeded, evaluateDatalog,
  type Binding, type EvaluationOptions,
} from "./datalog/evaluator.js";
export type { FactLookup, FactSource, FactTuple, FactValueSetLookup, FieldIndex } from "./datalog/fact-source.js";
export { parseDatalogQuery } from "./datalog/parser.js";
export {
  boundValue, compareDatalogValues, decimalValue, equalDatalogValues, factValueToDatalogValues,
  integerValue, matchedItem, referenceValue, sameDatalogValue, stringValue,
  type BoundValue, type DatalogValue,
} from "./datalog/value.js";
export {
  createDatabase,
  type DatabaseClient, type DatabaseConfig, type DatabaseWithDefaultGraph, type FactInput, type FetchFunction,
  type GraphClient, type GraphDefinition, type ParseError, type ParseResult, type QueryAnswer,
  type QueryBinding, type QueryManyAnswer, type QueryManyItem, type QueryOptions, type ReadFailure, type Result,
  type TransactionOptions, type TransactionReceipt, type WriteFailure,
} from "./client.js";
