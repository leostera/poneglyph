import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTrace } from "vitest-spock";
import { emitSpock } from "vitest-spock/cloudflare/emitter";
import { startSpockSession } from "vitest-spock/cloudflare/setup";
import { parseReadToken } from "../../src/domain/read-token.js";
import { projectionStub, type StorageEnv } from "../../src/storage/environment.js";
import { createGraph, GraphError, status, transact } from "../../src/storage/operations.js";

function isStorageEnv(value: unknown): value is StorageEnv {
  return (
    typeof value === "object" &&
    value !== null &&
    "PARTITIONS" in value &&
    "ROOTS" in value &&
    "SHARDS" in value &&
    "INDEX" in value
  );
}

function getTestEnv(): StorageEnv {
  if (!isStorageEnv(env)) throw new Error("cloudflare:test env missing StorageEnv bindings");
  return env;
}

const testEnv = getTestEnv();

describe("vitest-spock workerd conformance", () => {
  it("real PartitionDO writes, idempotent replay, conflict, and causal ordering conform to specs/write-ordering-idempotency.spock", async () => {
    const storageEnv = testEnv;
    const graphId = "spock-worker-writes";
    await createGraph(storageEnv, graphId, {});

    const p1 = [{ source: "app:test", entity: "app:e:1", field: "app:v", value: { type: "text" as const, value: "P1" } }];
    const p2 = [{ source: "app:test", entity: "app:e:1", field: "app:v", value: { type: "text" as const, value: "P2" } }];
    const token = "worker-spock-tok-1";

    const trace = createTrace({
      t_copies: 0,
      t_payload: null,
      conflict_overwrote: false,
      causal_ok: true,
    });

    // 1. Write P1 with clientRequestToken.
    const r1 = await transact(storageEnv, graphId, { facts: p1, clientRequestToken: token });
    expect(r1.replayed).toBe(false);
    trace.step("write_token_p1", { t_copies: 1, t_payload: "P1", causal_ok: true });

    // 2. Idempotent replay with same token + payload.
    const r2 = await transact(storageEnv, graphId, { facts: p1, clientRequestToken: token, readToken: r1.readToken });
    expect(r2.replayed).toBe(true);
    expect(r2.txId).toBe(r1.txId);
    trace.step("write_token_p1", { t_copies: 1, t_payload: "P1" });

    // 3. Conflicting payload on same token must reject with 409 and never overwrite.
    let conflicted = false;
    try {
      await transact(storageEnv, graphId, { facts: p2, clientRequestToken: token, readToken: r2.readToken });
    } catch (error: unknown) {
      if (error instanceof GraphError && error.status === 409) conflicted = true;
    }
    expect(conflicted).toBe(true);
    trace.step("write_token_conflict_p2", { t_payload: "P1", conflict_overwrote: false });

    // 4. Dependent write after r2's readToken gets strictly greater HLC timestamp.
    const r4 = await transact(storageEnv, graphId, { facts: p2, readToken: r2.readToken });
    const tok1 = parseReadToken(r1.readToken);
    const tok4 = parseReadToken(r4.readToken);
    const strictlyAfter = tok1.ok && tok4.ok && tok4.value.after > tok1.value.after;
    expect(strictlyAfter).toBe(true);
    trace.step("write_dependent", { dependent_done: true, causal_ok: strictlyAfter });

    await expect(trace).toConformTo("specs/write-ordering-idempotency.spock", { model: "fixed" });

    // Negative self-test: broken causal ordering must be rejected by toConformTo.
    const broken = createTrace({
      t_copies: 0,
      t_payload: null,
      conflict_overwrote: false,
      causal_ok: true,
    })
      .step("write_token_p1", { t_copies: 1, t_payload: "P1" })
      .step("write_dependent", { dependent_done: true, causal_ok: false });
    await expect(broken).not.toConformTo("specs/write-ordering-idempotency.spock", { model: "fixed" });
  });

  it("live emitSpock session from workerd conforms to specs/manifest-monotonicity.spock", async () => {
    const storageEnv = testEnv;
    const graphId = "spock-worker-manifest";
    await createGraph(storageEnv, graphId, {});

    const session = await startSpockSession("manifest-live");
    await emitSpock(env, "manifest-live", { state: { s0_wm: 0, r2_wm: 0, max_observed_wm: 0 } });

    const r = await transact(storageEnv, graphId, {
      facts: [{ source: "app:test", entity: "app:e:1", field: "app:v", value: { type: "text", value: "v1" } }],
    });
    expect(r.replayed).toBe(false);
    const st = await status(storageEnv, graphId);
    expect(st.root.watermark).toBeGreaterThanOrEqual(0);

    // Emit valid steps through the live service binding session and verify on the host.
    await emitSpock(env, "manifest-live", { action: "s0_advance", state: { s0_wm: 1 } });
    await emitSpock(env, "manifest-live", { action: "alarm_ok", state: { r2_wm: 1, max_observed_wm: 1 } });

    await expect(session).toConformTo("specs/manifest-monotonicity.spock", { model: "fixed" });
  });

  it("ProjectionDO lifecycle check runs inside project=worker with runDurableObjectAlarm", async () => {
    const storageEnv = testEnv;
    const graph = "proj-r2";
    const projection = "r2-all";
    await createGraph(storageEnv, graph, {});

    const stub = projectionStub(storageEnv, graph, projection);
    await runDurableObjectAlarm(stub);
    const initial = await stub.status({ graph, projection });
    expect(initial.status).toBe("running");
  });
});
