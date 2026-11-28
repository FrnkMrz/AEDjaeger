import { isRecord } from "../http/requestGuards";
import { getOSMProviderEndpoints, type OSMEnvironment } from "./osmProvider";
import { ExternalRedirectError, fetchWithoutRedirects } from "../http/fetchWithoutRedirects";

const MAX_PROVIDER_RESPONSE_BYTES = 64 * 1024;
const MAX_ACCESS_TOKEN_LENGTH = 8_192;
const MAX_CLIENT_SECRET_LENGTH = 1_024;
/**
 * OpenStreetMap nennt für seine Zugangsschlüssel kein Ablaufdatum: Sie gelten, bis man der App den Zugriff entzieht.
 * Für die Datenbank braucht der Schlüssel trotzdem ein Datum. Fünf Jahre sind „praktisch unbegrenzt“; wie lange man
 * angemeldet bleibt, bestimmen Sitzung (gleitend 90 Tage) und Abmelden. Beim Abmelden oder Ablauf der Sitzung löscht
 * die Datenbank den Schlüssel mit (ON DELETE CASCADE).
 */
export const OSM_TOKEN_FALLBACK_LIFETIME_MS = 5 * 365 * 24 * 60 * 60 * 1_000;

export type OSMIdentityToken = {
  subject: string;
  /** Optional because identity verification does not depend on API-token scopes. */
  accessToken?: string;
  expiresAt?: number;
};

/** Ergebnis einer Anmeldung mit Schreibrecht: Identität plus API-Token (bleibt im Worker). */
export type OSMAccessAuthorization = OSMIdentityToken & {
  accessToken: string;
  expiresAt: number;
};

export type OSMDevelopmentAuthorization = OSMIdentityToken & {
  accessToken: string;
  expiresAt: number;
};

type Fetcher = typeof fetch;
type OSMDiscoveryDocument = {
  issuer?: unknown;
  token_endpoint?: unknown;
  jwks_uri?: unknown;
  id_token_signing_alg_values_supported?: unknown;
};
type TokenResponse = Record<string, unknown> & { id_token: string };

export type OSMOAuthDiagnosticCode =
  | "provider_discovery_unreachable"
  | "provider_discovery_http_error"
  | "provider_discovery_invalid_response"
  | "provider_discovery_invalid_metadata"
  | "token_endpoint_unreachable"
  | "token_endpoint_rejected"
  | "identity_keys_unavailable"
  | "identity_token_invalid"
  | "development_scope_invalid"
  | "development_access_token_invalid"
  | "production_scope_invalid"
  | "production_access_token_invalid";

/** Safe, bounded details for server logs; provider bodies and credentials stay private. */
export class OSMOAuthDiagnosticError extends Error {
  constructor(
    readonly diagnosticCode: OSMOAuthDiagnosticCode,
    readonly httpStatus?: number,
    message = "Die OpenStreetMap-Anmeldung konnte nicht abgeschlossen werden.",
  ) {
    super(message);
    this.name = "OSMOAuthDiagnosticError";
  }
}

/**
 * Anmeldung am echten OSM (Etappe Q2, Entscheidung vom 26.11.2026).
 *
 * Die App 14528 auf openstreetmap.org ist „vertraulich“. Deshalb meldet sich der Worker beim Token-Tausch mit
 * Client-ID und Secret an (client_secret_basic), zusätzlich zu PKCE. Akzeptiert wird genau der kleine Satz
 * `openid write_api`: Fehlt `write_api` oder kommen weitere Rechte dazu, scheitert die Anmeldung. Das Token bleibt
 * im Worker und geht nie an den Browser. Schreiben kann damit erst eine spätere Etappe, hinter eigenen Schaltern.
 */
export async function exchangeOSMProductionCodeForAccess(input: {
  code: string;
  verifier: string;
  nonce: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  now?: number;
  fetcher?: Fetcher;
  cryptoApi?: Crypto;
}): Promise<OSMAccessAuthorization> {
  const { subject, tokenResponse } = await exchangeCode(input, "production");
  return acceptWriteAccess(subject, tokenResponse, input.now ?? Date.now(), "production");
}

/**
 * Exchanges a code at the fixed OSM test server and accepts only the small
 * development scope requested by AEDjaeger. The returned token stays server-side.
 */
export async function exchangeOSMDevelopmentCodeForAccess(input: {
  code: string;
  verifier: string;
  nonce: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  now?: number;
  fetcher?: Fetcher;
  cryptoApi?: Crypto;
}): Promise<OSMDevelopmentAuthorization> {
  const { subject, tokenResponse } = await exchangeCode(input, "development");
  return acceptWriteAccess(subject, tokenResponse, input.now ?? Date.now(), "development");
}

/**
 * Gemeinsame Prüfung für Testserver und echtes OSM: Bearer-Token vorhanden und gültig geformt, Rechte genau
 * `openid` und `write_api`, sinnvolle Laufzeit. Fehlt die Laufzeit (OSM liefert heute oft keine), begrenzt die App
 * die Aufbewahrung auf ihre eigene, kurze Sitzungsdauer.
 */
function acceptWriteAccess(
  subject: string,
  tokenResponse: TokenResponse,
  now: number,
  environment: OSMEnvironment,
): OSMAccessAuthorization {
  const scopes =
    typeof tokenResponse.scope === "string"
      ? tokenResponse.scope.split(/\s+/u).filter(Boolean)
      : tokenResponse.scope === undefined
        ? ["openid", "write_api"]
        : [];
  const uniqueScopes = new Set(scopes);
  const accessToken = tokenResponse.access_token;
  const message =
    environment === "development"
      ? "Die OSM-Testanmeldung hat nicht den erwarteten Zugriff erteilt."
      : "Die OpenStreetMap-Anmeldung hat nicht den erwarteten Zugriff erteilt.";
  if (typeof accessToken !== "string" || !isAccessToken(accessToken) || tokenResponse.token_type !== "Bearer") {
    throw new OSMOAuthDiagnosticError(`${environment}_access_token_invalid`, undefined, message);
  }
  if (
    !uniqueScopes.has("openid") ||
    !uniqueScopes.has("write_api") ||
    [...uniqueScopes].some((scope) => scope !== "openid" && scope !== "write_api")
  ) {
    throw new OSMOAuthDiagnosticError(`${environment}_scope_invalid`, undefined, message);
  }
  const expiresIn = tokenResponse.expires_in;
  const expiresAt =
    typeof expiresIn === "number" && Number.isSafeInteger(expiresIn) && expiresIn > 0
      ? now + expiresIn * 1_000
      : now + OSM_TOKEN_FALLBACK_LIFETIME_MS;
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) {
    throw new Error("Die OSM-Anmeldung hat eine ungültige Tokenlaufzeit geliefert.");
  }
  return { subject, accessToken, expiresAt };
}

async function exchangeCode(
  input: {
    code: string;
    verifier: string;
    nonce: string;
    clientId: string;
    clientSecret?: string;
    redirectUri: string;
    now?: number;
    fetcher?: Fetcher;
    cryptoApi?: Crypto;
  },
  environment: OSMEnvironment,
): Promise<{ subject: string; tokenResponse: TokenResponse }> {
  const fetcher = input.fetcher ?? fetch;
  const cryptoApi = input.cryptoApi ?? crypto;
  const endpoints = getOSMProviderEndpoints(environment);
  const discovery = await loadDiscovery(fetcher, endpoints);
  const tokenBody = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.verifier,
  });
  const tokenHeaders = new Headers({ "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" });

  // Beide Anwendungen (Testserver und echtes OSM, App 14528) sind „vertraulich“: Der Worker meldet sich mit
  // client_secret_basic an, zusätzlich zu PKCE. Secret und Token bleiben serverseitig; der Browser sieht keins davon.
  if (!isOAuthClientSecret(input.clientSecret)) throw new Error("Die OSM-Anmeldung ist nicht korrekt konfiguriert.");
  tokenHeaders.set("Authorization", `Basic ${encodeBasicCredentials(input.clientId, input.clientSecret)}`);

  let response: Response;
  try {
    response = await fetchWithoutRedirects(
      endpoints.token,
      {
        method: "POST",
        signal: AbortSignal.timeout(10_000),
        headers: tokenHeaders,
        body: tokenBody,
      },
      fetcher,
    );
  } catch (error) {
    if (error instanceof ExternalRedirectError)
      throw new OSMOAuthDiagnosticError("token_endpoint_rejected", error.httpStatus);
    throw new OSMOAuthDiagnosticError("token_endpoint_unreachable");
  }

  let tokenResponse: unknown;
  try {
    tokenResponse = await readJson(response);
  } catch {
    throw new OSMOAuthDiagnosticError("token_endpoint_rejected", response.status);
  }
  if (!response.ok || !isRecord(tokenResponse) || typeof tokenResponse.id_token !== "string") {
    throw new OSMOAuthDiagnosticError("token_endpoint_rejected", response.status);
  }

  let jwksResponse: Response;
  let jwks: unknown;
  try {
    jwksResponse = await fetchWithoutRedirects(
      endpoints.jwks,
      {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      },
      fetcher,
    );
    jwks = await readJson(jwksResponse);
  } catch (error) {
    throw new OSMOAuthDiagnosticError(
      "identity_keys_unavailable",
      error instanceof ExternalRedirectError ? error.httpStatus : undefined,
    );
  }
  if (!jwksResponse.ok || !isRecord(jwks) || !Array.isArray(jwks.keys)) {
    throw new OSMOAuthDiagnosticError("identity_keys_unavailable", jwksResponse.status);
  }

  let subject: string;
  try {
    subject = await verifyIdToken(tokenResponse.id_token, jwks.keys, input, discovery, endpoints.issuer, cryptoApi);
  } catch {
    throw new OSMOAuthDiagnosticError("identity_token_invalid");
  }
  return { subject, tokenResponse: tokenResponse as TokenResponse };
}

async function loadDiscovery(
  fetcher: Fetcher,
  endpoints: ReturnType<typeof getOSMProviderEndpoints>,
): Promise<OSMDiscoveryDocument> {
  let response: Response;
  try {
    response = await fetchWithoutRedirects(
      endpoints.discovery,
      {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      },
      fetcher,
    );
  } catch (error) {
    if (error instanceof ExternalRedirectError)
      throw new OSMOAuthDiagnosticError("provider_discovery_http_error", error.httpStatus);
    throw new OSMOAuthDiagnosticError("provider_discovery_unreachable");
  }
  if (!response.ok) {
    throw new OSMOAuthDiagnosticError("provider_discovery_http_error", response.status);
  }

  let discovery: unknown;
  try {
    discovery = await readJson(response);
  } catch {
    // Status allein hilft zu erkennen, ob der Testserver z. B. statt JSON eine
    // HTML-Sperrseite geliefert hat. Der Antwortinhalt selbst bleibt vertraulich.
    throw new OSMOAuthDiagnosticError("provider_discovery_invalid_response", response.status);
  }
  if (
    !isRecord(discovery) ||
    discovery.issuer !== endpoints.issuer ||
    discovery.token_endpoint !== endpoints.token ||
    discovery.jwks_uri !== endpoints.jwks ||
    !Array.isArray(discovery.id_token_signing_alg_values_supported) ||
    !discovery.id_token_signing_alg_values_supported.includes("RS256")
  ) {
    throw new OSMOAuthDiagnosticError("provider_discovery_invalid_metadata", response.status);
  }
  return discovery;
}

async function verifyIdToken(
  token: string,
  keys: unknown[],
  input: { nonce: string; clientId: string; now?: number },
  discovery: OSMDiscoveryDocument,
  expectedIssuer: string,
  cryptoApi: Crypto,
): Promise<string> {
  const parts = token.split(".");
  if (parts.length !== 3 || token.length > 16_384) throw new Error("Ungültiges OSM-ID-Token.");

  const header = decodeJsonSegment(parts[0]);
  const claims = decodeJsonSegment(parts[1]);
  if (
    !isRecord(header) ||
    !isRecord(claims) ||
    header.alg !== "RS256" ||
    typeof header.kid !== "string" ||
    header.crit !== undefined ||
    header.jku !== undefined ||
    header.x5u !== undefined ||
    header.b64 === false
  ) {
    throw new Error("Ungültiges OSM-ID-Token.");
  }
  if (
    !Array.isArray(discovery.id_token_signing_alg_values_supported) ||
    !discovery.id_token_signing_alg_values_supported.includes("RS256")
  ) {
    throw new Error("Nicht unterstützte OSM-Signatur.");
  }

  const matchingKeys = keys.filter(
    (key): key is JsonWebKey & { kid: string } =>
      isRecord(key) &&
      key.kid === header.kid &&
      key.kty === "RSA" &&
      (key.use === undefined || key.use === "sig") &&
      (key.alg === undefined || key.alg === "RS256"),
  );
  if (matchingKeys.length !== 1) throw new Error("Ungültiger OSM-Signaturschlüssel.");

  const publicKey = await cryptoApi.subtle.importKey(
    "jwk",
    matchingKeys[0],
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const signatureValid = await cryptoApi.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    publicKey,
    toArrayBuffer(decodeBase64Url(parts[2])),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  if (!signatureValid) throw new Error("Ungültige OSM-Signatur.");

  const nowSeconds = Math.floor((input.now ?? Date.now()) / 1_000);
  const audience = claims.aud;
  if (
    claims.iss !== expectedIssuer ||
    !(audience === input.clientId || (Array.isArray(audience) && audience.includes(input.clientId))) ||
    (claims.azp !== undefined && claims.azp !== input.clientId) ||
    (Array.isArray(audience) && audience.length > 1 && claims.azp !== input.clientId) ||
    typeof claims.sub !== "string" ||
    claims.sub.length === 0 ||
    claims.sub.length > 255 ||
    !/^[\x20-\x7E]+$/u.test(claims.sub) ||
    typeof claims.exp !== "number" ||
    claims.exp <= nowSeconds ||
    typeof claims.iat !== "number" ||
    claims.iat > nowSeconds + 60 ||
    (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf > nowSeconds)) ||
    claims.nonce !== input.nonce
  ) {
    throw new Error("Die OpenStreetMap-Anmeldung konnte nicht bestätigt werden.");
  }
  return claims.sub;
}

async function readJson(response: Response): Promise<unknown> {
  const declaredLength = Number(response.headers.get("Content-Length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_PROVIDER_RESPONSE_BYTES) {
    throw new Error("Antwort des OpenStreetMap-Dienstes ist ungültig.");
  }
  const body = await response.text();
  if (new TextEncoder().encode(body).byteLength > MAX_PROVIDER_RESPONSE_BYTES) {
    throw new Error("Antwort des OpenStreetMap-Dienstes ist ungültig.");
  }
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new Error("Antwort des OpenStreetMap-Dienstes ist ungültig.");
  }
}

function decodeJsonSegment(segment: string): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(decodeBase64Url(segment))) as unknown;
  } catch {
    throw new Error("Ungültiges OSM-ID-Token.");
  }
}

function decodeBase64Url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) throw new Error("Ungültiges OSM-ID-Token.");
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function isAccessToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_ACCESS_TOKEN_LENGTH &&
    /^[\x21-\x7E]+$/u.test(value)
  );
}

function isOAuthClientSecret(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_CLIENT_SECRET_LENGTH;
}

/** OAuth 2 form-encodes each credential before HTTP Basic base64 encoding. */
function encodeBasicCredentials(clientId: string, clientSecret: string): string {
  const formEncode = (value: string): string => new URLSearchParams({ value }).toString().slice("value=".length);
  return btoa(`${formEncode(clientId)}:${formEncode(clientSecret)}`);
}
