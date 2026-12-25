import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
const HELP_LANGUAGES = ["de", "en", "pl", "ja", "fr", "es"] as const;

describe("help documentation website (/help/)", () => {
  it("provides generated static HTML pages for all six app languages without unresolved placeholders", () => {
    for (const code of HELP_LANGUAGES) {
      const htmlPath =
        code === "de"
          ? resolve(root, "public", "help", "index.html")
          : resolve(root, "public", "help", code, "index.html");
      expect(existsSync(htmlPath), htmlPath).toBe(true);
      const html = readFileSync(htmlPath, "utf8");
      expect(html).toContain(`<html lang="${code}"`);
      expect(html).toContain('href="/help/help.css"');
      expect(html).toContain('hreflang="x-default"');
      expect(html).not.toMatch(/\{\{[^}]+\}\}/u);
    }
  });

  it("includes every referenced mobile screenshot under public/help/img/", () => {
    const requiredShots = ["01-start", "02-search", "03-confirm", "04-details", "05-saved"];
    for (const lang of ["de", "en"]) {
      for (const shot of requiredShots) {
        const imgPath = resolve(root, "public", "help", "img", `${lang}-${shot}.png`);
        expect(existsSync(imgPath), imgPath).toBe(true);
      }
    }
  });
});
