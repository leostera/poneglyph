import { defineConfig } from "@tsmodel/tsmodel/config";

export default defineConfig({
  specs: ["specs/*.ts"],
  // partitioned-writes explores about 303,000 states in full with one client, in about 4 s: just
  // past tsmodel's default limit of 300,000 states, which then reports bounded results ("~"), not
  // proofs.
  check: { maxStates: 1_000_000 },
});
