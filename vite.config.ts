import { defineConfig } from "vitest/config";
import packageJson from "./package.json" with { type: "json" };

// A build id covers shell files that do not have content-hashed filenames, such as the manifest and icon.
const buildRevision = Date.now().toString(36);

export default defineConfig({
  define: {
    __AEDJAEGER_BUILD_REVISION__: JSON.stringify(buildRevision),
    __AEDJAEGER_APP_VERSION__: JSON.stringify(packageJson.version),
  },
  // Mirrors Cloudflare's static-asset _headers file so browser tests exercise
  // the same restrictive policy locally instead of silently bypassing it.
  preview: {
    headers: {
      "Content-Security-Policy":
        "default-src 'self'; img-src 'self' blob: https://tile.openstreetmap.org; connect-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      "Strict-Transport-Security": "max-age=31536000",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Permissions-Policy": "geolocation=(self), camera=(self)",
    },
  },
  // Playwright tests run in a real browser through their own configuration, not inside Vitest.
  test: { exclude: ["**/node_modules/**", "tests/e2e/**"] },
  // Workers/Static Assets can serve this plain Vite build; no paid service is needed here.
  build: { outDir: "dist", emptyOutDir: true },
  server: { host: "0.0.0.0" },
  plugins: [
    {
      name: "aedjaeger-precache-manifest",
      apply: "build",
      generateBundle(_options, bundle) {
        // The service worker must know Vite's hashed filenames before a first offline launch.
        const appAssets = Object.values(bundle)
          .filter((entry) => entry.type === "chunk" || (entry.type === "asset" && entry.fileName.endsWith(".css")))
          .map((entry) => `/${entry.fileName}`);
        this.emitFile({
          type: "asset",
          fileName: "precache-manifest.json",
          source: JSON.stringify(appAssets),
        });
        // Die laufende App fragt diese kleine Datei ab und vergleicht die Revision mit ihrer eigenen.
        // Weicht sie ab, wurde nach dem Start eine neuere Version veröffentlicht (Update-Hinweis).
        // Der Service Worker legt die Datei bewusst nicht in den Cache (siehe public/sw.js).
        this.emitFile({
          type: "asset",
          fileName: "version.json",
          source: JSON.stringify({ revision: buildRevision }),
        });
      },
    },
  ],
});
