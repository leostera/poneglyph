import { defineConfig } from "@tsmodel/tsmodel/config";

export default defineConfig({
  specs: ["specs/*.ts"],
  // write-publication explores about 8.3 million states in full.
  check: { maxStates: 20_000_000 },
});
