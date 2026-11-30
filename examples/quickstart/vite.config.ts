import { cloudflare } from "@cloudflare/vite-plugin";
import { devInstance } from "@leostera/poneglyph/cloudflare";
import { defineConfig } from "vite";

// `cf dev` runs the app and, beside it, a local instance named like the one it binds. Only in dev:
// the app deploys alone.
export default defineConfig({
  plugins: [
    cloudflare({
      auxiliaryWorkers: [devInstance({ name: "my-db", grants: { quickstart: { "release-assistant": ["read", "write"] } } })],
    }),
  ],
});
