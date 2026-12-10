import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * `npm run dev` serves the studio with hot reload. Start the real studio first
 * (open_studio, or `video-studio studio`), open its link once so the browser has
 * the session cookie for 127.0.0.1, then set VIDEO_STUDIO_URL to its address.
 */
const target = process.env.VIDEO_STUDIO_URL ?? "http://127.0.0.1:4517";

export default defineConfig({
  plugins: [react()],
  base: "/",
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    chunkSizeWarningLimit: 800,
    // MIT and other notices of everything bundled, served at /licenses.txt.
    license: { fileName: "licenses.txt" },
    rolldownOptions: { output: { postBanner: "/* Licences of bundled dependencies: /licenses.txt */" } }
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    // The studio server only accepts its own Host and Origin.
    proxy: { "/api": { target, changeOrigin: true, headers: { Origin: target } } }
  }
});
