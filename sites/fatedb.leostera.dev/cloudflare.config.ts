import { defineConfig } from "cf/config";

// Static landing page for FateDB on fatedb.leostera.dev (assets-only Worker).
export default defineConfig(({ mode }) => {
  const local = mode === "development";
  return {
    accountId: "0f436d2aabf1f872be90b8dd9d5715e6",
    worker: {
      name: "fatedb-site",
      compatibilityDate: "2026-10-13",
      workersDev: false,
      previewUrls: false,
      domains: local ? [] : ["fatedb.leostera.dev"],
      assets: { notFoundHandling: "404-page", htmlHandling: "auto-trailing-slash" },
      observability: {
        enabled: true,
        headSamplingRate: 0.01,
        logs: { enabled: true, headSamplingRate: 0.01 },
        traces: { enabled: true, headSamplingRate: 0.01 },
      },
    },
  };
});
