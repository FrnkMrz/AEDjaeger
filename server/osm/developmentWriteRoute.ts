import { importOAuthEncryptionKey } from "../auth/osmOAuth";
import { findOSMSession } from "../storage/osmSessions";
import { findOSMOAuthToken } from "../storage/osmOAuthTokens";
import {
  claimOSMDevelopmentUpload,
  failEmptyUncertainOSMDevelopmentWrite,
  failStaleStartedOSMDevelopmentWrite,
  findOSMDevelopmentWrite,
  hashOSMDevelopmentWriteOwner,
  hashOSMDevelopmentWriteValue,
  migrateLegacyOSMDevelopmentWriteOwner,
  reserveOSMDevelopmentWrite,
  releaseUnchangedOSMProductionWrite,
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
import {
  BodyTooLargeError,
  isCrossOrigin,
  isRecord,
  jsonResponse,
  readCookie,
  readOSMSessionCookie,
  readLimitedBody,
  readLimitedText,
} from "../http/requestGuards";
import { canReplaceCheckDate } from "../../src/domain/localDate";
import { isAcceptableObservationDate } from "./observationDate";
import { validateDetailTags, type DetailTags } from "../../src/contracts/aedDetails";
import { isChangesetLocale, PRODUCTION_CHANGESET_COMMENTS } from "../../src/contracts/changesetComment";

export const SESSION_COOKIE = "__Host-aedjaeger_osm_session";
// Genug Platz für Detailtags auch mit Mehrbyte-Zeichen (Japanisch: 3 Byte je Zeichen); die Längengrenzen des Vertrags
// halten die Anfrage trotzdem klein.
const MAX_BODY_BYTES = 8_192;
const MAX_NODE_BYTES = 64 * 1_024;
const MAX_WRITE_RESPONSE_BYTES = 1_024;
const MAX_CHANGESET_DOWNLOAD_BYTES = 512 * 1_024;

export type DevelopmentWriteEnvironment = {
  DB?: D1Database;
  OSM_DEV_WRITES_ENABLED?: string;
  /** Betreiber-Schalter (Etappe P5): nur bei "true" darf die Route bestehende Detailwerte ERSETZEN. Standard: aus. */
  OSM_DETAIL_CORRECTIONS_ENABLED?: string;
  OSM_OAUTH_ENCRYPTION_KEY?: string;
  /** Betreiber-Schalter für das echte OSM (Etappe Q3): nur bei "true" schreibt die Produktionsroute. Standard: aus. */
  OSM_PROD_WRITES_ENABLED?: string;
  /** Echtes OSM (Etappe Q6): nur bei "true" darf die Produktionsroute bestehende Detailwerte ERSETZEN. Standard: aus. */
  OSM_PROD_DETAIL_CORRECTIONS_ENABLED?: string;
} & ProductionWriteLimitEnvironment;

type Dependencies = {
  fetch?: typeof fetch;
  now?: () => number;
  crypto?: Crypto;
  /** Intern: Ziel-Umgebung. Setzt nur der Server selbst (aus der Route), nie der Browser. Standard: Testserver. */
  osmEnvironment?: OSMApiEnvironment;
  /** Intern: Sprache für das Changeset (`locale`), nur beim echten OSM. */
  locale?: string;
};

/** Die OSM-Umgebung dieses Aufrufs; ohne Angabe immer der Testserver. */
function osmEnvironmentOf(dependencies: Dependencies): OSMApiEnvironment {
  return dependencies.osmEnvironment ?? "development";
}

type ConfirmedCheckDate = {
  recovery_identity: string;
  operation_id: string;
  confirmed: true;
  target: string;
  expected_version?: number;
  expected_check_date: string | null;
  observed_on: string;
  /**
   * Detailtags, die ERGÄNZT werden sollen (Etappe P4, „nur Fehlendes“). Fehlt das Feld, schreibt die Route wie bisher
   * ausschließlich das Prüfdatum. Mit Details ist `expected_version` Pflicht: Die Person hat das Objekt frisch gesehen,
   * und der Server schreibt nur, wenn es seitdem unverändert blieb.
   */
  details?: DetailTags;
  /**
   * Korrekturen (Etappe P5): die alten Werte jener Detailschlüssel, die ersetzt werden sollen, genau so, wie die Person sie
   * gesehen hat. Der Server liest das Objekt vor dem Schreiben neu und schreibt nur, wenn jeder dieser Werte noch genau so
   * dasteht. Alle übrigen Schlüssel in `details` sind Ergänzungen und müssen am Objekt fehlen.
   * Gehört zusammen mit `confirmed_corrections`: Die Person hat ausdrücklich bestätigt, dass der alte Wert nicht stimmt.
   */
  expected_before?: Record<string, string>;
  confirmed_corrections?: true;
  /** Sprache der App (de, en, pl, ja, fr, es). Geht beim echten OSM als `locale` an das Changeset. */
  locale?: string;
};

export type OSMNode = {
  id: number;
  version: number;
  latitude: number;
  longitude: number;
  tags: Record<string, string>;
};

/**
 * Aktualisiert einen bestehenden AED auf dem OSM-Testserver.
 *  - Ohne `details`: ändert ausschließlich `check_date` (Schnellweg „noch vorhanden“).
 *  - Mit `details` (Etappe P4): setzt zusätzlich die genannten Detailtags, aber NUR solche, die am Objekt noch fehlen.
 *    Ist einer davon inzwischen vorhanden, gilt das als Konflikt (409), und die Person prüft neu. Alle übrigen Tags
 *    des Objekts bleiben unverändert. Ersetzen bestehender Werte ist bewusst nicht möglich (das wäre Etappe P5).
 */
export async function handleDevelopmentCheckDate(
  request: Request,
  environment: DevelopmentWriteEnvironment,
  dependencies: Dependencies = {},
): Promise<Response> {
  return handleCheckDate(request, environment, { ...dependencies, osmEnvironment: "development" });
}

/**
 * Bestätigt einen AED im ECHTEN OSM als vorhanden (Etappe Q3, Entscheidung vom 26.11.2026).
 *
 * Dieselbe, auf dem Testserver erprobte Logik wie oben (Vorgangs-ID, frisches Lesen, Versionsprüfung, Wiederaufnahme
 * nach Netzabbruch). Zusätzlich gilt hier:
 *  - Schalter `OSM_PROD_WRITES_ENABLED` (Standard aus) und eine Anmeldung am echten OSM.
 *  - Nur das Prüfdatum. Details und Korrekturen kommen in eigenen Etappen (Q4, Q6) mit eigenen Schaltern.
 *  - Grenzen: 20 Vorgänge je Konto und UTC-Tag, eine Änderung je Objekt in 24 Stunden (atomar in D1).
 *  - Changeset mit `source=survey`, `locale` und dem zweisprachigen Kommentar, den die App vorher zeigt.
 */
export async function handleProductionCheckDate(
  request: Request,
  environment: DevelopmentWriteEnvironment,
  dependencies: Dependencies = {},
): Promise<Response> {
  return handleCheckDate(request, environment, { ...dependencies, osmEnvironment: "production" });
}

async function handleCheckDate(
  request: Request,
  environment: DevelopmentWriteEnvironment,
  dependencies: Dependencies,
): Promise<Response> {
  const production = osmEnvironmentOf(dependencies) === "production";
  if (request.method !== "POST") return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "POST" });
  const requestUrl = new URL(request.url);
  if (isCrossOrigin(request, requestUrl.origin)) return jsonResponse({ error: "invalid_origin" }, 403);
  const writesEnabled = production
    ? environment.OSM_PROD_WRITES_ENABLED === "true"
    : environment.OSM_DEV_WRITES_ENABLED === "true";
  const unavailableError = production ? "production_write_unavailable" : "development_write_unavailable";
  if (!environment.DB || !environment.OSM_OAUTH_ENCRYPTION_KEY) {
    return jsonResponse({ error: unavailableError }, 503);
  }
  // Ist der Schreibschalter aus, dürfen keine neuen Schreibvorgänge starten – aber bereits hochgeladene oder unklare
  // Vorgänge dieses Kontos lassen sich weiter abgleichen (docs/produktion-osm.md).
  if (!writesEnabled) {
    const reconciled = await tryReconcileWhileDisabled(request, environment, dependencies);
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

  let input: ConfirmedCheckDate;
  let ownerHash: string;
  try {
    ownerHash = await hashOSMDevelopmentWriteOwner(session, environment.OSM_OAUTH_ENCRYPTION_KEY, dependencies.crypto);
    input = parseRequest(await readLimitedBody(request, MAX_BODY_BYTES), now);
  } catch (error) {
    return jsonResponse(
      { error: error instanceof BodyTooLargeError ? "request_too_large" : "invalid_request" },
      error instanceof BodyTooLargeError ? 413 : 400,
    );
  }
  // Echtes OSM: Die Version, die die Person gesehen hat, ist Pflicht. Ohne sie könnte der Server nicht erkennen, ob
  // jemand den AED seit der Vorschau verschoben oder geändert hat, und würde die alte Vorschau bestätigen.
  if (production && input.expected_version === undefined) return jsonResponse({ error: "invalid_request" }, 400);
  if (input.recovery_identity && input.recovery_identity !== ownerHash)
    return jsonResponse({ error: "recovery_identity_mismatch" }, 403);
  input.recovery_identity = ownerHash;

  // Korrekturen (bestehende Werte ersetzen) erlaubt nur der Betreiber-Schalter. Ohne ihn geschieht nichts: weder eine
  // Reservierung noch ein Lesen oder Schreiben bei OSM.
  // Am echten OSM gilt dafür OSM_PROD_DETAIL_CORRECTIONS_ENABLED (Etappe Q6), am Testserver OSM_DETAIL_CORRECTIONS_ENABLED.
  // Der Schalter der einen Umgebung wirkt nie auf die andere.
  const correctionsEnabled = production
    ? environment.OSM_PROD_DETAIL_CORRECTIONS_ENABLED === "true"
    : environment.OSM_DETAIL_CORRECTIONS_ENABLED === "true";
  if (input.expected_before !== undefined && !correctionsEnabled) {
    return jsonResponse({ error: "corrections_disabled" }, 403);
  }

  let token: string;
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
    // The account is already the storage partition and is verified above. Keep it out of the
    // payload hash so operations created before account-bound recovery remain replayable.
    requestHash = await hashOSMDevelopmentWriteValue(
      JSON.stringify({ ...input, recovery_identity: undefined }),
      dependencies.crypto,
    );
    const legacySessionHash = await hashOSMDevelopmentWriteValue(sessionToken, dependencies.crypto);
    await migrateLegacyOSMDevelopmentWriteOwner(environment.DB, legacySessionHash, ownerHash);
  } catch {
    return jsonResponse({ error: production ? "production_write_unavailable" : "development_write_unavailable" }, 503);
  }

  let reserved: Awaited<ReturnType<typeof reserveOSMDevelopmentWrite>>;
  try {
    if (production) {
      // Echtes OSM: Reservierung samt Tageslimit und Objektsperre in einem Schritt. Greift ein Limit, geht nichts an OSM.
      const limits = productionWriteLimitsFrom(environment);
      const reservation = await reserveOSMProductionWrite(
        environment.DB,
        {
          ownerHash,
          operationId: input.operation_id,
          requestHash,
          targetId: input.target,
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
  if (operation.state === "conflict") return jsonResponse({ error: "version_conflict" }, 409);
  if (operation.state === "failed") return jsonResponse({ error: "write_failed" }, 502);

  if (!reserved.created) {
    if (operation.state === "uploaded")
      return finishChangeset(environment.DB, ownerHash, input.operation_id, operation, token, dependencies);
    if (operation.state === "uploading" || operation.state === "uncertain") {
      return reconcileUncertainWrite(environment.DB, ownerHash, input, operation, token, dependencies);
    }
    if (operation.state === "changeset-created") {
      const claimed = await safelyClaimUpload(
        environment.DB,
        ownerHash,
        input.operation_id,
        (dependencies.now ?? Date.now)(),
      );
      if (!claimed) return jsonResponse({ status: "pending" }, 202);
      return uploadNodeChange(environment.DB, ownerHash, input, operation, token, dependencies);
    }
    if (operation.state === "started") {
      // Hängt ein Vorgang nach einem Worker-Abbruch vor dem Changeset-Start in `started`, läuft seine kurze Lease ab,
      // damit er das Konto und den AED im Echtbetrieb nicht 90 Tage lang blockiert.
      const currentTime = (dependencies.now ?? Date.now)();
      try {
        if (await failStaleStartedOSMDevelopmentWrite(environment.DB, ownerHash, input.operation_id, currentTime)) {
          return jsonResponse({ error: "write_failed" }, 422);
        }
      } catch {
        return jsonResponse({ error: "write_status_unavailable" }, 503);
      }
    }
    // A request that vanished during its initial read cannot be safely replayed
    // automatically; this prevents a late retry from opening a second changeset.
    return jsonResponse({ status: "pending" }, 202);
  }

  let currentNode: OSMNode;
  try {
    currentNode = await readDevelopmentNode(
      input.target,
      token,
      dependencies.fetch ?? fetch,
      osmEnvironmentOf(dependencies),
    );
  } catch (error) {
    const state = error instanceof VersionConflictError ? "conflict" : "failed";
    await safelyUpdate(environment.DB, {
      ownerHash,
      operationId: input.operation_id,
      state,
      now: (dependencies.now ?? Date.now)(),
    });
    if (error instanceof TargetNotFoundError) return jsonResponse({ error: "target_not_found" }, 404);
    return error instanceof VersionConflictError
      ? jsonResponse({ error: "version_conflict" }, 409)
      : jsonResponse({ error: "development_api_unavailable" }, 502);
  }

  if (
    (input.expected_version !== undefined && currentNode.version !== input.expected_version) ||
    (currentNode.tags.check_date ?? null) !== input.expected_check_date ||
    currentNode.tags.emergency !== "defibrillator" ||
    detailsConflict(currentNode, input)
  ) {
    await safelyUpdate(environment.DB, {
      ownerHash,
      operationId: input.operation_id,
      state: "conflict",
      now: (dependencies.now ?? Date.now)(),
    });
    return jsonResponse({ error: "version_conflict" }, 409);
  }
  if (!canReplaceCheckDate(input.expected_check_date, input.observed_on)) {
    await safelyUpdate(environment.DB, {
      ownerHash,
      operationId: input.operation_id,
      state: "conflict",
      now: (dependencies.now ?? Date.now)(),
    });
    return jsonResponse({ error: "newer_check_date_exists" }, 409);
  }
  // „Schon aktuell“ gilt nur, wenn es auch keine Detailtags zu schreiben gibt.
  if (currentNode.tags.check_date === input.observed_on && !hasDetails(input)) {
    if (production) {
      // Echtes OSM: Es wurde nichts geschrieben. Die Reservierung wieder freigeben, damit „schon aktuell“ weder das
      // Tageslimit noch die Grenze je AED verbraucht. Scheitert das Freigeben, bleibt sie stehen (zählt dann, schadet nicht).
      try {
        await releaseUnchangedOSMProductionWrite(environment.DB, ownerHash, input.operation_id);
      } catch {
        /* Die Antwort an die Person bleibt richtig: Es wurde nichts geändert. */
      }
      return jsonResponse({ status: "complete", version: currentNode.version, already_current: true }, 200);
    }
    await safelyUpdate(environment.DB, {
      ownerHash,
      operationId: input.operation_id,
      state: "complete",
      resultVersion: currentNode.version,
      now: (dependencies.now ?? Date.now)(),
    });
    return jsonResponse({ status: "complete", version: currentNode.version, already_current: true }, 200);
  }

  // Vor dem Öffnen des Changesets prüfen, ob der Vorgang nicht zwischenzeitlich als abgelaufen markiert wurde.
  if (!(await safelyTouchStarted(environment.DB, ownerHash, input.operation_id, (dependencies.now ?? Date.now)()))) {
    return jsonResponse({ error: "write_failed" }, 422);
  }

  let changesetId: string;
  try {
    const kind = hasCorrections(input) ? "corrections" : hasDetails(input) ? "details" : "none";
    const comment = production
      ? hasCorrections(input)
        ? PRODUCTION_CHANGESET_COMMENTS.corrections
        : hasDetails(input)
          ? PRODUCTION_CHANGESET_COMMENTS.details
          : PRODUCTION_CHANGESET_COMMENTS.checkDate
      : kind === "corrections"
        ? "AEDjaeger: AED checked on site, details added and corrected"
        : kind === "details"
          ? "AEDjaeger: AED checked on site, missing details added"
          : "AEDjaeger: AED presence checked on site";
    changesetId = await createChangeset(token, comment, dependencies.fetch ?? fetch, {
      environment: osmEnvironmentOf(dependencies),
      locale: input.locale,
    });
  } catch {
    // Without a changeset ID this request cannot upload a map object. Retire it
    // as failed so the same operation ID cannot remain uncertain for a week.
    await safelyUpdate(environment.DB, {
      ownerHash,
      operationId: input.operation_id,
      state: "failed",
      now: (dependencies.now ?? Date.now)(),
    });
    return jsonResponse({ error: "write_failed" }, 502);
  }
  try {
    await updateOSMDevelopmentWrite(environment.DB, {
      ownerHash,
      operationId: input.operation_id,
      state: "changeset-created",
      changesetId,
      now: (dependencies.now ?? Date.now)(),
    });
  } catch {
    // Das leere Changeset nach Möglichkeit sofort schließen, damit bei OSM kein offenes leeres Changeset zurückbleibt.
    await safelyCloseChangeset(changesetId, token, dependencies);
    return jsonResponse({ error: "write_status_unavailable" }, 503);
  }

  const claimed = await safelyClaimUpload(
    environment.DB,
    ownerHash,
    input.operation_id,
    (dependencies.now ?? Date.now)(),
  );
  if (!claimed) return jsonResponse({ status: "pending" }, 202);
  const changeset = { ...operation, state: "changeset-created" as const, changeset_id: changesetId };
  return uploadNodeChange(environment.DB, ownerHash, input, changeset, token, dependencies, currentNode);
}

async function uploadNodeChange(
  database: D1Database,
  ownerHash: string,
  input: ConfirmedCheckDate,
  operation: OSMDevelopmentWriteOperation,
  token: string,
  dependencies: Dependencies,
  knownNode?: OSMNode,
): Promise<Response> {
  if (!operation.changeset_id) return jsonResponse({ status: "pending" }, 202);
  let node = knownNode;
  try {
    node ??= await readDevelopmentNode(
      input.target,
      token,
      dependencies.fetch ?? fetch,
      osmEnvironmentOf(dependencies),
    );
  } catch (error) {
    const state = error instanceof VersionConflictError ? "conflict" : "failed";
    await safelyCloseChangeset(operation.changeset_id, token, dependencies);
    await safelyUpdate(database, {
      ownerHash,
      operationId: input.operation_id,
      state,
      changesetId: operation.changeset_id,
      now: (dependencies.now ?? Date.now)(),
    });
    return error instanceof VersionConflictError
      ? jsonResponse({ error: "version_conflict" }, 409)
      : jsonResponse({ error: "development_api_unavailable" }, 502);
  }
  if (
    (input.expected_version !== undefined && node.version !== input.expected_version) ||
    (node.tags.check_date ?? null) !== input.expected_check_date ||
    node.tags.emergency !== "defibrillator" ||
    detailsConflict(node, input)
  ) {
    await safelyCloseChangeset(operation.changeset_id, token, dependencies);
    await safelyUpdate(database, {
      ownerHash,
      operationId: input.operation_id,
      state: "conflict",
      changesetId: operation.changeset_id,
      now: (dependencies.now ?? Date.now)(),
    });
    return jsonResponse({ error: "version_conflict" }, 409);
  }

  // Wiederaufgenommene Vorgänge müssen dieselbe Datumsregel erfüllen wie neue Anfragen.
  if (!canReplaceCheckDate(node.tags.check_date, input.observed_on)) {
    await safelyCloseChangeset(operation.changeset_id, token, dependencies);
    await safelyUpdate(database, {
      ownerHash,
      operationId: input.operation_id,
      state: "conflict",
      changesetId: operation.changeset_id,
      now: (dependencies.now ?? Date.now)(),
    });
    return jsonResponse({ error: "newer_check_date_exists" }, 409);
  }

  // Alle bestehenden Tags bleiben; dazu kommen das Prüfdatum und (falls angefragt) die ergänzten Detailtags.
  // Die Reihenfolge ist wichtig: Detailtags können `check_date` und `emergency` nie überschreiben, weil der Vertrag
  // diese Schlüssel nicht enthält.
  const updatedTags = { ...node.tags, check_date: input.observed_on, ...(input.details ?? {}) };
  let response: Response;
  try {
    const xml = buildNodeUpdateChange(node, updatedTags, operation.changeset_id);
    response = await requestOSMApi(
      osmEnvironmentOf(dependencies),
      `/api/0.6/changeset/${operation.changeset_id}/upload`,
      token,
      {
        method: "POST",
        body: xml,
      },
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

  let version: number | null;
  try {
    version = parseDiffResult(await readLimitedText(response, MAX_WRITE_RESPONSE_BYTES), node.id);
  } catch {
    version = null;
  }
  if (version === null) {
    await safelyUpdate(database, {
      ownerHash,
      operationId: input.operation_id,
      state: "uncertain",
      changesetId: operation.changeset_id,
      now: (dependencies.now ?? Date.now)(),
    });
    return jsonResponse({ status: "uncertain" }, 202);
  }

  // Save the acknowledged object version before closing. A close failure may
  // never cause the edit upload to be repeated.
  await safelyUpdate(database, {
    ownerHash,
    operationId: input.operation_id,
    state: "uploaded",
    changesetId: operation.changeset_id,
    resultVersion: version,
    now: (dependencies.now ?? Date.now)(),
  });
  return finishChangeset(
    database,
    ownerHash,
    input.operation_id,
    { ...operation, state: "uploaded", result_version: version },
    token,
    dependencies,
  );
}

async function reconcileUncertainWrite(
  database: D1Database,
  ownerHash: string,
  input: ConfirmedCheckDate,
  operation: OSMDevelopmentWriteOperation,
  token: string,
  dependencies: Dependencies,
): Promise<Response> {
  if (!operation.changeset_id) {
    // Older deployments recorded a failed changeset-open request as uncertain.
    // No upload can have been sent without its changeset ID.
    await safelyUpdate(database, {
      ownerHash,
      operationId: input.operation_id,
      state: "failed",
      now: (dependencies.now ?? Date.now)(),
    });
    return jsonResponse({ error: "write_failed" }, 502);
  }
  try {
    // Closing is a barrier: once confirmed, a late upload cannot change the
    // node after the following changeset download has been inspected.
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
    const body = await readLimitedText(response, MAX_CHANGESET_DOWNLOAD_BYTES);
    const changeset = parseChangesetDownload(body, operation.changeset_id, input.target);
    // An HTTP 200 does not guarantee a complete XML document. Only classify a
    // fully parsed changeset; truncated or malformed downloads stay recoverable.
    if (!changeset) return jsonResponse({ status: "uncertain" }, 202);

    if (changeset.updatedNode && writeAppearsApplied(changeset.updatedNode, input)) {
      const updatedNode = changeset.updatedNode;
      await safelyUpdate(database, {
        ownerHash,
        operationId: input.operation_id,
        state: "uploaded",
        changesetId: operation.changeset_id,
        resultVersion: updatedNode.version,
        now: (dependencies.now ?? Date.now)(),
      });
      return finishChangeset(
        database,
        ownerHash,
        input.operation_id,
        { ...operation, state: "uploaded", result_version: updatedNode.version },
        token,
        dependencies,
      );
    }

    if (changeset.empty) {
      const failed = await failEmptyUncertainOSMDevelopmentWrite(database, {
        ownerHash,
        operationId: input.operation_id,
        changesetId: operation.changeset_id,
        now: (dependencies.now ?? Date.now)(),
      });
      return failed ? jsonResponse({ error: "write_failed" }, 502) : jsonResponse({ status: "pending" }, 202);
    }

    // The closed changeset contains a different or conflicting edit. Keep it
    // terminally blocked instead of inviting another upload with stale data.
    await safelyUpdate(database, {
      ownerHash,
      operationId: input.operation_id,
      state: "conflict",
      changesetId: operation.changeset_id,
      now: (dependencies.now ?? Date.now)(),
    });
    return jsonResponse({ error: "version_conflict" }, 409);
  } catch {
    // A lost connection or malformed upstream response keeps the operation blocked.
  }
  return jsonResponse({ status: "uncertain" }, 202);
}

async function finishChangeset(
  database: D1Database,
  ownerHash: string,
  operationId: string,
  operation: OSMDevelopmentWriteOperation,
  token: string,
  dependencies: Dependencies,
): Promise<Response> {
  if (!operation.changeset_id) return jsonResponse({ status: "uncertain" }, 202);
  if (
    await closeChangeset(token, operation.changeset_id, dependencies.fetch ?? fetch, osmEnvironmentOf(dependencies))
  ) {
    await safelyUpdate(database, {
      ownerHash,
      operationId,
      state: "complete",
      changesetId: operation.changeset_id,
      resultVersion: operation.result_version ?? undefined,
      now: (dependencies.now ?? Date.now)(),
    });
    return completeResponse({ ...operation, state: "complete" });
  }
  return jsonResponse({ status: "uploaded", close_pending: true, version: operation.result_version }, 202);
}

/** Gibt es in dieser Anfrage Detailtags zu schreiben? */
function hasDetails(input: ConfirmedCheckDate): boolean {
  return input.details !== undefined && Object.keys(input.details).length > 0;
}

/**
 * Stimmt der frisch gelesene Stand nicht mehr mit dem überein, was die Person gesehen hat? Dann schreibt der Server nichts
 * (Konflikt), und die Person prüft neu. Es gelten zwei Regeln, je Schlüssel in `details`:
 *  - Ergänzung (nicht in `expected_before`): Der Schlüssel muss am Objekt noch FEHLEN. Hat ihn jemand anderes inzwischen
 *    gesetzt, wird nichts überschrieben (auch ein gleicher Wert zählt; der Fall ist selten und mit Neuprüfen harmlos).
 *  - Korrektur (in `expected_before`): Der Schlüssel muss noch GENAU den Wert haben, den die Person als alt gesehen hat.
 */
function detailsConflict(node: OSMNode, input: ConfirmedCheckDate): boolean {
  const before = input.expected_before ?? {};
  return Object.keys(input.details ?? {}).some((key) => {
    const present = Object.hasOwn(node.tags, key);
    if (Object.hasOwn(before, key)) return !present || node.tags[key] !== before[key];
    return present;
  });
}

/** Enthält die Anfrage Korrekturen (ersetzt sie bestehende Werte)? */
function hasCorrections(input: ConfirmedCheckDate): boolean {
  return input.expected_before !== undefined && Object.keys(input.expected_before).length > 0;
}

/**
 * Nach einem unklaren Upload: Sieht es so aus, als hätte genau diese Anfrage das Objekt geändert?
 *  - Ohne Details: Das Prüfdatum steht auf dem Beobachtungsdatum, war es vorher nicht, und die Version ist neuer.
 *  - Mit Details: Zusätzlich müssen ALLE Detailtags mit genau den angefragten Werten dastehen. Weil das Prüfdatum bereits
 *    vorher gleich gewesen sein kann, zählt hier vor allem die neue Version (sie ist bei Details Pflicht).
 * Im Zweifel bleibt der Vorgang „unklar“ und wird nie blind wiederholt.
 */
function writeAppearsApplied(node: Pick<OSMNode, "version" | "tags">, input: ConfirmedCheckDate): boolean {
  if (node.tags.emergency !== "defibrillator" || node.tags.check_date !== input.observed_on) return false;
  if (hasDetails(input)) {
    return (
      input.expected_version !== undefined &&
      node.version === input.expected_version + 1 &&
      Object.entries(input.details ?? {}).every(([key, value]) => node.tags[key] === value)
    );
  }
  return (
    input.expected_check_date !== input.observed_on &&
    (input.expected_version === undefined || node.version === input.expected_version + 1)
  );
}

export async function readDevelopmentNode(
  path: string,
  token: string,
  fetcher: typeof fetch,
  environment: OSMApiEnvironment = "development",
): Promise<OSMNode> {
  const id = Number(path.slice("node/".length));
  const response = await requestOSMApi(environment, `/api/0.6/node/${id}.json`, token, { method: "GET" }, fetcher);
  if (response.status === 409 || response.status === 410) throw new VersionConflictError();
  // 404: Diesen Knoten gibt es auf dem Testserver nicht. Typisch bei einem AED aus dem Archiv des echten OSM: Die
  // Entwicklungsinstanz hat eine eigene, getrennte Datenbank. Das ist ein eindeutiges Ergebnis (nichts wurde geschrieben),
  // kein "unklar" und kein Grund zu wiederholen.
  if (response.status === 404) throw new TargetNotFoundError();
  if (!response.ok) throw new Error("OSM development read failed");
  let payload: unknown;
  try {
    payload = JSON.parse(await readLimitedText(response, MAX_NODE_BYTES));
  } catch {
    throw new Error("Invalid OSM node response");
  }
  if (!isRecord(payload) || !Array.isArray(payload.elements) || payload.elements.length !== 1)
    throw new Error("Invalid OSM node response");
  const element = payload.elements[0];
  if (
    !isRecord(element) ||
    element.type !== "node" ||
    element.id !== id ||
    !isPositiveInteger(element.version) ||
    typeof element.lat !== "number" ||
    !Number.isFinite(element.lat) ||
    element.lat < -90 ||
    element.lat > 90 ||
    typeof element.lon !== "number" ||
    !Number.isFinite(element.lon) ||
    element.lon < -180 ||
    element.lon > 180 ||
    !isStringRecord(element.tags) ||
    element.tags.emergency !== "defibrillator"
  ) {
    throw new Error("Invalid or unsupported OSM node response");
  }
  return { id, version: element.version, latitude: element.lat, longitude: element.lon, tags: element.tags };
}

type ParsedChangesetDownload = {
  empty: boolean;
  updatedNode: Pick<OSMNode, "version" | "tags"> | null;
};

/** Parse only the OSM Change XML shape we need, rejecting incomplete XML. */
function parseChangesetDownload(value: string, changesetId: string, target: string): ParsedChangesetDownload | null {
  const stack: string[] = [];
  let cursor = 0;
  let sawRoot = false;
  let closedRoot = false;
  let hasObjects = false;
  let declarationSeen = false;
  let capture: { version: number; tags: Record<string, string> } | null = null;
  let updatedNode: Pick<OSMNode, "version" | "tags"> | null = null;
  const targetId = target.slice("node/".length);

  while (cursor < value.length) {
    if (value[cursor] !== "<") {
      const nextTag = value.indexOf("<", cursor);
      const text = value.slice(cursor, nextTag < 0 ? value.length : nextTag);
      if (!/^[\t\n\r ]*$/u.test(text)) return null;
      cursor = nextTag < 0 ? value.length : nextTag;
      continue;
    }

    if (value.startsWith("<!--", cursor)) {
      const end = value.indexOf("-->", cursor + 4);
      const comment = end < 0 ? "" : value.slice(cursor + 4, end);
      if (end < 0 || comment.includes("--") || comment.endsWith("-")) return null;
      cursor = end + 3;
      continue;
    }

    if (value.startsWith("<?", cursor)) {
      const end = value.indexOf("?>", cursor + 2);
      const declaration = end < 0 ? "" : value.slice(cursor, end + 2);
      if (
        cursor !== 0 ||
        sawRoot ||
        declarationSeen ||
        !/^<\?xml\s+version=(?:"1\.0"|'1\.0')(?:\s+encoding=(?:"UTF-8"|'UTF-8'))?(?:\s+standalone=(?:"(?:yes|no)"|'(?:yes|no)'))?\s*\?>$/u.test(
          declaration,
        )
      )
        return null;
      declarationSeen = true;
      cursor = end + 2;
      continue;
    }

    const tagEnd = findXmlTagEnd(value, cursor + 1);
    if (tagEnd < 0) return null;
    const rawTag = value.slice(cursor + 1, tagEnd);
    if (rawTag.startsWith("!")) return null; // No DTD or CDATA in OSM Change responses.

    if (rawTag.startsWith("/")) {
      const closingName = /^\/([A-Za-z_][\w:.-]*)\s*$/u.exec(rawTag)?.[1];
      const openName = stack.pop();
      if (!closingName || openName !== closingName) return null;
      if (closingName === "node" && capture) {
        if (updatedNode) return null;
        updatedNode = { version: capture.version, tags: capture.tags };
        capture = null;
      }
      if (closingName === "osmChange") closedRoot = true;
    } else {
      const parsed = parseXmlStartTag(rawTag);
      if (!parsed) return null;
      const parent = stack.at(-1);
      if (!parent) {
        if (sawRoot || parsed.name !== "osmChange" || parsed.attributes.version !== "0.6") return null;
        sawRoot = true;
      } else if (parent === "osmChange") {
        if (!["create", "modify", "delete"].includes(parsed.name)) return null;
      } else if (["create", "modify", "delete"].includes(parent)) {
        if (!["node", "way", "relation"].includes(parsed.name)) return null;
        hasObjects = true;
        const version = Number(parsed.attributes.version);
        if (
          parent === "modify" &&
          parsed.name === "node" &&
          parsed.attributes.id === targetId &&
          parsed.attributes.changeset === changesetId &&
          /^[1-9]\d{0,15}$/u.test(parsed.attributes.version ?? "") &&
          Number.isSafeInteger(version)
        ) {
          capture = { version, tags: {} };
        }
      } else if (["node", "way", "relation"].includes(parent)) {
        const allowed =
          parsed.name === "tag" ||
          (parent === "way" && parsed.name === "nd") ||
          (parent === "relation" && parsed.name === "member");
        if (!allowed) return null;
        if (parsed.name === "tag" && (!parsed.attributes.k || parsed.attributes.v === undefined)) return null;
        if (parsed.name === "tag" && capture && parent === "node") {
          const key = parsed.attributes.k;
          const value = parsed.attributes.v;
          if (!key || value === undefined || Object.hasOwn(capture.tags, key)) return null;
          capture.tags[key] = value;
        }
      } else {
        return null;
      }
      if (!parsed.selfClosing) stack.push(parsed.name);
      else if (parsed.name === "node" && capture) {
        if (updatedNode) return null;
        updatedNode = { version: capture.version, tags: capture.tags };
        capture = null;
      }
    }
    cursor = tagEnd + 1;
  }

  if (!sawRoot || !closedRoot || stack.length !== 0) return null;
  return { empty: !hasObjects, updatedNode };
}

function findXmlTagEnd(value: string, cursor: number): number {
  let quote: '"' | "'" | null = null;
  for (let index = cursor; index < value.length; index += 1) {
    const character = value[index];
    if (quote) {
      if (character === quote) quote = null;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === ">") {
      return index;
    }
  }
  return -1;
}

function parseXmlStartTag(
  value: string,
): { name: string; attributes: Record<string, string>; selfClosing: boolean } | null {
  const match = /^([A-Za-z_][\w:.-]*)([\s\S]*)$/u.exec(value);
  if (!match) return null;
  const name = match[1];
  let rest = match[2];
  const selfClosing = /\/\s*$/u.test(rest);
  if (selfClosing) rest = rest.replace(/\/\s*$/u, "");
  const attributes: Record<string, string> = {};
  let cursor = 0;
  while (cursor < rest.length) {
    const whitespace = /^\s*/u.exec(rest.slice(cursor))?.[0].length ?? 0;
    cursor += whitespace;
    if (cursor === rest.length) break;
    if (whitespace === 0) return null;
    const attribute = /^([A-Za-z_][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/u.exec(rest.slice(cursor));
    if (!attribute || Object.hasOwn(attributes, attribute[1])) return null;
    const decoded = decodeXmlAttribute(attribute[3] ?? attribute[4] ?? "");
    if (decoded === null) return null;
    attributes[attribute[1]] = decoded;
    cursor += attribute[0].length;
  }
  return { name, attributes, selfClosing };
}

function decodeXmlAttribute(value: string): string | null {
  const validXmlCharacters = Array.from(value).every((character) => {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined) return false;
    return (
      codePoint === 0x9 ||
      codePoint === 0xa ||
      codePoint === 0xd ||
      (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
      (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
      (codePoint >= 0x10000 && codePoint <= 0x10ffff)
    );
  });
  if (!validXmlCharacters) return null;
  let invalid = false;
  const decoded = value.replace(/&([^;]+);/gu, (_entity, name: string) => {
    if (name === "amp") return "&";
    if (name === "quot") return '"';
    if (name === "apos") return "'";
    if (name === "lt") return "<";
    if (name === "gt") return ">";
    const numeric = /^#(?:x([\da-f]+)|(\d+))$/iu.exec(name);
    if (!numeric) {
      invalid = true;
      return "";
    }
    const codePoint = numeric[1] ? Number.parseInt(numeric[1], 16) : Number.parseInt(numeric[2], 10);
    const validCodePoint =
      codePoint === 0x9 ||
      codePoint === 0xa ||
      codePoint === 0xd ||
      (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
      (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
      (codePoint >= 0x10000 && codePoint <= 0x10ffff);
    if (!Number.isInteger(codePoint) || !validCodePoint) {
      invalid = true;
      return "";
    }
    return String.fromCodePoint(codePoint);
  });
  if (invalid || /&(?![^;]+;)/u.test(value) || value.includes("<")) return null;
  return decoded;
}

function buildNodeUpdateChange(node: OSMNode, tags: Record<string, string>, changesetId: string): string {
  const tagXml = Object.entries(tags)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `<tag k="${escapeXml(key)}" v="${escapeXml(value)}"/>`)
    .join("");
  return `<osmChange version="0.6" generator="AEDjaeger"><modify><node id="${node.id}" changeset="${changesetId}" version="${node.version}" lat="${node.latitude}" lon="${node.longitude}">${tagXml}</node></modify></osmChange>`;
}

function parseDiffResult(rawValue: string, expectedNodeId: number): number | null {
  const value = withoutXmlDeclaration(rawValue);
  const match =
    /^\s*<diffResult\b[^>]*>\s*<node\s+old_id="(\d+)"\s+new_id="(\d+)"\s+new_version="(\d+)"\s*\/>\s*<\/diffResult>\s*$/u.exec(
      value,
    );
  if (!match || Number(match[1]) !== expectedNodeId || Number(match[2]) !== expectedNodeId) return null;
  const version = Number(match[3]);
  return isPositiveInteger(version) ? version : null;
}

function parseRequest(bytes: Uint8Array, now: number): ConfirmedCheckDate {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error("Invalid JSON");
  }
  // `details` ist ein optionales zusätzliches Feld. Alle übrigen Felder müssen genau einer der beiden bekannten Formen entsprechen.
  const keysWithoutDetails = isRecord(value)
    ? Object.keys(value)
        .filter(
          (key) =>
            key !== "details" &&
            key !== "expected_before" &&
            key !== "confirmed_corrections" &&
            key !== "recovery_identity" &&
            key !== "locale",
        )
        .sort()
        .join(",")
    : "";
  if (
    !isRecord(value) ||
    ![
      "confirmed,expected_check_date,expected_version,observed_on,operation_id,target",
      "confirmed,expected_check_date,observed_on,operation_id,target",
    ].includes(keysWithoutDetails) ||
    value.confirmed !== true ||
    typeof value.operation_id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value.operation_id) ||
    typeof value.target !== "string" ||
    !/^node\/[1-9]\d{0,15}$/u.test(value.target) ||
    (value.expected_version !== undefined && !isPositiveInteger(value.expected_version)) ||
    !(value.expected_check_date === null || isExpectedCheckDate(value.expected_check_date)) ||
    (value.recovery_identity !== undefined &&
      (typeof value.recovery_identity !== "string" || !/^[a-f0-9]{64}$/u.test(value.recovery_identity))) ||
    !isAcceptableObservationDate(value.observed_on, now) ||
    (value.locale !== undefined && !isChangesetLocale(value.locale))
  ) {
    throw new Error("Invalid request");
  }
  const hasCorrectionFields = "expected_before" in value || "confirmed_corrections" in value;
  if (hasCorrectionFields && !("details" in value)) throw new Error("Invalid request");
  if ("details" in value) {
    // Details brauchen die Version, die die Person gesehen hat, und mindestens ein gültiges Detailtag. Ein leeres
    // Objekt ist ein Fehler: Die App lässt das Feld in diesem Fall einfach weg.
    const checked = validateDetailTags(value.details);
    if (!checked.ok || Object.keys(checked.tags).length === 0 || !isPositiveInteger(value.expected_version))
      throw new Error("Invalid request");
    if (hasCorrectionFields) {
      // Korrekturen: beide Felder gehören zusammen. Die Person hat ausdrücklich bestätigt (confirmed_corrections), und die
      // alten Werte gehören zu Schlüsseln, die auch in `details` stehen. Die alten Werte stammen aus OSM und müssen
      // nicht unserem Vertrag entsprechen (zum Beispiel access=permissive); sie dienen nur dem Vergleich und sind darum
      // nur auf Länge und Zeichen geprüft. Ein „Korrektur“ ohne tatsächlichen Unterschied ist ein Fehler.
      const before = value.expected_before;
      if (
        value.confirmed_corrections !== true ||
        !isStringRecord(before) ||
        Object.keys(before).length === 0 ||
        Object.entries(before).some(
          ([key, old]) =>
            !(key in checked.tags) ||
            old.length === 0 ||
            /[\x00-\x1f\x7f]/u.test(old) ||
            old.trim() === checked.tags[key as keyof typeof checked.tags],
        )
      ) {
        throw new Error("Invalid request");
      }
      return { ...value, details: checked.tags, expected_before: before } as ConfirmedCheckDate;
    }
    return { ...value, details: checked.tags } as ConfirmedCheckDate;
  }
  return value as ConfirmedCheckDate;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!isRecord(value) || Object.keys(value).length > 512) return false;
  return Object.entries(value).every(
    ([key, text]) =>
      key.length > 0 &&
      [...key].length <= 255 &&
      typeof text === "string" &&
      [...text].length <= 255 &&
      !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(key + text),
  );
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * Bestehende `check_date`-Werte in OSM sind nicht immer striktes YYYY-MM-DD (z. B. `2024-05` oder `2024`).
 * Der Server vergleicht den gesehenen Wert exakt gegen OSM und schreibt danach immer ein sauberes YYYY-MM-DD.
 */
function isExpectedCheckDate(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && [...value].length <= 64 && !/[\x00-\x1f\x7f]/u.test(value);
}

async function tryReconcileWhileDisabled(
  request: Request,
  environment: DevelopmentWriteEnvironment,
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
  let input: ConfirmedCheckDate;
  let ownerHash: string;
  try {
    ownerHash = await hashOSMDevelopmentWriteOwner(session, environment.OSM_OAUTH_ENCRYPTION_KEY, dependencies.crypto);
    input = parseRequest(await readLimitedBody(request, MAX_BODY_BYTES), now);
  } catch {
    return null;
  }
  if (input.recovery_identity && input.recovery_identity !== ownerHash) return null;
  input.recovery_identity = ownerHash;
  let token: string;
  let requestHash: string;
  try {
    const key = await importOAuthEncryptionKey(environment.OSM_OAUTH_ENCRYPTION_KEY);
    const storedToken = await findOSMOAuthToken(environment.DB, sessionToken, now, key, dependencies.crypto);
    if (!storedToken) return null;
    token = storedToken;
    requestHash = await hashOSMDevelopmentWriteValue(
      JSON.stringify({ ...input, recovery_identity: undefined }),
      dependencies.crypto,
    );
    const legacySessionHash = await hashOSMDevelopmentWriteValue(sessionToken, dependencies.crypto);
    await migrateLegacyOSMDevelopmentWriteOwner(environment.DB, legacySessionHash, ownerHash);
  } catch {
    return null;
  }
  const operation = await findOSMDevelopmentWrite(environment.DB, ownerHash, input.operation_id, now);
  if (!operation || operation.request_hash !== requestHash) return null;
  if (operation.state === "complete") return completeResponse(operation);
  if (operation.state === "conflict") return jsonResponse({ error: "version_conflict" }, 409);
  if (operation.state === "failed") return jsonResponse({ error: "write_failed" }, 502);
  if (operation.state === "uploaded") {
    return finishChangeset(environment.DB, ownerHash, input.operation_id, operation, token, dependencies);
  }
  if (operation.state === "uploading" || operation.state === "uncertain") {
    return reconcileUncertainWrite(environment.DB, ownerHash, input, operation, token, dependencies);
  }
  return null;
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

async function safelyCloseChangeset(changesetId: string, token: string, dependencies: Dependencies): Promise<void> {
  try {
    await closeChangeset(token, changesetId, dependencies.fetch ?? fetch, osmEnvironmentOf(dependencies));
  } catch {
    /* Best-effort: Ein bereits gescheiterter oder abgebrochener Vorgang bleibt sicher markiert. */
  }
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

async function safelyUpdate(
  database: D1Database,
  input: Parameters<typeof updateOSMDevelopmentWrite>[1],
): Promise<void> {
  try {
    await updateOSMDevelopmentWrite(database, input);
  } catch {
    /* Keep upstream and storage details out of the HTTP error. */
  }
}

function completeResponse(operation: OSMDevelopmentWriteOperation): Response {
  // changeset_id: Die App zeigt die Nummer des Änderungssatzes im Speicher-Fenster (öffentliche OSM-Angabe).
  return jsonResponse(
    { status: "complete", version: operation.result_version, changeset_id: operation.changeset_id },
    200,
  );
}

export { isCrossOrigin, jsonResponse, readCookie };
export class VersionConflictError extends Error {}
export class TargetNotFoundError extends Error {}
