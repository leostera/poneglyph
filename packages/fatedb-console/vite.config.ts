import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

// Kumo's code highlighting bundles a grammar per language and both of Shiki's engines, each loaded
// only when asked for. The console highlights TypeScript, shell and JSON with the JavaScript engine
// (src/ui.tsx), so the rest stay out of its build: the instance serves every file it builds.
const UNUSED = /[\\/]@cloudflare[\\/]kumo[\\/]dist[\\/]chunks[\\/](?:wasm|engine-oniguruma|python|html|css|markdown|javascript|jsx|tsx|sql|graphql|yaml|hcl|toml|diff|jsonc)-[a-z0-9]+\.js$/;
const onlyUsedLanguages: Plugin = {
  name: "only-used-languages",
  enforce: "pre",
  load: (id) => (UNUSED.test(id) ? "export default [];" : null),
};

export default defineConfig({
  plugins: [onlyUsedLanguages, react(), tailwindcss()],
  server: { port: 5180, strictPort: false },
  build: { chunkSizeWarningLimit: 1_000 },
});
