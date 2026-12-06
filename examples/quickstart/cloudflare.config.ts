import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// The app binds the FateDB instance by its Worker name, with the client id the instance's grants
// name. Deploy the instance first: `bunx fatedb create my-db`.
export default defineConfig({
  worker: {
    name: "fatedb-quickstart",
    entrypoint,
    compatibilityDate: "2026-10-13",
    env: {
      FATEDB: bindings.worker({ worker: "my-db", props: { clientId: "quickstart" } }),
    },
  },
});
