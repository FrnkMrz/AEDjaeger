import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = resolve(root, "public", "help", "img");
mkdirSync(outDir, { recursive: true });

const PORT = 4179;
const BASE_URL = `http://127.0.0.1:${PORT}`;

// Realistische SVG-Aufnahme eines AED-Wandkastens für die Foto-Vorschau in den Doku-Screenshots.
const AED_PHOTO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 420">
  <defs>
    <linearGradient id="wall" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#e8ece9"/>
      <stop offset="100%" stop-color="#d4dcd6"/>
    </linearGradient>
    <linearGradient id="cab" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0b9a66"/>
      <stop offset="100%" stop-color="#056c46"/>
    </linearGradient>
  </defs>
  <rect width="600" height="420" fill="url(#wall)"/>
  <rect x="170" y="45" width="260" height="330" rx="22" fill="url(#cab)" stroke="#045235" stroke-width="5"/>
  <rect x="195" y="72" width="210" height="205" rx="14" fill="#f7faf8" stroke="#cde0d5" stroke-width="3"/>
  <path d="M300 226 C300 226 238 186 238 144 C238 122 255 106 276 106 C289 106 296 113 300 121 C304 113 311 106 324 106 C345 106 362 122 362 144 C362 186 300 226 300 226 Z" fill="#008e5e"/>
  <path d="M305 130 L282 172 L301 172 L292 204 L322 160 L303 160 Z" fill="#ffffff"/>
  <rect x="342" y="88" width="10" height="32" rx="2" fill="#008e5e"/>
  <rect x="331" y="99" width="32" height="10" rx="2" fill="#008e5e"/>
  <rect x="220" y="302" width="160" height="42" rx="10" fill="#ffffff" opacity="0.95"/>
  <text x="300" y="331" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="24" font-weight="800" fill="#045235" letter-spacing="4">AED</text>
</svg>`;

// Saubere synthetische Kartenkachel für reproduzierbare Offline-Screenshots ohne externe Kachelserver.
const MAP_TILE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">
  <rect width="256" height="256" fill="#eef3ee"/>
  <rect x="18" y="20" width="76" height="58" rx="4" fill="#dde5de" stroke="#c8d4ca"/>
  <rect x="136" y="16" width="96" height="66" rx="4" fill="#dde5de" stroke="#c8d4ca"/>
  <rect x="22" y="128" width="84" height="92" rx="4" fill="#dde5de" stroke="#c8d4ca"/>
  <rect x="148" y="138" width="82" height="78" rx="4" fill="#d5e5d8" stroke="#bfd5c4"/>
  <path d="M0 104 L256 104 M118 0 L118 256" stroke="#ffffff" stroke-width="14"/>
  <path d="M0 104 L256 104 M118 0 L118 256" stroke="#d8ded9" stroke-width="1"/>
  <path d="M0 236 L256 236" stroke="#ffffff" stroke-width="8"/>
</svg>`;

async function waitForServer(url, timeoutMs = 15_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      /* warten */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Preview server did not start at ${url}`);
}

const server = spawn("npx", ["vite", "preview", "--port", String(PORT), "--strictPort", "--host", "127.0.0.1"], {
  cwd: root,
  stdio: "ignore",
});

try {
  await waitForServer(BASE_URL);
  const browser = await chromium.launch();

  for (const lang of ["de", "en"]) {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      locale: lang === "de" ? "de-DE" : "en-US",
      permissions: ["geolocation"],
      geolocation: { latitude: 49.4456, longitude: 11.0825, accuracy: 8 },
    });
    const page = await context.newPage();

    await page.addInitScript((selectedLang) => {
      localStorage.setItem("aedjaeger-language", selectedLang);
      localStorage.setItem("aedjaeger-location-prompted", "1");
    }, lang);

    await page.route("https://tile.openstreetmap.org/**", (route) =>
      route.fulfill({ status: 200, contentType: "image/svg+xml", body: MAP_TILE_SVG }),
    );
    await page.route("**/api/auth/session", (route) =>
      route.fulfill({
        json: {
          authenticated: true,
          loginAvailable: true,
          developmentLoginAvailable: false,
          developmentSession: false,
          productionWriteAvailable: true,
          productionNewAedsAvailable: true,
          productionCorrectionsAvailable: true,
          productionWriteOwnerHash: "a".repeat(64),
        },
      }),
    );
    await page.route("**/api/osm/candidates/search", (route) =>
      route.fulfill({
        json: {
          status: "complete",
          coverage_radius_meters: 100,
          candidates: [
            {
              id: "node/9842104512",
              osmType: "node",
              coordinateQuality: "exact",
              source: "live",
              version: 3,
              position: { latitude: 49.44562, longitude: 11.08253 },
              tags: {
                emergency: "defibrillator",
                name: lang === "de" ? "Rathaus – Haupteingang" : "Town Hall – Main Entrance",
                "defibrillator:location": lang === "de" ? "Eingang" : "Entrance",
                check_date: "2025-11-12",
              },
            },
            {
              id: "node/9842104599",
              osmType: "node",
              coordinateQuality: "exact",
              source: "live",
              version: 2,
              position: { latitude: 49.44586, longitude: 11.08264 },
              tags: {
                emergency: "defibrillator",
                name: lang === "de" ? "Sparkasse – Foyer" : "Savings Bank – Foyer",
                check_date: "2025-08-03",
              },
            },
          ],
        },
      }),
    );
    await page.route("**/api/osm/node?**", (route) =>
      route.fulfill({
        json: {
          status: "ok",
          id: "node/9842104512",
          version: 3,
          tags: {
            check_date: "2025-11-12",
            "defibrillator:location": lang === "de" ? "Eingang" : "Entrance",
            access: "yes",
            opening_hours: "24/7",
            indoor: "no",
          },
        },
      }),
    );
    await page.route("**/api/osm/check-date", (route) =>
      route.fulfill({
        json: {
          status: "complete",
          version: 4,
          changeset_id: "160482910",
          osm_log: [
            { method: "GET", path: "/api/0.6/node/9842104512.json", status: 200 },
            { method: "PUT", path: "/api/0.6/changeset/create", status: 200 },
            { method: "POST", path: "/api/0.6/changeset/160482910/upload", status: 200 },
            { method: "PUT", path: "/api/0.6/changeset/160482910/close", status: 200 },
          ],
        },
      }),
    );

    // 1. Startbildschirm
    await page.goto(BASE_URL, { waitUntil: "networkidle" });
    await page.locator("#camera-input").waitFor({ state: "attached" });
    await page.waitForTimeout(250);
    await page.screenshot({ path: resolve(outDir, `${lang}-01-start.png`) });

    // Foto aufnehmen -> Sichtbestätigung -> Suche starten
    await page.evaluate((svg) => {
      const file = new File([svg], "aed-foto.svg", { type: "image/svg+xml", lastModified: Date.now() });
      const transfer = new DataTransfer();
      transfer.items.add(file);
      const input = document.querySelector("#camera-input");
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }, AED_PHOTO_SVG);

    await page.locator('[data-action="confirm-sighting"]').click();
    const confirmDate = page.locator('[data-action="confirm-photo-date"]');
    if (await confirmDate.isVisible().catch(() => false)) {
      await confirmDate.click();
    }
    const usePhone = page.locator('[data-action="use-phone-location"]');
    if (await usePhone.isVisible().catch(() => false)) {
      await usePhone.click();
    }

    // 2. Trefferliste & Karte
    await page.locator('[data-action="preview-candidate"]').first().waitFor({ state: "visible" });
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    await page.waitForTimeout(350);
    await page.screenshot({ path: resolve(outDir, `${lang}-02-search.png`) });

    // 3. Bestätigungsseite („Noch vorhanden“)
    await page.locator('[data-action="preview-candidate"]').first().click();
    await page.locator('[data-action="save-development-check"]').waitFor({ state: "visible" });
    await page.waitForTimeout(200);
    await page.screenshot({ path: resolve(outDir, `${lang}-03-confirm.png`) });

    // 4. Detailformular (über „Angaben ergänzen“), dann Speichern-Dialog (5.) direkt aus der Vorschau
    await page.locator('[data-action="open-existing-details"]').click();
    await page.locator("#detail-location").waitFor({ state: "visible" });
    await page.waitForTimeout(200);
    await page.screenshot({ path: resolve(outDir, `${lang}-04-details.png`) });

    // Zurück zur Vorschau über „Weiter ohne Angaben“ und speichern -> 5. Speicher-Dialog (Hydranten-Stil)
    await page.locator(".detail-footer button.button-primary, [data-action='details-continue']").first().click();
    await page.locator('[data-action="save-development-check"]').waitFor({ state: "visible" });
    await page.locator('[data-action="save-development-check"]').click();
    await page.locator("#save-dialog-close").waitFor({ state: "visible" });
    await page.waitForTimeout(250);
    await page.screenshot({ path: resolve(outDir, `${lang}-05-saved.png`) });

    await context.close();
  }

  await browser.close();
  console.log("Captured 10 help screenshots in public/help/img/");
} finally {
  server.kill("SIGTERM");
}
