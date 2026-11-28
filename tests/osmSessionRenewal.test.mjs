// Gleitende Anmeldung (Entscheidung des Projektinhabers vom 28.11.2026): Jede Nutzung verlängert die Sitzung auf
// 90 Tage ab jetzt, höchstens einmal pro Tag. Vorher galten feste 12 Stunden.
//
// Die Tests laufen gegen eine ECHTE SQLite-Datenbank aus allen Migrationen, mit eingeschalteten Fremdschlüsseln wie
// in D1. Nur so lässt sich zeigen, dass die bedingte UPDATE-Anweisung und das Mitlöschen des Schlüssels stimmen.
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { importOAuthEncryptionKey } from "../server/auth/osmOAuth";
import { OSM_TOKEN_FALLBACK_LIFETIME_MS } from "../server/auth/osmOidc";
import { findOSMOAuthToken, storeOSMOAuthToken } from "../server/storage/osmOAuthTokens";
import {
  createOSMSession,
  deleteOSMSession,
  findOSMSession,
  OSM_SESSION_LIFETIME_MS,
  OSM_SESSION_RENEWAL_INTERVAL_MS,
  renewOSMSession,
} from "../server/storage/osmSessions";
import worker from "../server/worker";

const migrationsDir = resolve(import.meta.dirname, "../migrations");
const keySecret = "k".repeat(43);
const sessionToken = "r".repeat(43);
const DAY = 24 * 60 * 60 * 1_000;
const start = Date.UTC(2026, 10, 28, 12);

function createDatabase() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const file of readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    sqlite.exec(readFileSync(resolve(migrationsDir, file), "utf8"));
  }
  return {
    sqlite,
    d1: {
      prepare(query) {
        let values = [];
        return {
          bind(...next) {
            values = next;
            return this;
          },
          async run() {
            const result = sqlite.prepare(query).run(...values);
            return { success: true, meta: { changes: Number(result.changes) } };
          },
          async first() {
            return sqlite.prepare(query).get(...values) ?? null;
          },
        };
      },
    },
  };
}

/** Angemeldete Sitzung wie nach dem OSM-Login: Sitzung plus Schlüssel mit dem Ersatz-Ablaufdatum. */
async function signedIn(at = start, tokenExpiresAt = at + OSM_TOKEN_FALLBACK_LIFETIME_MS) {
  const database = createDatabase();
  await createOSMSession(database.d1, sessionToken, "osm-subject-7", at, "production");
  const key = await importOAuthEncryptionKey(keySecret);
  await storeOSMOAuthToken(database.d1, sessionToken, "prod-access-token", tokenExpiresAt, at, key);
  return { ...database, key };
}

function sessionExpiry(sqlite) {
  return sqlite.prepare("SELECT expires_at FROM osm_sessions").get()?.expires_at;
}

describe("gleitende Anmeldung (90 Tage ab der letzten Nutzung)", () => {
  it("hält eine neue Anmeldung 90 Tage statt 12 Stunden", async () => {
    const { sqlite, d1, key } = await signedIn();
    expect(OSM_SESSION_LIFETIME_MS).toBe(90 * DAY);
    expect(sessionExpiry(sqlite)).toBe(start + 90 * DAY);
    // Nach 30 Tagen ohne Verlängerung: noch angemeldet, Schlüssel noch lesbar.
    await expect(findOSMSession(d1, sessionToken, start + 30 * DAY)).resolves.toMatchObject({
      subject: "osm-subject-7",
    });
    await expect(findOSMOAuthToken(d1, sessionToken, start + 30 * DAY, key)).resolves.toBe("prod-access-token");
  });

  it("verlängert bei Nutzung auf 90 Tage ab jetzt, aber höchstens einmal pro Tag", async () => {
    const { sqlite, d1 } = await signedIn();
    // Am selben Tag: keine Verlängerung, kein Schreibzugriff.
    await expect(renewOSMSession(d1, sessionToken, start + 60_000)).resolves.toBeNull();
    expect(sessionExpiry(sqlite)).toBe(start + 90 * DAY);
    // Nach etwas mehr als einem Tag: neue 90 Tage ab jetzt.
    const later = start + OSM_SESSION_RENEWAL_INTERVAL_MS + 1;
    await expect(renewOSMSession(d1, sessionToken, later)).resolves.toBe(later + 90 * DAY);
    expect(sessionExpiry(sqlite)).toBe(later + 90 * DAY);
  });

  it("hält bei regelmäßiger Nutzung über Monate, bis man sich abmeldet", async () => {
    const { sqlite, d1, key } = await signedIn();
    // Ein Jahr lang alle 60 Tage einmal geöffnet: immer angemeldet, Schlüssel immer lesbar.
    for (let day = 60; day <= 360; day += 60) {
      const at = start + day * DAY;
      await expect(findOSMSession(d1, sessionToken, at)).resolves.not.toBeNull();
      await expect(renewOSMSession(d1, sessionToken, at)).resolves.toBe(at + 90 * DAY);
      await expect(findOSMOAuthToken(d1, sessionToken, at, key)).resolves.toBe("prod-access-token");
    }
    // Abmelden löscht Sitzung und Schlüssel sofort.
    await deleteOSMSession(d1, sessionToken);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM osm_sessions").get()).toEqual({ n: 0 });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM osm_oauth_tokens").get()).toEqual({ n: 0 });
  });

  it("verlängert eine abgelaufene Sitzung nicht (90 Tage ohne Nutzung heißt: neu anmelden)", async () => {
    const { sqlite, d1 } = await signedIn();
    const expired = start + 90 * DAY;
    await expect(renewOSMSession(d1, sessionToken, expired)).resolves.toBeNull();
    await expect(findOSMSession(d1, sessionToken, expired)).resolves.toBeNull();
    expect(sessionExpiry(sqlite)).toBe(start + 90 * DAY);
  });

  it("verlängert nie über das Ablaufdatum des OSM-Schlüssels hinaus", async () => {
    // Fall: OpenStreetMap nennt ein Ablaufdatum (heute nicht), hier 100 Tage.
    const tokenEnd = start + 100 * DAY;
    const { sqlite, d1 } = await signedIn(start, tokenEnd);
    const at = start + 30 * DAY;
    await expect(renewOSMSession(d1, sessionToken, at)).resolves.toBe(tokenEnd);
    expect(sessionExpiry(sqlite)).toBe(tokenEnd);
    // Steht die Sitzung schon am Schlüsselende, gibt es nichts mehr zu verlängern.
    await expect(renewOSMSession(d1, sessionToken, at + 2 * DAY)).resolves.toBeNull();
  });

  it("verlängert bei zwei gleichzeitigen Aufrufen genau einmal", async () => {
    const { d1 } = await signedIn();
    const at = start + 10 * DAY;
    const results = await Promise.all([
      renewOSMSession(d1, sessionToken, at),
      renewOSMSession(d1, sessionToken, at + 5),
    ]);
    expect(results.filter((value) => value !== null)).toHaveLength(1);
  });

  it("ignoriert unbekannte oder ungültige Sitzungsschlüssel", async () => {
    const { d1 } = await signedIn();
    await expect(renewOSMSession(d1, "x".repeat(43), start + 10 * DAY)).resolves.toBeNull();
    await expect(renewOSMSession(d1, "zu-kurz", start + 10 * DAY)).resolves.toBeNull();
  });
});

describe("Sitzungsabfrage der App setzt das Cookie mit der neuen Laufzeit", () => {
  async function askSession(database) {
    return worker.fetch(
      new Request("https://aedjaeger.de/api/auth/session", {
        headers: { Cookie: `__Host-aedjaeger_osm_session=${sessionToken}` },
      }),
      {
        ASSETS: { fetch: async () => new Response("") },
        DB: database.d1,
        OSM_OAUTH_ENCRYPTION_KEY: keySecret,
        OSM_PROD_LOGIN_ENABLED: "true",
        OSM_CLIENT_ID: "client",
        OSM_CLIENT_SECRET: "secret",
        OSM_REDIRECT_URI: "https://aedjaeger.de/api/auth/osm/callback",
      },
    );
  }

  it("erneuert Sitzung und Cookie, wenn die letzte Verlängerung mehr als einen Tag zurückliegt", async () => {
    // Die Abfrage nutzt die echte Uhr; die Anmeldung liegt deshalb zwei Tage vor jetzt.
    const database = await signedIn(Date.now() - 2 * DAY);
    const before = Date.now();
    const response = await askSession(database);
    expect(await response.json()).toMatchObject({ authenticated: true });
    const cookie = response.headers.get("Set-Cookie") ?? "";
    expect(cookie).toContain(`__Host-aedjaeger_osm_session=${sessionToken}`);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    const maxAge = Number(/Max-Age=(\d+)/u.exec(cookie)?.[1]);
    expect(maxAge).toBeGreaterThan(90 * 24 * 60 * 60 - 60);
    expect(maxAge).toBeLessThanOrEqual(90 * 24 * 60 * 60);
    expect(sessionExpiry(database.sqlite)).toBeGreaterThanOrEqual(before + 90 * DAY);
  });

  it("setzt kein Cookie, wenn heute schon verlängert wurde", async () => {
    const database = await signedIn(Date.now());
    const response = await askSession(database);
    expect(await response.json()).toMatchObject({ authenticated: true });
    expect(response.headers.get("Set-Cookie")).toBeNull();
  });

  it("bleibt angemeldet, auch wenn die Verlängerung scheitert", async () => {
    const database = await signedIn(Date.now() - 2 * DAY);
    const failingUpdate = {
      prepare(query) {
        if (query.startsWith("UPDATE osm_sessions")) throw new Error("D1 nicht erreichbar");
        return database.d1.prepare(query);
      },
    };
    const response = await askSession({ ...database, d1: failingUpdate });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ authenticated: true });
    expect(response.headers.get("Set-Cookie")).toBeNull();
  });
});
