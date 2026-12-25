import { readCookie, readOSMSessionCookie } from "./http/requestGuards";
import {
  buildOSMAuthorizationUrl,
  createOAuthSecret,
  createPkceTransaction,
  importOAuthEncryptionKey,
  validateOSMAuthorizationCallback,
} from "./auth/osmOAuth";
import {
  exchangeOSMProductionCodeForAccess,
  exchangeOSMDevelopmentCodeForAccess,
  OSMOAuthDiagnosticError,
} from "./auth/osmOidc";
import { getOSMProviderEndpoints, type OSMEnvironment } from "./auth/osmProvider";
import { fetchWithoutRedirects } from "./http/fetchWithoutRedirects";
import type { D1Database } from "./storage/d1";
import { consumeOSMOAuthTransaction, storeOSMOAuthTransaction } from "./storage/osmOAuthTransactions";
import {
  deleteOSMSession,
  findOSMSession,
  OSM_SESSION_LIFETIME_MS,
  renewOSMSession,
  rotateOSMSession,
} from "./storage/osmSessions";
import { findOSMOAuthToken, storeOSMOAuthToken } from "./storage/osmOAuthTokens";
import { hashOSMDevelopmentWriteOwner } from "./storage/osmDevelopmentWriteOperations";
import { handleStaticCandidateSearch } from "./osm/staticCandidateSearchRoute";
import { handleDevelopmentCheckDate, handleProductionCheckDate } from "./osm/developmentWriteRoute";
import { handleDevelopmentCreateNode, handleProductionCreateNode } from "./osm/developmentCreateNodeRoute";
import { withOSMApiLog } from "./osm/osmApiLog";
import { handleDevelopmentNodeRead, handleProductionNodeRead } from "./osm/developmentNodeRoute";
import { handleVisionAnalysis, isPhotoCheckAvailable } from "./vision/analyzeRoute";

type StaticAssets = { fetch(request: Request): Promise<Response> };
type WorkerEnvironment = {
  ASSETS: StaticAssets;
  DB?: D1Database;
  // Anmeldung am echten OSM (Etappe Q2): Schalter, Client-ID und Weiterleitung sind Variablen, das Secret ist ein
  // Worker-Secret. Fehlt eins davon, gibt es keine Produktions-Anmeldung.
  OSM_PROD_LOGIN_ENABLED?: string;
  OSM_CLIENT_ID?: string;
  OSM_CLIENT_SECRET?: string;
  OSM_REDIRECT_URI?: string;
  OSM_DEV_LOGIN_ENABLED?: string;
  OSM_DEV_CLIENT_ID?: string;
  OSM_DEV_CLIENT_SECRET?: string;
  OSM_DEV_REDIRECT_URI?: string;
  OSM_DEV_WRITES_ENABLED?: string;
  // Schreiben ins echte OSM (Etappe Q3). Standard: aus. Nur der Projektinhaber setzt ihn.
  OSM_PROD_WRITES_ENABLED?: string;
  // Neuanlagen im echten OSM (Etappe Q5). Standard: aus. Wirkt nur zusammen mit OSM_PROD_WRITES_ENABLED.
  OSM_PROD_NEW_AEDS_ENABLED?: string;
  // Korrekturen bestehender Werte im echten OSM (Etappe Q6). Standard: aus. Wirkt nur zusammen mit OSM_PROD_WRITES_ENABLED.
  OSM_PROD_DETAIL_CORRECTIONS_ENABLED?: string;
  // Grenzen am echten OSM (28.11.2026): Schreibvorgänge je Konto und UTC-Tag (Standard 20, höchstens 500) und
  // Änderungen je AED in 24 Stunden (Standard 5, höchstens 50). Ungültige Werte heißen Standard, nie „unbegrenzt“.
  OSM_PROD_DAILY_WRITE_LIMIT?: string;
  OSM_PROD_AED_WRITE_LIMIT?: string;
  // Betreiber-Schalter für Korrekturen bestehender Detailwerte (Etappe P5). Standard: aus.
  OSM_DETAIL_CORRECTIONS_ENABLED?: string;
  OSM_OAUTH_ENCRYPTION_KEY?: string;
  // Fotoprüfung (optional). OPENAI_API_KEY ist ein Secret und gehört nur ins Cloudflare-Dashboard.
  OPENAI_API_KEY?: string;
  AI_ANALYSIS_ENABLED?: string;
  AI_ANALYSIS_ALLOWED_OSM_SUBJECTS?: string;
  AI_ANALYSIS_COST_RESERVATION_MICROS?: string;
  AI_ANALYSIS_USER_DAILY_LIMIT_MICROS?: string;
  AI_ANALYSIS_GLOBAL_DAILY_LIMIT_MICROS?: string;
};

type OSMAuthConfiguration = {
  clientId: string;
  redirectUri: string;
  encryptionKey: string;
  clientSecret: string;
  provider: OSMEnvironment;
};

const AUTH_COOKIE = "__Host-aedjaeger_osm_auth";
const LEGACY_AUTH_COOKIE = "aedjaeger_osm_auth";
const SESSION_COOKIE = "__Host-aedjaeger_osm_session";
const LEGACY_SESSION_COOKIE = "aedjaeger_osm_session";

/** Cloudflare entry point for the PWA, OSM login, and health endpoint. */
const worker = {
  async fetch(request: Request, environment: WorkerEnvironment): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/api/health") {
      if (request.method !== "GET") return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "GET" });
      return jsonResponse({ status: "ok" }, 200);
    }
    if (pathname === "/api/auth/osm/development/start") {
      if (request.method !== "GET") return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "GET" });
      return startOSMLogin(request, environment, "development");
    }
    if (pathname === "/api/auth/osm/development/callback") {
      if (request.method !== "GET") return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "GET" });
      return finishOSMLogin(request, environment, "development");
    }
    if (pathname === "/api/auth/osm/start") {
      if (request.method !== "GET") return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "GET" });
      return startOSMLogin(request, environment);
    }
    if (pathname === "/api/auth/osm/callback") {
      if (request.method !== "GET") return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "GET" });
      return finishOSMLogin(request, environment);
    }
    if (pathname === "/api/auth/session") {
      if (request.method !== "GET") return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "GET" });
      return getSession(request, environment);
    }
    if (pathname === "/api/auth/logout") {
      if (request.method !== "POST") return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "POST" });
      return logout(request, environment);
    }
    if (pathname === "/api/osm/candidates/search") return handleStaticCandidateSearch(request, environment);
    // Beide Schreibrouten hängen ein kurzes Protokoll ihrer OSM-Aufrufe an (Methode, Pfad, Status; siehe osmApiLog.ts).
    // Die App zeigt es im Speicher-Fenster an.
    if (pathname === "/api/osm/development/check-date")
      return withOSMApiLog(handleDevelopmentCheckDate)(request, environment);
    // Echtes OSM (Etappe Q3): „noch vorhanden“ bestätigen. Standardmäßig AUS; nur mit OSM_PROD_WRITES_ENABLED=true.
    if (pathname === "/api/osm/check-date") return withOSMApiLog(handleProductionCheckDate)(request, environment);
    if (pathname === "/api/osm/development/create-node")
      return withOSMApiLog(handleDevelopmentCreateNode)(request, environment);
    // Echtes OSM (Etappe Q5): neuen AED eintragen. Standardmäßig AUS; braucht OSM_PROD_WRITES_ENABLED UND
    // OSM_PROD_NEW_AEDS_ENABLED.
    if (pathname === "/api/osm/create-node") return withOSMApiLog(handleProductionCreateNode)(request, environment);
    // Frisches Lesen eines bestehenden AED (nur lesend) für das Ergänzen von Angaben.
    if (pathname === "/api/osm/development/node") return handleDevelopmentNodeRead(request, environment);
    // Echtes OSM (Etappe Q4): AED frisch lesen, bevor fehlende Angaben ergänzt werden. Nur lesend, nur mit Schalter.
    if (pathname === "/api/osm/node") return handleProductionNodeRead(request, environment);
    // Fotoprüfung: Die Route ist standardmäßig AUS. Sie arbeitet nur, wenn der Betreiber
    // AI_ANALYSIS_ENABLED, OPENAI_API_KEY, die Zulassungsliste und die Kostenlimits gesetzt hat
    // (siehe server/vision/analyzeRoute.ts). Ohne diese Werte antwortet sie mit 503 und es
    // verlässt kein Foto das Gerät; die App fällt dann auf die Selbstbestätigung zurück.
    if (pathname === "/api/vision/analyze") return handleVisionAnalysis(request, environment);
    if (pathname === "/api" || pathname.startsWith("/api/")) return jsonResponse({ error: "not_found" }, 404);
    return environment.ASSETS.fetch(request);
  },

  /**
   * Täglicher Cron-Aufräumlauf (wrangler.jsonc: triggers.crons).
   * Löscht abgelaufene Einträge aus allen D1-Tabellen unabhängig von laufendem Nutzerverkehr, damit die in
   * public/datenschutz.html zugesicherten Aufbewahrungsfristen zuverlässig eingehalten werden.
   */
  async scheduled(_controller: unknown, environment: WorkerEnvironment): Promise<void> {
    if (!environment.DB) return;
    await cleanupExpiredDatabaseRecords(environment.DB, Date.now());
  },
};

const BUDGET_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;

export async function cleanupExpiredDatabaseRecords(database: D1Database, now: number): Promise<void> {
  await database.prepare("DELETE FROM osm_oauth_transactions WHERE expires_at <= ?").bind(now).run();
  await database.prepare("DELETE FROM osm_development_write_operations WHERE expires_at <= ?").bind(now).run();
  await database
    .prepare(
      `DELETE FROM osm_sessions
       WHERE expires_at <= ?
         AND session_hash NOT IN (
           SELECT legacy_session_hash FROM osm_development_write_operations
           WHERE legacy_session_hash IS NOT NULL AND expires_at > ?
         )`,
    )
    .bind(now, now)
    .run();
  await database.prepare("DELETE FROM overpass_search_cooldowns WHERE next_allowed_at <= ?").bind(now).run();
  await database
    .prepare("DELETE FROM analysis_budget_reservations WHERE created_at < ?")
    .bind(now - BUDGET_RETENTION_MS)
    .run();
}

async function startOSMLogin(
  request: Request,
  environment: WorkerEnvironment,
  osmEnvironment: OSMEnvironment = "production",
): Promise<Response> {
  const configuration = getAuthConfiguration(environment, osmEnvironment);
  if (!configuration || !environment.DB) return authUnavailable();
  const requestUrl = new URL(request.url);
  if (requestUrl.origin !== new URL(configuration.redirectUri).origin)
    return jsonResponse({ error: "invalid_origin" }, 400);

  try {
    const transaction = await createPkceTransaction();
    const browserBinding = createOAuthSecret();
    const key = await importOAuthEncryptionKey(configuration.encryptionKey);
    await storeOSMOAuthTransaction(
      environment.DB,
      { ...transaction, browserBinding, createdAt: Date.now(), environment: osmEnvironment },
      key,
    );
    const authorizationUrl = buildOSMAuthorizationUrl({
      clientId: configuration.clientId,
      redirectUri: configuration.redirectUri,
      transaction,
      environment: osmEnvironment,
    });
    return new Response(null, {
      status: 302,
      headers: {
        Location: authorizationUrl.toString(),
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Set-Cookie": buildCookie(
          cookieName(AUTH_COOKIE, LEGACY_AUTH_COOKIE, requestUrl.protocol === "https:"),
          browserBinding,
          10 * 60,
          requestUrl.protocol === "https:",
        ),
      },
    });
  } catch {
    return authUnavailable();
  }
}

async function finishOSMLogin(
  request: Request,
  environment: WorkerEnvironment,
  osmEnvironment: OSMEnvironment = "production",
): Promise<Response> {
  const configuration = getAuthConfiguration(environment, osmEnvironment);
  if (!configuration || !environment.DB) return authUnavailable();
  const callbackUrl = new URL(request.url);
  if (callbackUrl.origin !== new URL(configuration.redirectUri).origin)
    return loginFailure(callbackUrl.protocol === "https:");
  const states = callbackUrl.searchParams.getAll("state");
  const browserBinding = readMigratingCookie(request.headers.get("Cookie"), AUTH_COOKIE, LEGACY_AUTH_COOKIE);
  if (states.length !== 1 || !browserBinding) return loginFailure(callbackUrl.protocol === "https:");

  let stage = "consume_transaction";
  try {
    const key = await importOAuthEncryptionKey(configuration.encryptionKey);
    // Löschen vor dem Codeaustausch macht den Callback auch bei parallelen Requests einmalig.
    const transaction = await consumeOSMOAuthTransaction(environment.DB, states[0], browserBinding, Date.now(), key);
    if (!transaction || transaction.environment !== osmEnvironment)
      return loginFailure(callbackUrl.protocol === "https:");
    stage = "validate_callback";
    const callback = validateOSMAuthorizationCallback(callbackUrl, states[0]);
    if (!callback.ok) {
      logOSMOAuthCallbackFailure(osmEnvironment, "provider_callback_rejected");
      return loginFailure(callbackUrl.protocol === "https:");
    }

    stage = "exchange_code";
    const exchangeInput = {
      code: callback.code,
      verifier: transaction.verifier,
      nonce: transaction.nonce,
      clientId: configuration.clientId,
      redirectUri: configuration.redirectUri,
    };
    const exchangeWithSecret = { ...exchangeInput, clientSecret: configuration.clientSecret };
    const exchanged =
      configuration.provider === "development"
        ? {
            environment: "development" as const,
            identity: await exchangeOSMDevelopmentCodeForAccess(exchangeWithSecret),
          }
        : {
            environment: "production" as const,
            identity: await exchangeOSMProductionCodeForAccess(exchangeWithSecret),
          };
    stage = "rotate_session";
    const sessionToken = createOAuthSecret();
    // Die alte Sitzung wird widerrufen, bevor der neue Sitzungstoken ausgegeben wird.
    const now = Date.now();
    await rotateOSMSession(
      environment.DB,
      readOSMSessionCookie(request.headers.get("Cookie")),
      sessionToken,
      exchanged.identity.subject,
      now,
      exchanged.environment,
      configuration.encryptionKey,
    );
    if (exchanged.identity.accessToken && exchanged.identity.expiresAt) {
      stage = "store_osm_token";
      try {
        // Der Schlüssel gilt so lange, wie OpenStreetMap ihn gelten lässt (ohne Angabe: siehe
        // OSM_TOKEN_FALLBACK_LIFETIME_MS). Gebunden bleibt er an die Sitzung: Abmelden oder Ablauf löscht ihn mit.
        await storeOSMOAuthToken(
          environment.DB,
          sessionToken,
          exchanged.identity.accessToken,
          exchanged.identity.expiresAt,
          now,
          key,
        );
      } catch (error) {
        await deleteOSMSession(environment.DB, sessionToken, environment.OSM_OAUTH_ENCRYPTION_KEY);
        throw error;
      }
    }
    const headers = new Headers({
      Location: "/",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    });
    headers.append(
      "Set-Cookie",
      buildCookie(
        cookieName(AUTH_COOKIE, LEGACY_AUTH_COOKIE, callbackUrl.protocol === "https:"),
        "",
        0,
        callbackUrl.protocol === "https:",
      ),
    );
    if (callbackUrl.protocol === "https:") headers.append("Set-Cookie", buildCookie(LEGACY_AUTH_COOKIE, "", 0, false));
    headers.append(
      "Set-Cookie",
      buildCookie(
        cookieName(SESSION_COOKIE, LEGACY_SESSION_COOKIE, callbackUrl.protocol === "https:"),
        sessionToken,
        OSM_SESSION_LIFETIME_MS / 1_000,
        callbackUrl.protocol === "https:",
      ),
    );
    if (callbackUrl.protocol === "https:")
      headers.append("Set-Cookie", buildCookie(LEGACY_SESSION_COOKIE, "", 0, false));
    return new Response(null, {
      status: 303,
      headers,
    });
  } catch (error) {
    // Nur feste Fehlercodes und Phasen protokollieren. OAuth-Codes, Cookies,
    // Tokens, Providerantworten und Kontodaten bleiben aus den Logs heraus.
    logOSMOAuthCallbackFailure(osmEnvironment, stage, error);
    return loginFailure(callbackUrl.protocol === "https:");
  }
}

async function getSession(request: Request, environment: WorkerEnvironment): Promise<Response> {
  const token = readOSMSessionCookie(request.headers.get("Cookie"));
  const requestOrigin = new URL(request.url).origin;
  const loginAvailable = await isOSMLoginAvailable(environment, requestOrigin);
  const developmentLoginAvailable = await isOSMLoginAvailable(environment, requestOrigin, "development");
  const developmentWriteAvailable = environment.OSM_DEV_WRITES_ENABLED === "true" && developmentLoginAvailable;
  // „developmentCorrectionsAvailable“ erscheint nur, wenn der Betreiber Korrekturen freigegeben hat UND das Schreiben auf dem
  // Testserver an ist. Fehlt das Feld, gilt für die App „aus“.
  const correctionsAvailable = developmentWriteAvailable && environment.OSM_DETAIL_CORRECTIONS_ENABLED === "true";
  if (!token || !environment.DB)
    return jsonResponse(
      {
        authenticated: false,
        loginAvailable,
        developmentLoginAvailable,
        developmentSession: false,
        developmentWriteAvailable,
      },
      200,
    );
  try {
    const checkedAt = Date.now();
    const session = await findOSMSession(environment.DB, token, checkedAt);
    // Gleitende Anmeldung (28.11.2026): Jede Nutzung der App verlängert die Sitzung auf 90 Tage ab jetzt, höchstens
    // einmal pro Tag. Das Cookie bekommt dieselbe neue Laufzeit. Scheitert die Verlängerung, bleibt die Person
    // trotzdem angemeldet; es wird beim nächsten Öffnen erneut versucht.
    const renewalHeaders: Record<string, string> = {};
    if (session) {
      try {
        const renewedUntil = await renewOSMSession(environment.DB, token, checkedAt);
        if (renewedUntil !== null) {
          const secure = new URL(request.url).protocol === "https:";
          renewalHeaders["Set-Cookie"] = buildCookie(
            cookieName(SESSION_COOKIE, LEGACY_SESSION_COOKIE, secure),
            token,
            Math.floor((renewedUntil - checkedAt) / 1_000),
            secure,
          );
        }
      } catch {
        // Bewusst still: Eine fehlgeschlagene Verlängerung darf niemanden abmelden.
      }
    }
    // „photoCheckAvailable“ erscheint nur, wenn die Fotoprüfung für dieses Konto aktiv ist.
    // Fehlt das Feld, gilt für die App „aus“ – so ändert sich für alle anderen nichts.
    const photoCheckAvailable = session !== null && isPhotoCheckAvailable(environment, session);
    const developmentWriteOwnerHash =
      session?.environment === "development" && environment.OSM_OAUTH_ENCRYPTION_KEY
        ? await hashOSMDevelopmentWriteOwner(session, environment.OSM_OAUTH_ENCRYPTION_KEY)
        : undefined;
    // Echtes OSM (Etappe Q3): Schreiben nur mit Schalter, mit funktionierender Produktions-Anmeldung und nur in einer
    // Sitzung am echten OSM. Fehlt das Feld, gilt für die App „aus“.
    const productionWriteAvailable =
      session?.environment === "production" &&
      environment.OSM_PROD_WRITES_ENABLED === "true" &&
      loginAvailable &&
      Boolean(environment.OSM_OAUTH_ENCRYPTION_KEY);
    const productionWriteOwnerHash =
      productionWriteAvailable && session && environment.OSM_OAUTH_ENCRYPTION_KEY
        ? await hashOSMDevelopmentWriteOwner(session, environment.OSM_OAUTH_ENCRYPTION_KEY)
        : undefined;
    return jsonResponse(
      {
        authenticated: session !== null,
        loginAvailable,
        developmentLoginAvailable,
        developmentSession: session?.environment === "development",
        developmentWriteAvailable,
        ...(developmentWriteOwnerHash ? { developmentWriteOwnerHash } : {}),
        ...(correctionsAvailable ? { developmentCorrectionsAvailable: true } : {}),
        ...(productionWriteAvailable ? { productionWriteAvailable: true } : {}),
        ...(productionWriteAvailable && environment.OSM_PROD_NEW_AEDS_ENABLED === "true"
          ? { productionNewAedsAvailable: true }
          : {}),
        ...(productionWriteAvailable && environment.OSM_PROD_DETAIL_CORRECTIONS_ENABLED === "true"
          ? { productionCorrectionsAvailable: true }
          : {}),
        ...(productionWriteOwnerHash ? { productionWriteOwnerHash } : {}),
        ...(photoCheckAvailable ? { photoCheckAvailable: true } : {}),
      },
      200,
      renewalHeaders,
    );
  } catch {
    return jsonResponse({ error: "session_unavailable" }, 503);
  }
}

async function logout(request: Request, environment: WorkerEnvironment): Promise<Response> {
  const requestUrl = new URL(request.url);
  const origin = request.headers.get("Origin");
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if ((origin !== null && origin !== requestUrl.origin) || fetchSite === "cross-site")
    return jsonResponse({ error: "invalid_origin" }, 403);
  const token = readOSMSessionCookie(request.headers.get("Cookie"));
  if (token && !environment.DB) return jsonResponse({ error: "logout_unavailable" }, 503);
  if (token && environment.DB) {
    let osmToken: string | null = null;
    const session = await findOSMSession(environment.DB, token, Date.now()).catch(() => null);
    const key = environment.OSM_OAUTH_ENCRYPTION_KEY
      ? await importOAuthEncryptionKey(environment.OSM_OAUTH_ENCRYPTION_KEY).catch(() => null)
      : null;
    if (session && key) osmToken = await findOSMOAuthToken(environment.DB, token, Date.now(), key).catch(() => null);
    try {
      await deleteOSMSession(environment.DB, token, environment.OSM_OAUTH_ENCRYPTION_KEY);
    } catch {
      return jsonResponse({ error: "logout_unavailable" }, 503);
    }
    if (session && osmToken) await revokeOSMToken(osmToken, session.environment, environment);
  }
  const secure = requestUrl.protocol === "https:";
  const headers = new Headers({ "Cache-Control": "no-store" });
  headers.append("Set-Cookie", buildCookie(cookieName(SESSION_COOKIE, LEGACY_SESSION_COOKIE, secure), "", 0, secure));
  if (secure) headers.append("Set-Cookie", buildCookie(LEGACY_SESSION_COOKIE, "", 0, false));
  return new Response(null, {
    status: 204,
    headers,
  });
}

export async function revokeOSMToken(
  token: string,
  osmEnvironment: OSMEnvironment,
  environment: WorkerEnvironment,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const configuration = getAuthConfiguration(environment, osmEnvironment);
  if (!configuration) return;
  const body = new URLSearchParams({ token, token_type_hint: "access_token" });
  const headers = new Headers({ "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" });
  // Beide Anwendungen sind vertraulich: Auch der Widerruf meldet sich mit client_secret_basic an.
  const formEncode = (value: string): string => new URLSearchParams({ value }).toString().slice("value=".length);
  const credentials = btoa(`${formEncode(configuration.clientId)}:${formEncode(configuration.clientSecret)}`);
  headers.set("Authorization", `Basic ${credentials}`);
  try {
    await fetchWithoutRedirects(
      getOSMProviderEndpoints(osmEnvironment).revocation,
      {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(5_000),
      },
      fetcher,
    );
  } catch {
    // Local logout already succeeded; provider revocation is best effort and
    // must never re-create a usable local session or expose provider details.
  }
}

function getAuthConfiguration(
  environment: WorkerEnvironment,
  osmEnvironment: OSMEnvironment = "production",
): OSMAuthConfiguration | null {
  const development = osmEnvironment === "development";
  if (development && environment.OSM_DEV_LOGIN_ENABLED !== "true") return null;
  // Echtes OSM nur mit ausdrücklichem Schalter (Standard aus). So lässt sich die Anmeldung ohne Deploy abschalten.
  if (!development && environment.OSM_PROD_LOGIN_ENABLED !== "true") return null;
  const clientId = development ? environment.OSM_DEV_CLIENT_ID : environment.OSM_CLIENT_ID;
  const redirectValue = development ? environment.OSM_DEV_REDIRECT_URI : environment.OSM_REDIRECT_URI;
  if (!clientId || !redirectValue || !environment.OSM_OAUTH_ENCRYPTION_KEY) return null;
  const clientSecret = development ? environment.OSM_DEV_CLIENT_SECRET : environment.OSM_CLIENT_SECRET;
  if (!clientSecret) return null;
  if (clientId.length > 256 || clientId.trim().length === 0) return null;
  try {
    const redirectUri = new URL(redirectValue);
    const secureRedirect = redirectUri.protocol === "https:";
    const localRedirect = redirectUri.protocol === "http:" && redirectUri.hostname === "127.0.0.1";
    const expectedPath = development ? "/api/auth/osm/development/callback" : "/api/auth/osm/callback";
    if (
      (!secureRedirect && !localRedirect) ||
      redirectUri.username ||
      redirectUri.password ||
      redirectUri.pathname !== expectedPath ||
      redirectUri.search ||
      redirectUri.hash
    )
      return null;
    return {
      clientId,
      clientSecret,
      redirectUri: redirectUri.toString(),
      encryptionKey: environment.OSM_OAUTH_ENCRYPTION_KEY,
      provider: osmEnvironment,
    };
  } catch {
    return null;
  }
}

/** Keep the UI login link hidden unless the same checks needed to start OAuth already pass. */
async function isOSMLoginAvailable(
  environment: WorkerEnvironment,
  requestOrigin: string,
  osmEnvironment: OSMEnvironment = "production",
): Promise<boolean> {
  const configuration = getAuthConfiguration(environment, osmEnvironment);
  if (!configuration || !environment.DB || new URL(configuration.redirectUri).origin !== requestOrigin) return false;
  try {
    await importOAuthEncryptionKey(configuration.encryptionKey);
    return true;
  } catch {
    return false;
  }
}

function buildCookie(name: string, value: string, maxAge: number, secure: boolean): string {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

function cookieName(hostName: string, legacyName: string, secure: boolean): string {
  // __Host cookies are accepted only over HTTPS. Keep localhost HTTP usable
  // for development, where no browser would accept a __Host cookie anyway.
  return secure ? hostName : legacyName;
}

function readMigratingCookie(header: string | null, currentName: string, legacyName: string): string | null {
  if (!header || header.length > 8_192) return null;
  const hasCurrent = header.split(";").some((part) => part.trim().startsWith(`${currentName}=`));
  return readCookie(header, hasCurrent ? currentName : legacyName);
}

function authUnavailable(): Response {
  return jsonResponse({ error: "login_unavailable" }, 503);
}

function loginFailure(secure: boolean): Response {
  const headers = new Headers({
    Location: "/?login=error",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  });
  headers.append("Set-Cookie", buildCookie(cookieName(AUTH_COOKIE, LEGACY_AUTH_COOKIE, secure), "", 0, secure));
  if (secure) headers.append("Set-Cookie", buildCookie(LEGACY_AUTH_COOKIE, "", 0, false));
  return new Response(null, {
    status: 303,
    headers,
  });
}

function logOSMOAuthCallbackFailure(environment: OSMEnvironment, stage: string, error?: unknown): void {
  const diagnostic =
    error instanceof OSMOAuthDiagnosticError
      ? { diagnosticCode: error.diagnosticCode, ...(error.httpStatus ? { httpStatus: error.httpStatus } : {}) }
      : error === undefined
        ? {}
        : { diagnosticCode: "unexpected_error" };
  console.error("OSM OAuth callback failed", {
    event: "osm_oauth_callback_failed",
    provider: environment,
    stage,
    ...diagnostic,
  });
}

function jsonResponse(
  body: Record<string, string | boolean>,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

export default worker;
