import { readStoredValue, removeStoredValue, writeStoredValue } from "../storage/safeStorage";

/**
 * Sichtbarkeit der Anmeldung am OSM-Testserver (Entscheidung des Projektinhabers vom 29.11.2026).
 *
 * Normale Nutzer sollen nur „Mit OpenStreetMap anmelden“ sehen. Der Knopf für den Testserver erscheint erst, wenn
 * jemand die App einmal mit `?testserver` aufruft (zum Beispiel https://aedjaeger.de/?testserver). Das Gerät merkt sich
 * das im Browser-Speicher, auch in der installierten App. `?testserver=aus` (oder `off`, `0`, `false`, `nein`) blendet
 * ihn wieder aus.
 *
 * Wichtig: Das ist nur ein Verstecken, kein Schutz. Wer die Adresse kennt, sieht den Knopf. Ob die Testserver-Anmeldung
 * überhaupt geht, entscheidet weiter allein der Betreiber-Schalter `OSM_DEV_LOGIN_ENABLED` auf dem Server.
 */
export const TEST_SERVER_VISIBILITY_KEY = "aedjaeger-show-test-server";
export const TEST_SERVER_URL_PARAMETER = "testserver";
const HIDE_VALUES = new Set(["aus", "off", "0", "false", "nein", "no"]);

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/**
 * Wertet `?testserver` in der Adresse aus, merkt sich die Wahl und gibt die Adresse ohne diesen Teil zurück.
 * Rückgabe `null`: Die Adresse enthält den Parameter nicht, es gibt nichts zu tun.
 */
export function applyTestServerUrlFlag(url: URL, storage?: StorageLike): URL | null {
  if (!url.searchParams.has(TEST_SERVER_URL_PARAMETER)) return null;
  const value = (url.searchParams.get(TEST_SERVER_URL_PARAMETER) ?? "").trim().toLowerCase();
  if (HIDE_VALUES.has(value)) removeStoredValue(TEST_SERVER_VISIBILITY_KEY, storage);
  else writeStoredValue(TEST_SERVER_VISIBILITY_KEY, "1", storage);
  const cleaned = new URL(url.href);
  cleaned.searchParams.delete(TEST_SERVER_URL_PARAMETER);
  return cleaned;
}

/** true, wenn dieses Gerät den Testserver-Knopf zeigen soll. Ohne lesbaren Speicher: versteckt. */
export function isTestServerShown(storage?: StorageLike): boolean {
  return readStoredValue(TEST_SERVER_VISIBILITY_KEY, storage) === "1";
}
