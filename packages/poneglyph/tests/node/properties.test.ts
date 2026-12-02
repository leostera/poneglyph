// Random histories through an instance's binding, checked against an independent model (model.ts),
// on real partitions, index shards and R2 in Miniflare. Sessions write with and without client
// request tokens, retry, reuse a token with other facts, retract active and inactive facts, and
// read, while an operator grows the graph from 2 partitions to 6, then to 12 while it is written.
//
// What must hold: a read with a session's token holds exactly that session's writes (read your
// writes); the watermark a session reads never goes back; a retry with the same token and facts is
// the same transaction, replayed, across the growth too; the same token with other facts is a
// conflict; an inactive retraction changes nothing; and once the index has every write, a read
// without a token is the model.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { build } from "esbuild";
import { Log, LogLevel, Miniflare } from "miniflare";
import { test } from "vitest";
import type { FactInput } from "../../src/index.js";
import { equalBag, Model, type Row } from "./support/model.js";
import { parse, stringify } from "./support/tagged-json.js";

type Receipt = { txId: string; replayed: boolean; readToken: string };
type Answer = { rows: Row[]; watermark: number; readToken: string };
type Failure = { kind: string; message: string; retryAfter?: number };
type Written = { token: string; facts: FactInput[]; txId: string };

const SESSIONS = 4;
const FIELDS = ["test:f0", "test:f1", "test:f2"];
const SOURCES = ["test:s0", "test:s1"];
// Values of every scalar type, some in several forms that are one value: a retraction in one form
// retracts an assertion in another.
const VALUES: FactInput["value"][] = [
  { type: "text", value: "v0" }, { type: "text", value: "v1" }, { type: "reference", value: "test:r0" }, { type: "boolean", value: true },
  { type: "number", value: 7n }, { type: "number", value: "7" }, { type: "number", value: 2n ** 70n }, { type: "number", value: (2n ** 70n).toString() },
  { type: "decimal", value: "1.50" }, { type: "decimal", value: 1.5 }, { type: "decimal", value: "15e-1" }, { type: "decimal", value: "0.1" },
  { type: "date_time", value: "1997-07-22T09:00:00+09:00" }, { type: "date_time", value: new Date("1997-07-22T00:00:00Z") },
  { type: "list", value: [{ type: "number", value: 1n }, { type: "decimal", value: "2.0" }] },
];

/** A seeded xorshift32 in [0, 1), so a failure names the seed that found it. */
function random(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 2 ** 32;
  };
}

test("random histories through the binding match the model while the graph grows", { timeout: 180_000 }, async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "poneglyph-properties-"));
  let runtime: Miniflare | undefined;
  try {
    await build({
      absWorkingDir: resolve(import.meta.dirname, "../.."), entryPoints: { service: "src/server/index.ts", driver: "tests/node/support/property-driver.ts" },
      outdir: directory, outExtension: { ".js": ".mjs" }, bundle: true, format: "esm", platform: "browser", target: "es2024",
      external: ["cloudflare:*", "node:*"], conditions: ["workerd", "worker", "browser"],
    });
    const manifest = async (name: string) => ({ mainModule: "index.mjs", modules: { "index.mjs": { type: "esm" as const, contents: await readFile(resolve(directory, `${name}.mjs`), "utf8") } } });
    const durable = (exportName: string) => ({ type: "durable-object" as const, worker: "service", exportName });
    runtime = new Miniflare({ host: "127.0.0.1", port: 0, resourcePersistencePath: resolve(directory, "state"), telemetry: { enabled: false }, log: new Log(LogLevel.WARN), workers: [
      { config: { name: "driver", manifest: await manifest("driver"), compatibilityDate: "2026-10-13", compatibilityFlags: ["nodejs_compat"], env: {
        DB: { type: "worker", worker: "service", props: { clientId: "prop" } }, ROOTS: durable("GraphRootDO"),
      } } },
      { config: { name: "service", manifest: await manifest("service"), compatibilityDate: "2026-10-13", compatibilityFlags: ["nodejs_compat"], env: {
        PARTITIONS: durable("PartitionDO"), SHARDS: durable("IndexShardDO"), ROOTS: durable("GraphRootDO"), INDEX: { type: "r2" },
        INITIAL_PARTITIONS: { type: "text", value: "2" }, TOKEN_WINDOW_MS: { type: "text", value: "120000" }, INDEX_CHECK_MS: { type: "text", value: "600000" },
        GRAPH_GRANTS: { type: "json", value: { prop: { "*": ["read", "write"] } } },
      }, exports: {
        PartitionDO: { type: "durable-object", storage: "sqlite" }, IndexShardDO: { type: "durable-object", storage: "sqlite" }, GraphRootDO: { type: "durable-object", storage: "sqlite" },
      } } },
    ] });
    await runtime.ready;
    const active = runtime;
    const call = async <T>(path: string, body: Record<string, unknown>): Promise<{ ok: true; value: T } | { ok: false; failure: Failure }> => {
      const response = await active.dispatchFetch(`https://driver.test${path}`, { method: "POST", body: stringify(body) });
      const text = await response.text();
      return response.ok ? { ok: true, value: parse<T>(text) } : { ok: false, failure: parse<Failure>(text) };
    };

    for (const seed of [1, 2]) {
      const graphId = `prop-${seed}`;
      const rand = random(seed);
      const pick = <T>(xs: readonly T[]): T => {
        const chosen = xs[Math.floor(rand() * xs.length)];
        if (chosen === undefined) throw new Error("pick called on empty array");
        return chosen;
      };
      const all = new Model();
      const seen = { writes: 0, untokened: 0, retries: 0, conflicts: 0, inactiveRetractions: 0, reads: 0 };

      const sessions = Array.from({ length: SESSIONS }, (_, s) => {
        const model = new Model();
        const written: Written[] = [];
        const mine = (entity: string) => entity.startsWith(`test:p${s}-`);
        let readToken: string | undefined;
        let watermark = 0;
        let n = 0;
        const label = (what: string) => `seed ${seed}, session ${s}, op ${n}: ${what}`;

        const transact = async (facts: FactInput[], token: string | undefined): Promise<Receipt> => {
          for (let attempt = 0; ; attempt++) {
            const answer = await call<Receipt>("/transact", { graphId, facts, ...(token === undefined ? {} : { clientRequestToken: token }), ...(readToken === undefined ? {} : { readToken }) });
            if (answer.ok) return answer.value;
            // An unavailable write may or may not have been stored: only a token makes trying again safe.
            if (answer.failure.kind === "unavailable" && token !== undefined && attempt < 3) continue;
            throw new Error(label(`write failed: ${stringify(answer.failure)}`));
          }
        };

        const step = async (): Promise<void> => {
          n++;
          const r = rand();
          if (r < 0.5 || written.length === 0) {
            const facts = Array.from({ length: 1 + Math.floor(rand() * 3) }, (): FactInput => ({
              source: pick(SOURCES), entity: `test:p${s}-${Math.floor(rand() * 3)}`, field: pick(FIELDS), value: pick(VALUES), retraction: rand() < 0.3,
            }));
            const token = rand() < 0.75 ? `p${s}-${n}` : undefined;
            for (const f of facts) if (f.retraction === true && !model.isActive(f)) seen.inactiveRetractions++;
            const receipt = await transact(facts, token);
            assert.equal(receipt.replayed, false, label("a new token was answered as a replay"));
            model.commit(receipt.txId, facts);
            all.commit(receipt.txId, facts);
            if (token !== undefined) written.push({ token, facts, txId: receipt.txId });
            else seen.untokened++;
            seen.writes++;
            readToken = receipt.readToken;
          } else if (r < 0.62) {
            const first = pick(written);
            const receipt = await transact(first.facts, first.token);
            assert.deepEqual([receipt.txId, receipt.replayed], [first.txId, true], label(`retry of ${first.token}`));
            seen.retries++;
            readToken = receipt.readToken;
          } else if (r < 0.67) {
            const first = pick(written);
            const other = first.facts.map((f, i) => (i === 0 ? { ...f, value: { type: "text" as const, value: "other" } } : f));
            const answer = await call<Receipt>("/transact", { graphId, facts: other, clientRequestToken: first.token, ...(readToken === undefined ? {} : { readToken }) });
            assert.ok(!answer.ok && answer.failure.kind === "conflict", label(`reuse of ${first.token} with other facts: ${stringify(answer)}`));
            seen.conflicts++;
          } else {
            const field = pick(FIELDS);
            const answer = await call<Answer>("/query", { graphId, query: `'${field}'(Entity, Value)`, ...(readToken === undefined ? {} : { readToken }) });
            assert.ok(answer.ok, label(`read failed: ${stringify(answer)}`));
            equalBag(answer.value.rows.filter((row) => typeof row["Entity"] === "string" && mine(row["Entity"])), model.rows(field, mine), label(`read of ${field}`));
            assert.ok(answer.value.watermark >= watermark, label(`watermark went back from ${watermark} to ${answer.value.watermark}`));
            watermark = answer.value.watermark;
            readToken = answer.value.readToken;
            seen.reads++;
          }
        };
        return { run: async (steps: number) => { for (let i = 0; i < steps; i++) await step(); } };
      });

      const grow = async (partitions: number) => {
        const layout = await call<{ eras: { count: number }[] }>("/resize", { graphId, partitions });
        assert.ok(layout.ok && layout.value.eras.reduce((n, e) => n + e.count, 0) === partitions, stringify(layout));
      };
      // Index shards tell every partition a new layout within a flush or two. From then on a
      // partition moves on writes of tokens that moved away from it, and the Worker routes by the
      // new layout: retries of earlier writes reach the tokens' new homes, which claim them.
      const learn = () => new Promise((r) => setTimeout(r, 2_500));
      await Promise.all(sessions.map((session) => session.run(25)));
      await grow(6);
      await learn();
      await Promise.all([...sessions.map((session) => session.run(50)), (async () => { await new Promise((r) => setTimeout(r, 200)); await grow(12); })()]);
      await learn();
      await Promise.all(sessions.map((session) => session.run(25)));

      for (const [what, count] of Object.entries(seen)) assert.ok(count > 0, `seed ${seed} never did ${what}`);

      // Without a token, a read converges on the model once the index has every write.
      for (const field of FIELDS) {
        const started = Date.now();
        for (;;) {
          const answer = await call<Answer>("/query", { graphId, query: `'${field}'(Entity, Value)` });
          assert.ok(answer.ok, stringify(answer));
          try {
            equalBag(answer.value.rows, all.rows(field), `seed ${seed}: ${field} from the index`);
            break;
          } catch (error) {
            if (Date.now() - started > 30_000) throw error;
            await new Promise((r) => setTimeout(r, 250));
          }
        }
      }
      const root = await call<{ partitions: number; layout: { version: number } }>("/root", { graphId });
      assert.ok(root.ok && root.value.partitions === 12 && root.value.layout.version === 3, stringify(root));
    }
  } finally {
    await runtime?.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
