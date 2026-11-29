import { defineConfig } from "@tsmodel/tsmodel/config";

export default defineConfig({
  specs: ["specs/*.ts"],
  // write-publication explores about 8.3 million states in full, in about 25 s on an M-series
  // Mac: just past tsmodel's default time limit, which then reports bounded results ("~"),
  // not proofs. Five minutes leaves room for slower CI runners.
  check: { maxStates: 20_000_000, timeLimit: 300_000 },
});
