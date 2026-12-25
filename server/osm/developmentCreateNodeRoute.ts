import { importOAuthEncryptionKey } from "../auth/osmOAuth";
import { findOSMSession } from "../storage/osmSessions";
import { findOSMOAuthToken } from "../storage/osmOAuthTokens";
import {
  claimOSMDevelopmentUpload,
  failEmptyUncertainOSMDevelopmentWrite,
  failStaleStartedOSMDevelopmentWrite,
  findOSMDevelopmentWrite,
  finishStartedOSMDevelopmentWrite,
  hashOSMDevelopmentWriteOwner,
  hashOSMDevelopmentWriteValue,
  migrateLegacyOSMDevelopmentWriteOwner,
  recordOSMDevelopmentChangeset,
  reserveOSMDevelopmentWrite,
  productionWriteLimitsFrom,
  type ProductionWriteLimitEnvironment,
  reserveOSMProductionWrite,
  touchStartedOSMDevelopmentWrite,
  updateOSMDevelopmentWrite,
  type OSMDevelopmentWriteOperation,
} from "../storage/osmDevelopmentWriteOperations";
import type { D1Database } from "../storage/d1";
import { requestOSMApi, type OSMApiEnvironment } from "./developmentApi";
import { escapeXml, withoutXmlDeclaration } from "./xmlText";
import { createChangeset, closeChangeset } from "./changeset";
import { distanceMeters } from "../../src/domain/candidateMatch";
import {
  BodyTooLargeError,
  isCrossOrigin,
  isRecord,
  jsonResponse,
  readOSMSessionCookie,
  readLimitedBody,
  readLimitedText,
} from "../http/requestGuards";
import { NEARBY_RADIUS_METERS } from "../../src/domain/matchPolicy";
import { isAcceptableObservationDate } from "./observationDate";
import { validateDetailTags, type DetailTags } from "../../src/contracts/aedDetails";
import { isChangesetLocale, PRODUCTION_CHANGESET_COMMENTS } from "../../src/contracts/changesetComment";

// Genug Platz für alle Detailtags auch mit Mehrbyte-Zeichen (Japanisch: 3 Byte je Zeichen). Die Längengrenzen aus
// src/contracts/aedDetails.ts halten die Anfrage trotzdem klein.
const MAX_BODY_BYTES = 8_192;
const MAX_MAP_BYTES = 512 * 1_024;
const MAX_RESPONSE_BYTES = 1_024;
// Die Statusantwort eines Änderungssatzes (JSON oder XML) kann mit Tags und Ausdehnung länger als 1 KiB sein.

type Environment = {
  DB?: D1Database;
  OSM_DEV_WRITES_ENABLED?: string;
  OSM_OAUTH_ENCRYPTION_KEY?: string;
  /** Echtes OSM (Etappe Q5): Neuanlagen brauchen BEIDE Schalter. Standard: aus. */
  OSM_PROD_WRITES_ENABLED?: string;
  OSM_PROD_NEW_AEDS_ENABLED?: string;
} & ProductionWriteLimitEnvironment;
type Dependencies = {
  fetch?: typeof fetch;
  now?: () => number;
  crypto?: Crypto;
  /** Intern: Ziel-Umgebung. Setzt nur der Server selbst (aus der Route), nie der Browser. Standard: Testserver. */
  osmEnvironment?: OSMApiEnvironment;
};

/** Die OSM-Umgebung dieses Aufrufs; ohne Angabe immer der Testserver. */
function osmEnvironmentOf(dependencies: Dependencies): OSMApiEnvironment {
  return dependencies.osmEnvironment ?? "development";
}
type CreateRequest = {
  recovery_identity: string;
  operation_id: string;
  confirmed: true;
  latitude: number;
  longitude: number;
  observed_on: string;
  /**
   * Geprüfte Detailtags aus dem gemeinsamen Vertrag (src/contracts/aedDetails.ts). Leer, wenn die Person nichts
   * angegeben hat. Ältere App-Versionen senden nur `location_description`; parseRequest macht daraus dieselbe Form.
   */
  details: DetailTags;
  confirmed_different_candidate_ids: string[];
  /** Sprache der App (de, en, pl, ja, fr, es). Geht beim echten OSM als `locale` an das Changeset. */
  locale?: string;
};
/** Creates one confirmed AED node, using only the fixed OSM development API. */
export async function handleDevelopmentCreateNode(
  request: Request,
  environment: Environment,
  dependencies: Dependencies = {},
): Promise<Response> {
  return handleCreateNode(request, environment, { ...dependencies, osmEnvironment: "development" });
}

/**
 * Trägt einen neuen AED im ECHTEN OSM ein (Etappe Q5, Entscheidung vom 26.11.2026).
 *
 * Dieselbe, auf dem Testserver erprobte Logik wie oben: Vorgangs-ID, erneute frische Kartenabfrage unmittelbar vor dem
 * Anlegen (Schutz vor Doppelten), Wiederaufnahme nach Netzabbruch ohne zweites Anlegen. Zusätzlich gilt hier:
 *  - zwei Schalter: `OSM_PROD_WRITES_ENABLED` und `OSM_PROD_NEW_AEDS_ENABLED` (beide Standard aus),
 *  - eine Sitzung am echten OSM (ein Testserver-Token geht nie an das echte OSM),
 *  - das Tageslimit je Konto (20); eine Grenze je Objekt gibt es für ein noch nicht vorhandenes Objekt nicht,
 *  - Changeset mit `source=survey`, `locale` und dem zweisprachigen Kommentar, den die App vorher zeigt.
 */
export async function handleProductionCreateNode(
  request: Request,
  environment: Environment,
  dependencies: Dependencies = {},
): Promise<Response> {
  return handleCreateNode(request, environment, { ...dependencies, osmEnvironment: "production" });
}

async function handleCreateNode(
  request: Request,
  environment: Environment,
  dependencies: Dependencies,
): Promise<Response> {
  const production = osmEnvironmentOf(dependencies) === "production";
  if (request.method !== "POST") return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "POST" });
  const origin = new URL(request.url).origin;
  if (isCrossOrigin(request, origin)) return jsonResponse({ error: "invalid_origin" }, 403);
  const enabled = production
    ? environment.OSM_PROD_WRITES_ENABLED === "true" && environment.OSM_PROD_NEW_AEDS_ENABLED === "true"
    : environment.OSM_DEV_WRITES_ENABLED === "true";
  const unavailableError = production ? "production_write_unavailable" : "development_write_unavailable";
  if (!environment.DB || !environment.OSM_OAUTH_ENCRYPTION_KEY) {
    return jsonResponse({ error: unavailableError }, 503);
  }
  if (!enabled) {
    const reconciled = await tryReconcileCreateWhileDisabled(request, environment, dependencies);
    if (reconciled) return reconciled;
    return jsonResponse({ error: unavailableError }, 503);
  }
  if (request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return jsonResponse({ error: "unsupported_media_type" }, 415);
  }
  const sessionToken = readOSMSessionCookie(request.headers.get("Cookie"));
  if (!sessionToken) return jsonResponse({ error: "authentication_required" }, 401);
  const now = (dependencies.now ?? Date.now)();
  let session: { subject: string; environment: "production" | "development" } | null;
  try {
    session = await findOSMSession(environment.DB, sessionToken, now, dependencies.crypto);
  } catch {
    return jsonResponse({ error: "session_unavailable" }, 503);
  }
  // Die Sitzung muss zur Route passen: Ein Testserver-Token geht nie an das echte OSM und umgekehrt.
  if (session?.environment !== osmEnvironmentOf(dependencies))
    return jsonResponse({ error: production ? "production_session_required" : "development_session_required" }, 403);

  let input: CreateRequest;
  try {
    input = parseRequest(await readLimitedBody(request, MAX_BODY_BYTES), now);
  } catch (error) {
    return jsonResponse(
      { error: error instanceof BodyTooLargeError ? "request_too_large" : "invalid_request" },
      error instanceof BodyTooLargeError ? 413 : 400,
    );
  }

  let token: string;
  let ownerHash: string;
  let requestHash: string;
  try {
    const key = await importOAuthEncryptionKey(environment.OSM_OAUTH_ENCRYPTION_KEY);
    const storedToken = await findOSMOAuthToken(environment.DB, sessionToken, now, key, dependencies.crypto);
    if (!storedToken)
      return jsonResponse(
        { error: production ? "production_token_unavailable" : "development_token_unavailable" },
        401,
      );
    token = storedToken;
    ownerHash = await hashOSMDevelopmentWriteOwner(session, environment.OSM_OAUTH_ENCRYPTION_KEY, dependencies.crypto);
    if (input.recovery_identity && input.recovery_identity !== ownerHash)
      return jsonResponse({ error: "recovery_identity_mismatch" }, 403);
    input.recovery_identity = ownerHash;
    requestHash = await hashOSMDevelopmentWriteValue(serializeCreateRequestForHash(input), dependencies.crypto);
    const legacySessionHash = await hashOSMDevelopmentWriteValue(sessionToken, dependencies.crypto);
    await migrateLegacyOSMDevelopmentWriteOwner(environment.DB, legacySessionHash, ownerHash);
  } catch {
    return jsonResponse({ error: "development_write_unavailable" }, 503);
  }

  let reserved: Awaited<ReturnType<typeof reserveOSMDevelopmentWrite>>;
  try {
    if (production) {
      // Echtes OSM: Reservierung samt Tageslimit in einem Schritt. Greift das Limit, geht nichts an OSM.
      const limits = productionWriteLimitsFrom(environment);
      const reservation = await reserveOSMProductionWrite(
        environment.DB,
        {
          ownerHash,
          operationId: input.operation_id,
          requestHash,
          targetId: null,
          now,
        },
        limits,
      );
      // Die Antwort nennt die geltenden Grenzen, damit die App die eingestellten Zahlen zeigt und nicht feste.
      if (reservation.kind === "limited") {
        return jsonResponse(
          {
            error: reservation.reason,
            limits: { per_account_per_day: limits.perAccountPerDay, per_aed_per_day: limits.perObjectPerWindow },
          },
          429,
        );
      }
      reserved = { operation: reservation.operation, created: reservation.created };
    } else {
      reserved = await reserveOSMDevelopmentWrite(environment.DB, ownerHash, input.operation_id, requestHash, now);
    }
  } catch {
    return jsonResponse({ error: "write_status_unavailable" }, 503);
  }
  const operation = reserved.operation;
  if (operation.request_hash !== requestHash) return jsonResponse({ error: "operation_id_conflict" }, 409);
  if (operation.state === "complete") return completeResponse(operation);
  if (operation.state === "conflict") return jsonResponse({ error: "nearby_aed_found" }, 409);
  if (operation.state === "failed") return jsonResponse({ error: "write_failed" }, 422);

  if (!reserved.created) {
    if (operation.state === "uploaded")
      return finishChangeset(environment.DB, ownerHash, input.operation_id, operation, token, dependencies);
    if (operation.state === "uploading" || operation.state === "uncertain") {
      return reconcileUncertainCreate(environment.DB, ownerHash, input, operation, token, dependencies);
    }
    if (operation.state === "changeset-created") {
      const claimed = await safelyClaimUpload(
        environment.DB,
        ownerHash,
        input.operation_id,
        (dependencies.now ?? Date.now)(),
      );
      if (!claimed) return jsonResponse({ status: "pending" }, 202);
      // Wiederaufnahme vor dem Upload (z. B. nach einem Datenbankfehler direkt nach dem Öffnen des Changesets): Seit der
      // ersten Prüfung kann jemand einen AED in der Nähe eingetragen haben. Deshalb hier erneut frisch prüfen, bevor
      // hochgeladen wird. Der Upload-Anspruch (claim) bleibt bestehen und verhindert parallele Wiederholungen.
      const resumeCheck = await recheckBeforeResumedUpload(
        environment.DB,
        ownerHash,
        input,
        operation,
        token,
        dependencies,
      );
      if (resumeCheck) return resumeCheck;
      return uploadCreatedNode(environment.DB, ownerHash, input, operation, token, dependencies);
    }
    if (operation.state === "started") {
      const currentTime = (dependencies.now ?? Date.now)();
      try {
        if (await failStaleStartedOSMDevelopmentWrite(environment.DB, ownerHash, input.operation_id, currentTime)) {
          return jsonResponse({ error: "write_failed" }, 422);
        }
      } catch {
        return jsonResponse({ error: "write_status_unavailable" }, 503);
      }
    }
    return jsonResponse({ status: "pending" }, 202);
  }

  let possibleDuplicate: boolean;
  try {
    possibleDuplicate = await findNearbyAed(input, token, dependencies.fetch ?? fetch, osmEnvironmentOf(dependencies));
  } catch {
    await safelyFinishStarted(
      environment.DB,
      ownerHash,
      input.operation_id,
      "failed",
      (dependencies.now ?? Date.now)(),
    );
    return jsonResponse({ error: "development_api_unavailable" }, 502);
  }
  // If a second request retired this operation while the map lookup was slow,
  // this compare-and-set prevents it from opening a changeset afterwards.
  if (!(await safelyTouchStarted(environment.DB, ownerHash, input.operation_id, (dependencies.now ?? Date.now)()))) {
    return jsonResponse({ error: "write_failed" }, 422);
  }
  if (possibleDuplicate) {
    const marked = await safelyFinishStarted(
      environment.DB,
      ownerHash,
      input.operation_id,
      "conflict",
      (dependencies.now ?? Date.now)(),
    );
    return marked ? jsonResponse({ error: "nearby_aed_found" }, 409) : jsonResponse({ error: "write_failed" }, 422);
  }

  let changesetId: string;
  try {
    changesetId = await createChangeset(
      token,
      production ? PRODUCTION_CHANGESET_COMMENTS.create : "AEDjaeger: AED mapped on site",
      dependencies.fetch ?? fetch,
      { environment: osmEnvironmentOf(dependencies), locale: input.locale },
    );
  } catch {
    // No node upload has started yet, so an empty changeset cannot create a duplicate AED.
    await safelyFinishStarted(
      environment.DB,
      ownerHash,
      input.operation_id,
      "failed",
      (dependencies.now ?? Date.now)(),
    );
    return jsonResponse({ error: "development_api_unavailable" }, 502);
  }
  let changesetRecorded: boolean;
  try {
    changesetRecorded = await recordOSMDevelopmentChangeset(environment.DB, {
      ownerHash,
      operationId: input.operation_id,
      changesetId,
      now: (dependencies.now ?? Date.now)(),
    });
  } catch {
    // A database error can happen after the update committed. Leave the changeset
    // open so a retry can use it if D1 recorded it; stale `started` rows are
    // retired separately after their lease expires.
    return jsonResponse({ error: "write_status_unavailable" }, 503);
  }
  if (!changesetRecorded) {
    await closeChangeset(token, changesetId, dependencies.fetch ?? fetch, osmEnvironmentOf(dependencies));
    return jsonResponse({ error: "write_failed" }, 422);
  }
  const claimed = await safelyClaimUpload(
    environment.DB,
    ownerHash,
    input.operation_id,
    (dependencies.now ?? Date.now)(),
  );
  if (!claimed) return jsonResponse({ status: "pending" }, 202);
  return uploadCreatedNode(
    environment.DB,
    ownerHash,
    input,
    { ...operation, state: "changeset-created", changeset_id: changesetId },
    token,
    dependencies,
  );
}

async function findNearbyAed(
  input: CreateRequest,
  token: string,
  fetcher: typeof fetch,
  environment: OSMApiEnvironment,
): Promise<boolean> {
  // The browser's earlier versioned AED-index result is useful for the UI but is not trusted
  // to authorize a create. Re-read one small authoritative OSM API box here.
  // Dieselbe Reichweite wie die Suche in der App (siehe src/domain/matchPolicy.ts): Der Kasten ist etwas größer als
  // 50 m, die Entfernung der einzelnen Knoten wird unten genau geprüft. Ein AED, den die Suche nie gezeigt hat,
  // soll das Anlegen nicht blockieren.
  const latitudePadding = (NEARBY_RADIUS_METERS * 1.2) / 111_320;
  const longitudePadding = Math.min(0.01, latitudePadding / Math.max(0.1, Math.cos((input.latitude * Math.PI) / 180)));
  const response = await requestOSMApi(
    environment,
    "/api/0.6/map.json",
    token,
    {
      method: "GET",
      bbox: {
        west: Math.max(-180, input.longitude - longitudePadding),
        south: Math.max(-90, input.latitude - latitudePadding),
        east: Math.min(180, input.longitude + longitudePadding),
        north: Math.min(90, input.latitude + latitudePadding),
      },
    },
    fetcher,
  );
  if (!response.ok) throw new Error("OSM development map check failed");
  let payload: unknown;
  try {
    payload = JSON.parse(await readLimitedText(response, MAX_MAP_BYTES));
  } catch {
    throw new Error("Invalid OSM map response");
  }
  if (!isRecord(payload) || !Array.isArray(payload.elements) || payload.elements.length > 5_000)
    throw new Error("Incomplete OSM map response");
  for (const element of payload.elements) {
    if (
      !isRecord(element) ||
      !["node", "way", "relation"].includes(String(element.type)) ||
      (element.tags !== undefined && !isStringRecord(element.tags))
    ) {
      throw new Error("Invalid OSM map element");
    }
    if (isStringRecord(element.tags) && element.tags.emergency === "defibrillator") {
      if (!isNumericId(typeof element.id === "number" ? String(element.id) : undefined)) return true;
      // Ein Knoten außerhalb des Nahbereichs (über 50 m) zählt nicht. Wege und Relationen haben im Kartenabruf keinen
      // sicheren Punkt; sie blockieren wie bisher, solange sie im Kasten liegen.
      if (
        element.type === "node" &&
        typeof element.lat === "number" &&
        typeof element.lon === "number" &&
        distanceMeters(
          { latitude: input.latitude, longitude: input.longitude },
          { latitude: element.lat, longitude: element.lon },
        ) > NEARBY_RADIUS_METERS
      )
        continue;
      const candidateId = `${element.type}/${element.id}`;
      // Only nearby AEDs the person explicitly reviewed as different are exempt.
      // Any newly appeared or unreviewed AED still blocks creation.
      if (!input.confirmed_different_candidate_ids.includes(candidateId)) return true;
    }
  }
  return false;
}

async function uploadCreatedNode(
  database: D1Database,
  ownerHash: string,
  input: CreateRequest,
  operation: OSMDevelopmentWriteOperation,
  token: string,
  dependencies: Dependencies,
): Promise<Response> {
  if (!operation.changeset_id) return jsonResponse({ status: "pending" }, 202);
  const xml = buildCreateNodeChange(input, createdNodeTags(input), operation.changeset_id);
  let response: Response;
  try {
    response = await requestOSMApi(
      osmEnvironmentOf(dependencies),
      `/api/0.6/changeset/${operation.changeset_id}/upload`,
      token,
      { method: "POST", body: xml },
      dependencies.fetch ?? fetch,
    );
  } catch {
    await safelyUpdate(database, {
      ownerHash,
      operationId: input.operation_id,
      state: "uncertain",
      changesetId: operation.changeset_id,
      now: (dependencies.now ?? Date.now)(),
    });
    return jsonResponse({ status: "uncertain" }, 202);
  }
  if (response.status === 409) {
    await safelyUpdate(database, {
      ownerHash,
      operationId: input.operation_id,
      state: "conflict",
      changesetId: operation.changeset_id,
      now: (dependencies.now ?? Date.now)(),
    });
    await closeChangeset(token, operation.changeset_id, dependencies.fetch ?? fetch, osmEnvironmentOf(dependencies));
    return jsonResponse({ error: "version_conflict" }, 409);
  }
  if (!response.ok) {
    await safelyUpdate(database, {
      ownerHash,
      operationId: input.operation_id,
      state: response.status >= 500 ? "uncertain" : "failed",
      changesetId: operation.changeset_id,
      now: (dependencies.now ?? Date.now)(),
    });
    if (response.status < 500)
      await closeChangeset(token, operation.changeset_id, dependencies.fetch ?? fetch, osmEnvironmentOf(dependencies));
    return response.status >= 500
      ? jsonResponse({ status: "uncertain" }, 202)
      : jsonResponse({ error: "write_failed" }, 502);
  }
  let result: { id: number; version: number } | null;
  try {
    result = parseCreatedDiff(await readLimitedText(response, MAX_RESPONSE_BYTES));
  } catch {
    result = null;
  }
  if (!result) {
    await safelyUpdate(database, {
      ownerHash,
      operationId: input.operation_id,
      state: "uncertain",
      changesetId: operation.changeset_id,
      now: (dependencies.now ?? Date.now)(),
    });
    return jsonResponse({ status: "uncertain" }, 202);
  }
  await safelyUpdate(database, {
    ownerHash,
    operationId: input.operation_id,
    state: "uploaded",
    changesetId: operation.changeset_id,
    resultNodeId: String(result.id),
    resultVersion: result.version,
    now: (dependencies.now ?? Date.now)(),
  });
  return finishChangeset(
    database,
    ownerHash,
    input.operation_id,
    { ...operation, state: "uploaded", result_node_id: String(result.id), result_version: result.version },
    token,
    dependencies,
  );
}

async function reconcileUncertainCreate(
  database: D1Database,
  ownerHash: string,
  input: CreateRequest,
  operation: OSMDevelopmentWriteOperation,
  token: string,
  dependencies: Dependencies,
): Promise<Response> {
  if (!operation.changeset_id) return jsonResponse({ status: "uncertain" }, 202);
  try {
    // Closing the changeset is a barrier: OSM will reject any upload that has
    // not committed yet. We can then inspect a stable snapshot without risking
    // that a late request creates a node after we retire this operation.
    if (
      !(await closeChangeset(
        token,
        operation.changeset_id,
        dependencies.fetch ?? fetch,
        osmEnvironmentOf(dependencies),
      ))
    ) {
      return jsonResponse({ status: "uncertain" }, 202);
    }
    const response = await requestOSMApi(
      osmEnvironmentOf(dependencies),
      `/api/0.6/changeset/${operation.changeset_id}/download`,
      token,
      { method: "GET" },
      dependencies.fetch ?? fetch,
    );
    if (!response.ok) return jsonResponse({ status: "uncertain" }, 202);
    const body = await readLimitedText(response, MAX_MAP_BYTES);
    const result = findCreatedNodeInChangeset(body, operation.changeset_id, input);
    if (!result) {
      if (isEmptyChangesetDownload(body)) {
        const failed = await failEmptyUncertainOSMDevelopmentWrite(database, {
          ownerHash,
          operationId: input.operation_id,
          changesetId: operation.changeset_id,
          now: (dependencies.now ?? Date.now)(),
        });
        if (failed) return jsonResponse({ error: "write_failed" }, 422);
      }
      return jsonResponse({ status: "uncertain" }, 202);
    }
    await safelyUpdate(database, {
      ownerHash,
      operationId: input.operation_id,
      state: "uploaded",
      changesetId: operation.changeset_id,
      resultNodeId: String(result.id),
      resultVersion: result.version,
      now: (dependencies.now ?? Date.now)(),
    });
    return finishChangeset(
      database,
      ownerHash,
      input.operation_id,
      { ...operation, state: "uploaded", result_node_id: String(result.id), result_version: result.version },
      token,
      dependencies,
    );
  } catch {
    return jsonResponse({ status: "uncertain" }, 202);
  }
}

async function finishChangeset(
  database: D1Database,
  ownerHash: string,
  operationId: string,
  operation: OSMDevelopmentWriteOperation,
  token: string,
  dependencies: Dependencies,
): Promise<Response> {
  if (!operation.changeset_id || !operation.result_node_id || !operation.result_version)
    return jsonResponse({ status: "uncertain" }, 202);
  if (
    !(await closeChangeset(token, operation.changeset_id, dependencies.fetch ?? fetch, osmEnvironmentOf(dependencies)))
  )
    return jsonResponse(
      { status: "uploaded", node_id: operation.result_node_id, version: operation.result_version, close_pending: true },
      202,
    );
  await safelyUpdate(database, {
    ownerHash,
    operationId,
    state: "complete",
    changesetId: operation.changeset_id,
    resultNodeId: operation.result_node_id,
    resultVersion: operation.result_version,
    now: (dependencies.now ?? Date.now)(),
  });
  return completeResponse(operation);
}

/** Distinguish a valid, empty OSM Changeset from malformed or unknown data. */
function isEmptyChangesetDownload(value: string): boolean {
  const withoutDeclaration = value.replace(/^\s*<\?xml\s+version="1\.0"(?:\s+encoding="[^"]+")?\s*\?>\s*/iu, "");
  const root = /^<osmChange\b[^>]*>([\s\S]*)<\/osmChange>\s*$/u.exec(withoutDeclaration);
  if (!root) return false;
  const content = root[1].replace(/<!--([\s\S]*?)-->/gu, "").trim();
  if (!content) return true;
  // The API may serialize the three empty action groups explicitly.
  return (
    content
      .replace(/<(create|modify|delete)\s*\/\s*>/giu, "")
      .replace(/<(create|modify|delete)\s*>\s*<\/\1\s*>/giu, "")
      .trim().length === 0
  );
}

function buildCreateNodeChange(input: CreateRequest, tags: Record<string, string>, changesetId: string): string {
  const tagXml = Object.entries(tags)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `<tag k="${escapeXml(key)}" v="${escapeXml(value)}"/>`)
    .join("");
  return `<osmChange version="0.6" generator="AEDjaeger"><create><node id="-1" changeset="${changesetId}" lat="${input.latitude}" lon="${input.longitude}">${tagXml}</node></create></osmChange>`;
}

function parseCreatedDiff(rawValue: string): { id: number; version: number } | null {
  const value = withoutXmlDeclaration(rawValue);
  const match =
    /^\s*<diffResult\b[^>]*>\s*<node\s+old_id="-1"\s+new_id="([1-9]\d*)"\s+new_version="([1-9]\d*)"\s*\/>\s*<\/diffResult>\s*$/u.exec(
      value,
    );
  if (!match) return null;
  const id = Number(match[1]);
  const version = Number(match[2]);
  return Number.isSafeInteger(id) && Number.isSafeInteger(version) ? { id, version } : null;
}

/**
 * Die Tags des neuen Knotens: `emergency` und `check_date` setzt allein der Server, dazu kommen die geprüften
 * Detailtags. Die Detailliste enthält diese beiden Schlüssel nicht, deshalb kann keine Eingabe sie ersetzen.
 * Dieselbe Funktion dient beim Hochladen und beim Abgleich nach einem Verbindungsabbruch, damit beide Seiten
 * immer genau denselben Tag-Satz meinen.
 */
function createdNodeTags(input: CreateRequest): Record<string, string> {
  return { emergency: "defibrillator", check_date: input.observed_on, ...input.details };
}

function findCreatedNodeInChangeset(
  value: string,
  changesetId: string,
  input: CreateRequest,
): { id: number; version: number } | null {
  const tags = createdNodeTags(input);
  for (const match of value.matchAll(/<node\b([^>]*)>([\s\S]*?)<\/node>/gu)) {
    const attributes = parseXmlAttributes(match[1]);
    if (
      attributes.changeset !== changesetId ||
      !isNumericId(attributes.id) ||
      !isPositiveIntString(attributes.version) ||
      !nearNumber(attributes.lat, input.latitude) ||
      !nearNumber(attributes.lon, input.longitude)
    )
      continue;
    const actualTags: Record<string, string> = {};
    for (const tag of match[2].matchAll(/<tag\b([^>]*)\/?\s*>/gu)) {
      const tagAttributes = parseXmlAttributes(tag[1]);
      if (typeof tagAttributes.k === "string" && typeof tagAttributes.v === "string")
        actualTags[tagAttributes.k] = decodeXml(tagAttributes.v);
    }
    if (Object.entries(tags).every(([key, expected]) => actualTags[key] === expected)) {
      return { id: Number(attributes.id), version: Number(attributes.version) };
    }
  }
  return null;
}

function parseXmlAttributes(value: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const match of value.matchAll(/([a-z_]+)="([^"]*)"/giu)) attributes[match[1]] = match[2];
  return attributes;
}
function decodeXml(value: string): string {
  return value.replace(/&([^;]+);/gu, (entity, name: string) => {
    if (name === "quot") return '"';
    if (name === "apos") return "'";
    if (name === "lt") return "<";
    if (name === "gt") return ">";
    if (name === "amp") return "&";
    if (/^#\d+$/u.test(name)) {
      const code = Number.parseInt(name.slice(1), 10);
      return Number.isSafeInteger(code) && code >= 0x20 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    if (/^#x[0-9a-f]+$/iu.test(name)) {
      const code = Number.parseInt(name.slice(2), 16);
      return Number.isSafeInteger(code) && code >= 0x20 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    return entity;
  });
}

async function tryReconcileCreateWhileDisabled(
  request: Request,
  environment: Environment,
  dependencies: Dependencies,
): Promise<Response | null> {
  if (!environment.DB || !environment.OSM_OAUTH_ENCRYPTION_KEY) return null;
  if (request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return null;
  const sessionToken = readOSMSessionCookie(request.headers.get("Cookie"));
  if (!sessionToken) return null;
  const now = (dependencies.now ?? Date.now)();
  let session: { subject: string; environment: "production" | "development" } | null;
  try {
    session = await findOSMSession(environment.DB, sessionToken, now, dependencies.crypto);
  } catch {
    return null;
  }
  if (session?.environment !== osmEnvironmentOf(dependencies)) return null;
  let input: CreateRequest;
  try {
    input = parseRequest(await readLimitedBody(request, MAX_BODY_BYTES), now);
  } catch {
    return null;
  }
  let token: string;
  let ownerHash: string;
  let requestHash: string;
  try {
    const key = await importOAuthEncryptionKey(environment.OSM_OAUTH_ENCRYPTION_KEY);
    const storedToken = await findOSMOAuthToken(environment.DB, sessionToken, now, key, dependencies.crypto);
    if (!storedToken) return null;
    token = storedToken;
    ownerHash = await hashOSMDevelopmentWriteOwner(session, environment.OSM_OAUTH_ENCRYPTION_KEY, dependencies.crypto);
    if (input.recovery_identity && input.recovery_identity !== ownerHash) return null;
    input.recovery_identity = ownerHash;
    requestHash = await hashOSMDevelopmentWriteValue(serializeCreateRequestForHash(input), dependencies.crypto);
    const legacySessionHash = await hashOSMDevelopmentWriteValue(sessionToken, dependencies.crypto);
    await migrateLegacyOSMDevelopmentWriteOwner(environment.DB, legacySessionHash, ownerHash);
  } catch {
    return null;
  }
  const operation = await findOSMDevelopmentWrite(environment.DB, ownerHash, input.operation_id, now);
  if (!operation || operation.request_hash !== requestHash) return null;
  if (operation.state === "complete") return completeResponse(operation);
  if (operation.state === "conflict") return jsonResponse({ error: "nearby_aed_found" }, 409);
  if (operation.state === "failed") return jsonResponse({ error: "write_failed" }, 502);
  if (operation.state === "uploaded") {
    return finishChangeset(environment.DB, ownerHash, input.operation_id, operation, token, dependencies);
  }
  if (operation.state === "uploading" || operation.state === "uncertain") {
    return reconcileUncertainCreate(environment.DB, ownerHash, input, operation, token, dependencies);
  }
  return null;
}
function nearNumber(value: string | undefined, expected: number): boolean {
  return value !== undefined && Number.isFinite(Number(value)) && Math.abs(Number(value) - expected) < 0.0000001;
}
function isNumericId(value: string | undefined): value is string {
  return typeof value === "string" && /^[1-9]\d{0,15}$/u.test(value);
}
function isPositiveIntString(value: string | undefined): value is string {
  return typeof value === "string" && /^[1-9]\d{0,15}$/u.test(value);
}

function parseRequest(bytes: Uint8Array, now: number): CreateRequest {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error("Invalid JSON");
  }
  // Erlaubte Felder: fünf Pflichtfelder, dazu genau EINE der beiden Formen für Zusatzangaben
  //  - `details` (aktuelle App): Objekt mit Detailtags,
  //  - `location_description` (ältere App-Versionen, die noch im Browser-Speicher liegen können): Text oder null,
  // und optional die Liste der bestätigten anderen Geräte. Jedes andere Feld lehnt die Anfrage ab.
  const requiredKeys = ["absence_confirmed", "confirmed", "latitude", "longitude", "observed_on", "operation_id"];
  const optionalKeys = ["confirmed_different_candidate_ids"];
  const presentKeys = isRecord(value) ? Object.keys(value) : [];
  const hasDetails = presentKeys.includes("details");
  const hasLegacyLocation = presentKeys.includes("location_description");
  if (
    !isRecord(value) ||
    hasDetails === hasLegacyLocation ||
    requiredKeys.some((key) => !presentKeys.includes(key)) ||
    presentKeys.some(
      (key) =>
        !requiredKeys.includes(key) &&
        !optionalKeys.includes(key) &&
        key !== "details" &&
        key !== "location_description" &&
        key !== "recovery_identity" &&
        key !== "locale",
    ) ||
    (value.recovery_identity !== undefined &&
      (typeof value.recovery_identity !== "string" || !/^[a-f0-9]{64}$/u.test(value.recovery_identity))) ||
    value.confirmed !== true ||
    value.absence_confirmed !== true ||
    typeof value.operation_id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value.operation_id) ||
    typeof value.latitude !== "number" ||
    !Number.isFinite(value.latitude) ||
    value.latitude < -90 ||
    value.latitude > 90 ||
    typeof value.longitude !== "number" ||
    !Number.isFinite(value.longitude) ||
    value.longitude < -180 ||
    value.longitude > 180 ||
    !isAcceptableObservationDate(value.observed_on, now) ||
    (value.locale !== undefined && !isChangesetLocale(value.locale)) ||
    (value.confirmed_different_candidate_ids !== undefined &&
      (!Array.isArray(value.confirmed_different_candidate_ids) ||
        value.confirmed_different_candidate_ids.length > 100 ||
        value.confirmed_different_candidate_ids.some(
          (id) => typeof id !== "string" || !/^(node|way|relation)\/[1-9]\d{0,15}$/u.test(id),
        ) ||
        new Set(value.confirmed_different_candidate_ids).size !== value.confirmed_different_candidate_ids.length))
  ) {
    throw new Error("Invalid request");
  }

  // Die Zusatzangaben gehen in jedem Fall durch den gemeinsamen Vertrag: Nur Schlüssel der festen Liste,
  // nur gültige Werte. Ein einziger Verstoß lehnt die ganze Anfrage ab (nichts wird still weggelassen).
  let rawDetails: unknown;
  if (hasDetails) rawDetails = value.details;
  else if (value.location_description === null) rawDetails = {};
  else rawDetails = { "defibrillator:location": value.location_description };
  const checkedDetails = validateDetailTags(rawDetails);
  if (!checkedDetails.ok) throw new Error("Invalid request");

  return {
    recovery_identity: (value.recovery_identity ?? "") as string,
    operation_id: value.operation_id,
    confirmed: true,
    latitude: value.latitude,
    longitude: value.longitude,
    observed_on: value.observed_on,
    details: checkedDetails.tags,
    ...(isChangesetLocale(value.locale) ? { locale: value.locale } : {}),
    confirmed_different_candidate_ids: (value.confirmed_different_candidate_ids ?? []) as string[],
  } as CreateRequest;
}

/**
 * Serialisiert die Anfrage so, dass daraus der Vergleichswert (Hash) für die Vorgangs-ID entsteht.
 * Gleiche Anfrage, gleicher Text; eine andere Anfrage mit derselben Vorgangs-ID wird als Konflikt abgewiesen.
 *
 * Zwei Altformate bleiben absichtlich unverändert, damit ein Vorgang, der vor einer Aktualisierung begann,
 * mit einer Wiederholung aus der neuen Version abgeglichen wird und nicht als fremder Vorgang gilt:
 *  1. Ohne bestätigte andere Geräte fehlt die Liste im Text (Stand vor der Trefferprüfung).
 *  2. Enthalten die Details höchstens den Standort-Text, steht er wie früher als `location_description`
 *     (Text oder null) an derselben Stelle. Erst weitere Detailtags führen zur neuen Form mit `details`.
 * Die Reihenfolge der Felder ist Teil des Formats und darf sich nicht ändern.
 */
function serializeCreateRequestForHash(input: CreateRequest): string {
  const base = {
    // Recovery identity is authenticated separately and the operation is partitioned by account.
    // Excluding it preserves hashes stored by app versions before account-bound recovery.
    operation_id: input.operation_id,
    confirmed: input.confirmed,
    latitude: input.latitude,
    longitude: input.longitude,
    observed_on: input.observed_on,
  };
  const onlyLocation = Object.keys(input.details).every((key) => key === "defibrillator:location");
  const withExtras = onlyLocation
    ? { ...base, location_description: input.details["defibrillator:location"] ?? null }
    : { ...base, details: input.details };
  const withCandidates =
    input.confirmed_different_candidate_ids.length > 0
      ? { ...withExtras, confirmed_different_candidate_ids: input.confirmed_different_candidate_ids }
      : withExtras;
  // Die Sprache gehört zum Vorgang (sie landet im Changeset). Ohne Angabe bleibt der Hash wie bisher.
  return JSON.stringify(input.locale ? { ...withCandidates, locale: input.locale } : withCandidates);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.keys(value).length <= 512 &&
    Object.entries(value).every(
      ([key, text]) => key.length > 0 && key.length <= 255 && typeof text === "string" && text.length <= 255,
    )
  );
}
/** Entfernung zweier Punkte in Metern (Haversine-Formel, Erdradius 6.371 km). */
/**
 * Frische Prüfung auf Doppelte vor einem fortgesetzten Upload. Gibt eine fertige Antwort zurück, wenn NICHT
 * hochgeladen werden darf (AED in der Nähe gefunden oder Prüfung nicht möglich), sonst `null`.
 * Da noch nichts hochgeladen wurde, ist ein Abbruch hier sicher: Das leere Changeset wird geschlossen.
 */
async function recheckBeforeResumedUpload(
  database: D1Database,
  ownerHash: string,
  input: CreateRequest,
  operation: OSMDevelopmentWriteOperation,
  token: string,
  dependencies: Dependencies,
): Promise<Response | null> {
  let possibleDuplicate: boolean;
  try {
    possibleDuplicate = await findNearbyAed(input, token, dependencies.fetch ?? fetch, osmEnvironmentOf(dependencies));
  } catch {
    await safelyUpdate(database, {
      ownerHash,
      operationId: input.operation_id,
      state: "failed",
      changesetId: operation.changeset_id ?? undefined,
      now: (dependencies.now ?? Date.now)(),
    });
    if (operation.changeset_id)
      await closeChangeset(token, operation.changeset_id, dependencies.fetch ?? fetch, osmEnvironmentOf(dependencies));
    return jsonResponse({ error: "write_failed" }, 422);
  }
  if (!possibleDuplicate) return null;
  await safelyUpdate(database, {
    ownerHash,
    operationId: input.operation_id,
    state: "conflict",
    changesetId: operation.changeset_id ?? undefined,
    now: (dependencies.now ?? Date.now)(),
  });
  if (operation.changeset_id)
    await closeChangeset(token, operation.changeset_id, dependencies.fetch ?? fetch, osmEnvironmentOf(dependencies));
  return jsonResponse({ error: "nearby_aed_found" }, 409);
}

async function safelyClaimUpload(
  database: D1Database,
  ownerHash: string,
  operationId: string,
  now: number,
): Promise<boolean> {
  try {
    return await claimOSMDevelopmentUpload(database, ownerHash, operationId, now);
  } catch {
    return false;
  }
}
async function safelyTouchStarted(
  database: D1Database,
  ownerHash: string,
  operationId: string,
  now: number,
): Promise<boolean> {
  try {
    return await touchStartedOSMDevelopmentWrite(database, ownerHash, operationId, now);
  } catch {
    return false;
  }
}
async function safelyFinishStarted(
  database: D1Database,
  ownerHash: string,
  operationId: string,
  state: "conflict" | "failed",
  now: number,
): Promise<boolean> {
  try {
    return await finishStartedOSMDevelopmentWrite(database, { ownerHash, operationId, state, now });
  } catch {
    return false;
  }
}
async function safelyUpdate(
  database: D1Database,
  input: Parameters<typeof updateOSMDevelopmentWrite>[1],
): Promise<void> {
  try {
    await updateOSMDevelopmentWrite(database, input);
  } catch {
    /* Keep database internals out of user-facing errors. */
  }
}
function completeResponse(operation: OSMDevelopmentWriteOperation): Response {
  return jsonResponse(
    // changeset_id: Die App zeigt die Nummer des Änderungssatzes im Speicher-Fenster (öffentliche OSM-Angabe).
    {
      status: "complete",
      node_id: operation.result_node_id,
      version: operation.result_version,
      changeset_id: operation.changeset_id,
    },
    200,
  );
}
