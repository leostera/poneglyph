import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// The app binds the Poneglyph instance by its Worker name, with the client id the instance's grants
// name. Deploy the instance first: `bunx @leostera/poneglyph create my-db`.
export default defineConfig({
  worker: {
    name: "poneglyph-quickstart",
    entrypoint,
    compatibilityDate: "2026-10-13",
    env: {
      PONEGLYPH: bindings.worker({ worker: "my-db", props: { clientId: "quickstart" } }),
    },
  },
});
