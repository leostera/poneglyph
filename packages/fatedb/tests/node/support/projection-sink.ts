// Test consumer Worker implementing ProjectionSink over Workers RPC (tests/node/projections.test.ts).

import { WorkerEntrypoint } from "cloudflare:workers";
import type { ProjectionDelivery, ProjectionSink } from "../../../src/index.js";

const deliveries: ProjectionDelivery[] = [];
let failNext = 0;
let alwaysFail = false;

export class TestProjectionSink extends WorkerEntrypoint implements ProjectionSink {
  async onProjectionBatch(batch: ProjectionDelivery): Promise<void> {
    if (alwaysFail) {
      throw new Error("sink worker exploded (alwaysFail)");
    }
    if (failNext > 0) {
      failNext--;
      throw new Error(`sink worker transient failure (${failNext} left)`);
    }
    deliveries.push(batch);
  }
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/deliveries") {
      return Response.json(deliveries);
    }
    if (url.pathname === "/reset" && request.method === "POST") {
      deliveries.length = 0;
      failNext = 0;
      alwaysFail = false;
      return Response.json({ ok: true });
    }
    if (url.pathname === "/fail" && request.method === "POST") {
      const body = await request.json<{ count?: number; always?: boolean }>();
      failNext = body.count ?? 0;
      alwaysFail = body.always === true;
      return Response.json({ failNext, alwaysFail });
    }
    return new Response("not found", { status: 404 });
  },
};
