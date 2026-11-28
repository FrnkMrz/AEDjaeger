import { sha256Hex } from "../crypto/hash";
import type { OSMEnvironment } from "../auth/osmProvider";
import type { D1Database } from "./d1";
import { hashOSMDevelopmentWriteOwner, migrateLegacyOSMDevelopmentWriteOwner } from "./osmDevelopmentWriteOperations";

const DAY_MS = 24 * 60 * 60 * 1_000;

/**
 * Wie lange eine Anmeldung ohne Nutzung hält (Entscheidung des Projektinhabers vom 28.11.2026: gleitend 90 Tage,
 * vorher fest 12 Stunden). Jede Nutzung der App verlängert die Sitzung wieder auf 90 Tage ab jetzt
 * (`renewOSMSession`). Wer die App regelmäßig nutzt, bleibt also angemeldet, bis er sich abmeldet.
 */
export const OSM_SESSION_LIFETIME_MS = 90 * DAY_MS;

/**
 * Höchstens einmal pro Tag wird verlängert. So schreibt nicht jeder Seitenaufruf in die Datenbank, und die
 * Anmeldung hält trotzdem praktisch volle 90 Tage ab der letzten Nutzung.
 */
export const OSM_SESSION_RENEWAL_INTERVAL_MS = DAY_MS;

type StoredOSMSession = { osm_subject: string; osm_environment: OSMEnvironment };

/** Speichert nur einen Hash des Browser-Cookies sowie OSM-Kennung und Anbieterumgebung. */
export async function createOSMSession(
  database: D1Database,
  sessionToken: string,
  osmSubject: string,
  now: number,
  osmEnvironment: OSMEnvironment = "production",
  cryptoApi: Crypto = crypto,
): Promise<void> {
  if (
    !isSecret(sessionToken) ||
    !isSubject(osmSubject) ||
    !isOSMEnvironment(osmEnvironment) ||
    !Number.isSafeInteger(now) ||
    now < 0
  ) {
    throw new Error("Ungültige OSM-Sitzung.");
  }

  try {
    const sessionHash = await sha256Hex(sessionToken, cryptoApi);
    const cleanup = await database
      .prepare(
        `DELETE FROM osm_sessions WHERE expires_at <= ? AND session_hash NOT IN (
         SELECT legacy_session_hash FROM osm_development_write_operations
         WHERE legacy_session_hash IS NOT NULL AND expires_at > ?
       )`,
      )
      .bind(now, now)
      .run();
    if (!cleanup.success) throw new Error("D1 cleanup failed");
    const result = await database
      .prepare(
        "INSERT INTO osm_sessions (session_hash, osm_subject, osm_environment, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
      )
      .bind(sessionHash, osmSubject, osmEnvironment, now, now + OSM_SESSION_LIFETIME_MS)
      .run();
    if (!result.success || result.meta?.changes !== 1) throw new Error("D1 insert failed");
  } catch {
    throw new Error("Die OSM-Sitzung konnte nicht sicher angelegt werden.");
  }
}

export async function findOSMSession(
  database: D1Database,
  sessionToken: string,
  now: number,
  cryptoApi: Crypto = crypto,
): Promise<{ subject: string; environment: OSMEnvironment } | null> {
  if (!isSecret(sessionToken) || !Number.isSafeInteger(now) || now < 0) return null;

  try {
    const sessionHash = await sha256Hex(sessionToken, cryptoApi);
    const session = await database
      .prepare("SELECT osm_subject, osm_environment FROM osm_sessions WHERE session_hash = ? AND expires_at > ?")
      .bind(sessionHash, now)
      .first<StoredOSMSession>();
    return session && isSubject(session.osm_subject) && isOSMEnvironment(session.osm_environment)
      ? { subject: session.osm_subject, environment: session.osm_environment }
      : null;
  } catch {
    throw new Error("Die OSM-Sitzung konnte nicht geprüft werden.");
  }
}

export async function deleteOSMSession(
  database: D1Database,
  sessionToken: string,
  recoverySecret?: string,
  cryptoApi: Crypto = crypto,
): Promise<void> {
  if (!isSecret(sessionToken)) return;
  try {
    const sessionHash = await sha256Hex(sessionToken, cryptoApi);
    const session = await database
      .prepare("SELECT osm_subject, osm_environment FROM osm_sessions WHERE session_hash = ?")
      .bind(sessionHash)
      .first<StoredOSMSession>();
    if (session && isSubject(session.osm_subject) && isOSMEnvironment(session.osm_environment)) {
      if (session.osm_environment === "development" && !recoverySecret) throw new Error("Missing recovery secret");
      if (recoverySecret) {
        const ownerHash = await hashOSMDevelopmentWriteOwner(
          { subject: session.osm_subject, environment: session.osm_environment },
          recoverySecret,
          cryptoApi,
        );
        await migrateLegacyOSMDevelopmentWriteOwner(database, sessionHash, ownerHash);
      }
    }
    const result = await database.prepare("DELETE FROM osm_sessions WHERE session_hash = ?").bind(sessionHash).run();
    if (!result.success) throw new Error("D1 delete failed");
  } catch {
    throw new Error("Die OSM-Sitzung konnte nicht beendet werden.");
  }
}

/** Widerruft eine vorhandene Sitzung, bevor ein neues Cookie ausgegeben wird. */
export async function rotateOSMSession(
  database: D1Database,
  previousToken: string | null,
  nextToken: string,
  osmSubject: string,
  now: number,
  osmEnvironment: OSMEnvironment = "production",
  recoverySecret?: string,
  cryptoApi: Crypto = crypto,
): Promise<void> {
  if (previousToken === nextToken) throw new Error("Ungültige OSM-Sitzungsrotation.");
  if (previousToken) await deleteOSMSession(database, previousToken, recoverySecret, cryptoApi);
  await createOSMSession(database, nextToken, osmSubject, now, osmEnvironment, cryptoApi);
}

/**
 * Verlängert eine gültige Sitzung auf 90 Tage ab `now` (gleitendes Ablaufdatum).
 *
 * Regeln:
 *  - Nur eine noch gültige Sitzung wird verlängert. Eine abgelaufene bleibt abgelaufen (neu anmelden).
 *  - Höchstens einmal pro Tag (siehe OSM_SESSION_RENEWAL_INTERVAL_MS).
 *  - Nie über das Ablaufdatum des gespeicherten OSM-Zugangsschlüssels hinaus. Sonst wäre man scheinbar angemeldet,
 *    könnte aber nicht mehr speichern. (OpenStreetMap selbst nennt heute kein Ablaufdatum; dann gilt das sehr ferne
 *    Ersatzdatum aus der Anmeldung.)
 *  - Die Änderung greift nur, wenn das Ablaufdatum noch dasselbe ist wie beim Lesen. Öffnen zwei Tabs die App
 *    gleichzeitig, verlängert genau einer; der andere ändert nichts.
 *
 * Rückgabe: das neue Ablaufdatum, oder null, wenn nichts verlängert wurde. Der Aufrufer setzt dann das Cookie neu.
 */
export async function renewOSMSession(
  database: D1Database,
  sessionToken: string,
  now: number,
  cryptoApi: Crypto = crypto,
): Promise<number | null> {
  if (!isSecret(sessionToken) || !Number.isSafeInteger(now) || now < 0) return null;
  const sessionHash = await sha256Hex(sessionToken, cryptoApi);
  const row = await database
    .prepare(
      `SELECT s.expires_at AS session_expires_at, t.token_expires_at AS token_expires_at
       FROM osm_sessions s LEFT JOIN osm_oauth_tokens t ON t.session_hash = s.session_hash
       WHERE s.session_hash = ? AND s.expires_at > ?`,
    )
    .bind(sessionHash, now)
    .first<{ session_expires_at: number; token_expires_at: number | null }>();
  if (!row || !Number.isSafeInteger(row.session_expires_at)) return null;
  if (row.session_expires_at > now + OSM_SESSION_LIFETIME_MS - OSM_SESSION_RENEWAL_INTERVAL_MS) return null;
  const tokenLimit =
    typeof row.token_expires_at === "number" && Number.isSafeInteger(row.token_expires_at)
      ? row.token_expires_at
      : Number.MAX_SAFE_INTEGER;
  const next = Math.min(now + OSM_SESSION_LIFETIME_MS, tokenLimit);
  if (next <= row.session_expires_at) return null;
  const result = await database
    .prepare("UPDATE osm_sessions SET expires_at = ? WHERE session_hash = ? AND expires_at = ?")
    .bind(next, sessionHash, row.session_expires_at)
    .run();
  return result.success && result.meta?.changes === 1 ? next : null;
}

function isOSMEnvironment(value: unknown): value is OSMEnvironment {
  return value === "production" || value === "development";
}

function isSecret(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/u.test(value);
}

function isSubject(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 255;
}
