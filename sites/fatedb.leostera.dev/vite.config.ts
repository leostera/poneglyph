import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig, type Plugin } from "vite";
import { renderBody } from "./src/render.ts";

function prerenderLanding(): Plugin {
  return {
    name: "fatedb-prerender-landing",
    transformIndexHtml(html) {
      return html.replace("<!--APP-->", renderBody());
    },
  };
}

export default defineConfig({
  plugins: [prerenderLanding(), cloudflare()],
});
