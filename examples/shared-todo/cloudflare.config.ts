import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const name = "poneglyph-shared-todo";

// A shared TODO list on a Poneglyph graph. The app binds the instance by its Worker name, with the
// client id the instance's grants name; deploy the instance first (`bunx @leostera/poneglyph create my-db`).
export default defineConfig({
  worker: {
    name,
    entrypoint,
    compatibilityDate: "2026-10-13",
    env: {
      PONEGLYPH: bindings.worker({ worker: "my-db", props: { clientId: "todo" } }),
      // Open pages hold a WebSocket to this hub, which tells them when a task moved.
      TODO_HUBS: bindings.durableObject({ worker: name, exportName: "TodoHubDO" }),
      // Everyone with the passphrase shares the list. Locally it comes from .dev.vars.
      TODO_SHARED_PASSPHRASE: bindings.secret(),
    },
    exports: { TodoHubDO: exports.durableObject({ storage: "sqlite" }) },
  },
});
