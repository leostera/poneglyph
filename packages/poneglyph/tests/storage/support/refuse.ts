// Storage that refuses a write, as a Durable Object's does when it fails: the tests check that an
// object acts only on what it stored, so a refused write changes nothing a restart would undo.

/** How many statements a `refuseOnce` has refused: 0 until the one it picks has run. */
export type Refusal = { refused: number };

/**
 * Makes an object's SQL storage refuse the first statement `picks` matches: it throws instead of
 * running, inside whatever transaction it was in, which rolls back. Later statements run.
 */
function hasSqlStorage(value: unknown): value is { sql: SqlStorage } {
  return typeof value === "object" && value !== null && "sql" in value && typeof value.sql === "object" && value.sql !== null;
}

export function refuseOnce(object: unknown, picks: (query: string, bindings: readonly unknown[]) => boolean): Refusal {
  if (!hasSqlStorage(object)) throw new Error("expected a Durable Object with sql storage");
  const sql = object.sql;
  const exec = sql.exec.bind(sql);
  const refusal: Refusal = { refused: 0 };
  const wrapped: SqlStorage["exec"] = (query, ...bindings) => {
    if (refusal.refused === 0 && picks(query, bindings)) {
      refusal.refused++;
      throw new Error("storage refused the write (test)");
    }
    return exec(query, ...bindings);
  };
  Reflect.set(sql, "exec", wrapped);
  return refusal;
}

/** Waits until `done` holds, polling every 50 ms, for at most `timeoutMs`. */
export async function waitUntil(done: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const started = Date.now();
  while (!done()) {
    if (Date.now() - started > timeoutMs) throw new Error(`${what} did not happen within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
