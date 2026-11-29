import { describe, expect, it } from "vitest";
import {
  applyTestServerUrlFlag,
  isTestServerShown,
  TEST_SERVER_VISIBILITY_KEY,
} from "../src/auth/testServerVisibility";

/** Kleiner Speicher im Arbeitsspeicher statt localStorage. */
function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

describe("Testserver-Knopf ein- und ausblenden", () => {
  it("ist ohne Wahl versteckt", () => {
    expect(isTestServerShown(memoryStorage())).toBe(false);
  });

  it("blendet ihn mit ?testserver ein, merkt es sich und entfernt den Parameter aus der Adresse", () => {
    const storage = memoryStorage();
    const cleaned = applyTestServerUrlFlag(new URL("https://aedjaeger.de/?testserver&x=1#oben"), storage);
    expect(cleaned?.href).toBe("https://aedjaeger.de/?x=1#oben");
    expect(storage.values.get(TEST_SERVER_VISIBILITY_KEY)).toBe("1");
    expect(isTestServerShown(storage)).toBe(true);
  });

  it.each(["aus", "AUS", "off", "0", "false", "nein", "no"])("blendet ihn mit ?testserver=%s wieder aus", (value) => {
    const storage = memoryStorage();
    applyTestServerUrlFlag(new URL("https://aedjaeger.de/?testserver"), storage);
    const cleaned = applyTestServerUrlFlag(new URL(`https://aedjaeger.de/?testserver=${value}`), storage);
    expect(cleaned?.href).toBe("https://aedjaeger.de/");
    expect(isTestServerShown(storage)).toBe(false);
  });

  it("ändert nichts, wenn die Adresse den Parameter nicht enthält", () => {
    const storage = memoryStorage();
    expect(applyTestServerUrlFlag(new URL("https://aedjaeger.de/?login=error"), storage)).toBeNull();
    expect(storage.values.size).toBe(0);
  });

  it("bleibt versteckt, wenn der Browser-Speicher nicht lesbar ist", () => {
    const broken = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("SecurityError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };
    expect(() => applyTestServerUrlFlag(new URL("https://aedjaeger.de/?testserver"), broken)).not.toThrow();
    expect(isTestServerShown(broken)).toBe(false);
  });
});
