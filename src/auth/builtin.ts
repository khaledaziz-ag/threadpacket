import { SignJWT, exportJWK, generateKeyPair, importJWK, type JWK } from "jose";
import { SCOPES, type Config } from "../env";
import { base64url, newTicketToken, nowIso, plusMs, sha256Hex } from "../domain/ids";
import { NOT_A_SIGN_IN, document, flowHeader } from "../console/html";
import { markClientUsed, recordEvent } from "../store/events";
import { checkClient, dynamicRedirectAllowed, isAllowedRedirectUri, registeredClient, type KnownClient } from "./clients";
import { handleOf, isValidTenant, tenantOf } from "../domain/tenant";
import { AVAIL_CSS, TEAM_CHECK_SCRIPT } from "../http/team-check";
import { COPY_SCRIPT, signInDetails } from "../http/clipboard";

export { checkClient, isAllowedRedirectUri, registeredClient };

/**
 * The sign-in page loads nothing from another origin. On the hosted service its "Create a team" form runs one
 * script with this nonce, which may only call this site (/join/check).
 */
export function authorizeHeaders(nonce = ""): Record<string, string> {
  const script = nonce ? `; script-src 'nonce-${nonce}'; connect-src 'self'` : "";
  return {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    // Not no-referrer: with that policy the browser sends "Origin: null" on the form POST, and signing this browser in
    // too needs the page's own origin. same-origin sends nothing to the assistant's site.
    "referrer-policy": "same-origin",
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    // No form-action: Chrome applies it to the redirect after the form posts, which goes to the client.
    "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'${script}`,
  };
}

/** A script nonce only when the page shows "Create a team" (the hosted service, a registered assistant). The one
 * script it runs is the live team-name check, and on the page that follows, with the new access code, the Copy
 * button's. Every other sign-in page stays script-free. */
export const authorizeNonce = (cfg: Config, client: KnownClient | null): string =>
  cfg.mode === "control" && cfg.signupsOpen && client ? base64url(crypto.getRandomValues(new Uint8Array(16))) : "";

const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const PBKDF2_ITERATIONS = 100_000;

export async function hashAccessCode(code: string, saltHex: string): Promise<string> {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey("raw", enc.encode(code), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: enc.encode(saltHex), iterations: PBKDF2_ITERATIONS },
    keyMaterial,
    256,
  );
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function normalizeHandle(raw: string): string {
  return raw.trim().toLowerCase();
}

/** "team" and "all" address every member in threadpacket_send, so no member may have them as a handle. */
export const RESERVED_HANDLES = new Set(["team", "all"]);

export function isValidHandle(handle: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,62}$/.test(handle) && !RESERVED_HANDLES.has(handle);
}

/**
 * A username given to someone from now on: at least 3 characters. Older, shorter usernames still sign in and can
 * be invited again (isValidHandle); only new ones must follow this.
 */
export function isValidNewHandle(handle: string): boolean {
  return handle.length >= 3 && isValidHandle(handle);
}
export const NEW_HANDLE_RULE = "3 to 63 letters, digits, dots, underscores or hyphens, starting with a letter or digit";
/**
 * The same rule for an HTML pattern attribute: case-insensitive, and spaces around it allowed (a phone keyboard adds
 * one after a word), because the server trims and lowercases (normalizeHandle).
 */
export const NEW_HANDLE_PATTERN = "\\s*[A-Za-z0-9][A-Za-z0-9._\\-]{2,62}\\s*";
/** A team name for an HTML pattern attribute, on the same terms (isValidTenant in src/domain/tenant.ts). */
export const TEAM_NAME_PATTERN = "\\s*[A-Za-z0-9][A-Za-z0-9\\-]{1,30}[A-Za-z0-9]\\s*";
/** The team name rule in words. Unlike a username, a team name has no dots or underscores. */
export const TEAM_NAME_RULE = "3 to 32 letters, digits or hyphens, starting and ending with a letter or digit";

/** A stored identity: a bare handle, or `tenant/handle` with a valid tenant slug (src/domain/tenant.ts). */
export function isValidIdentity(identity: string): boolean {
  const tenant = tenantOf(identity);
  return (tenant === "" || isValidTenant(tenant)) && isValidHandle(handleOf(identity));
}

/**
 * Whom a refused sign-in names in the activity log. On a private server the username is the account; on the hosted
 * service a username alone does not say which team's member it is, so the refusal names nobody.
 */
export function refusedSubject(cfg: Config, rawUsername: string | undefined): string | null {
  const h = normalizeHandle(rawUsername ?? "");
  return cfg.mode !== "control" && isValidHandle(h) ? h : null;
}

/** A new access code: "tp-" and 96 random bits, short enough to type on a phone. */
export function newAccessCode(): string {
  return `tp-${base64url(crypto.getRandomValues(new Uint8Array(12)))}`;
}

/** The first 16 bits of the code's SHA-256: enough to narrow a sign-in to a few members, too little to name a code. */
export const codeLookup = async (code: string): Promise<string> => (await sha256Hex(code)).slice(0, 4);

/** What the members table keeps for an access code: a salt, the salted PBKDF2 hash, and the lookup that finds it. */
export async function codeRecord(code: string): Promise<{ salt: string; hash: string; lookup: string }> {
  const salt = await sha256Hex(crypto.getRandomValues(new Uint8Array(16)));
  return { salt, hash: await hashAccessCode(code, salt), lookup: await codeLookup(code) };
}

export async function upsertMember(db: D1Database, rawHandle: string, accessCode: string): Promise<string> {
  const handle = normalizeHandle(rawHandle);
  if (!isValidIdentity(handle)) throw new Error("handle must be 1..63 lowercase alphanumeric, dot, underscore or hyphen characters (optionally tenant/handle)");
  if (!accessCode || accessCode.length < 6) throw new Error("access code must be at least 6 characters");
  const { salt, hash, lookup } = await codeRecord(accessCode);
  await db
    .prepare(
      `INSERT INTO members (handle, code_salt, code_hash, code_lookup, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(handle) DO UPDATE SET code_salt = excluded.code_salt, code_hash = excluded.code_hash, code_lookup = excluded.code_lookup`,
    )
    .bind(handle, salt, hash, lookup, nowIso())
    .run();
  return handle;
}

/**
 * Sign-in with a username and access code, on any page and in any assistant: no team. The code's lookup and the
 * username narrow the members to a few, and the salted hash decides which one it is. A code set before lookups
 * existed is found by its username, and gets its lookup here. Returns the member's identity, or null.
 */
export async function signInMember(db: D1Database, rawUsername: string, code: string): Promise<string | null> {
  const username = normalizeHandle(rawUsername);
  if (!isValidHandle(username) || !code || code.length > 256) return null;
  const lookup = await codeLookup(code);
  const { results } = await db
    .prepare(
      `SELECT handle, code_salt, code_hash, code_lookup FROM members
       WHERE (code_lookup = ? OR code_lookup IS NULL) AND substr(handle, instr(handle, '/') + 1) = ?
       ORDER BY created_at LIMIT 20`,
    )
    .bind(lookup, username)
    .all<{ handle: string; code_salt: string; code_hash: string; code_lookup: string | null }>();
  for (const row of results) {
    if (!constantTimeEqual(await hashAccessCode(code, row.code_salt), row.code_hash)) continue;
    if (row.code_lookup === null) await db.prepare("UPDATE members SET code_lookup = ? WHERE handle = ? AND code_hash = ?").bind(lookup, row.handle, row.code_hash).run();
    return row.handle;
  }
  return null;
}

export async function verifyMemberCode(db: D1Database, rawHandle: string, code: string): Promise<string | null> {
  const handle = normalizeHandle(rawHandle);
  if (!isValidIdentity(handle) || !code) return null;
  const row = await db
    .prepare("SELECT handle, code_salt, code_hash FROM members WHERE handle = ?")
    .bind(handle)
    .first<{ handle: string; code_salt: string; code_hash: string }>();
  // Only listed members sign in. (A shared team code that let any unlisted handle sign in was removed: whoever
  // held it could take a teammate's handle before that teammate was added, and read what was sent to them.)
  if (!row) return null;
  const candidate = await hashAccessCode(code, row.code_salt);
  return constantTimeEqual(candidate, row.code_hash) ? row.handle : null;
}

/** Five wrong codes lock a handle; each further failure doubles the wait, up to an hour. */
export const LOCKOUT_AFTER_FAILURES = 5;
export const LOCKOUT_BASE_MS = 60_000;
export const LOCKOUT_MAX_MS = 60 * 60_000;

/** The wait after `failures` consecutive wrong codes: 0 before the threshold, then 1, 2, 4 ... 60 minutes. */
export function lockoutMs(failures: number): number {
  if (failures < LOCKOUT_AFTER_FAILURES) return 0;
  return Math.min(LOCKOUT_MAX_MS, LOCKOUT_BASE_MS * 2 ** (failures - LOCKOUT_AFTER_FAILURES));
}

export interface LockState {
  locked: boolean;
  /** Seconds the caller should wait; 0 when not locked. */
  retryAfter: number;
  failures: number;
}

/** Whether this handle is locked right now. Reads only: a locked attempt does not extend the lock. */
export async function lockState(db: D1Database, rawHandle: string, now = Date.now()): Promise<LockState> {
  const handle = normalizeHandle(rawHandle);
  if (!handle) return { locked: false, retryAfter: 0, failures: 0 };
  const row = await db
    .prepare("SELECT failures, locked_until FROM login_failures WHERE handle = ?")
    .bind(handle)
    .first<{ failures: number; locked_until: string | null }>();
  if (!row) return { locked: false, retryAfter: 0, failures: 0 };
  const until = row.locked_until ? Date.parse(row.locked_until) : 0;
  return { locked: until > now, retryAfter: until > now ? Math.ceil((until - now) / 1000) : 0, failures: row.failures };
}

/**
 * Sign in under a per-handle lockout. Wrong codes count; a correct code clears the count. The lockout is per
 * handle, not per address: an attacker who rotates addresses still cannot keep guessing one person's code.
 */
export async function signInWithLockout(
  db: D1Database,
  rawHandle: string,
  code: string,
  now = Date.now(),
): Promise<{ identity: string | null; state: LockState }> {
  const handle = normalizeHandle(rawHandle);
  const before = await lockState(db, handle, now);
  if (before.locked) return { identity: null, state: before };
  const identity = await signInMember(db, handle, code);
  if (identity) {
    await db.prepare("DELETE FROM login_failures WHERE handle = ?").bind(handle).run();
    return { identity, state: { locked: false, retryAfter: 0, failures: 0 } };
  }
  if (!isValidHandle(handle)) return { identity: null, state: before };
  const failures = before.failures + 1;
  const wait = lockoutMs(failures);
  const lockedUntil = wait > 0 ? new Date(now + wait).toISOString() : null;
  const stamp = new Date(now).toISOString();
  await db
    .prepare(
      `INSERT INTO login_failures (handle, failures, locked_until, last_failure) VALUES (?, ?, ?, ?)
       ON CONFLICT(handle) DO UPDATE SET failures = ?, locked_until = ?, last_failure = ?`,
    )
    .bind(handle, failures, lockedUntil, stamp, failures, lockedUntil, stamp)
    .run();
  return { identity: null, state: { locked: wait > 0, retryAfter: wait > 0 ? Math.ceil(wait / 1000) : 0, failures } };
}

/** Clears a handle's failure count (a successful sign-in or an admin reset). */
export async function clearSignInFailures(db: D1Database, rawHandle: string): Promise<void> {
  await db.prepare("DELETE FROM login_failures WHERE handle = ?").bind(normalizeHandle(rawHandle)).run();
}

interface SigningKeyMaterial {
  kid: string;
  privateKey: CryptoKey | Uint8Array;
  publicJwk: JWK;
}

let cachedSigningKey: { cacheKey: string; material: SigningKeyMaterial } | null = null;

export async function getOrCreateSigningKey(db: D1Database, cfg: Config): Promise<SigningKeyMaterial> {
  const cacheKey = cfg.oauthSigningJwk ?? cfg.publicUrl;

  if (cfg.oauthSigningJwk) {
    if (cachedSigningKey && cachedSigningKey.cacheKey.startsWith(`${cacheKey}:`)) return cachedSigningKey.material;
    const priv = JSON.parse(cfg.oauthSigningJwk) as JWK;
    const kid = priv.kid ?? "threadpacket-builtin-1";
    const privateKey = await importJWK({ ...priv, alg: "ES256" }, "ES256");
    const { d: _d, ...pub } = priv;
    const publicJwk: JWK = { ...pub, kid, alg: "ES256", use: "sig" };
    const material = { kid, privateKey, publicJwk };
    cachedSigningKey = { cacheKey: `${cacheKey}:${kid}`, material };
    return material;
  }

  let row = await db
    .prepare("SELECT kid, private_jwk, public_jwk FROM oauth_keys ORDER BY created_at DESC, kid DESC LIMIT 1")
    .first<{ kid: string; private_jwk: string; public_jwk: string }>();

  if (!row) {
    const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
    const kid = `threadpacket-${(await sha256Hex(crypto.getRandomValues(new Uint8Array(8)))).slice(0, 12)}`;
    const privJwk: JWK = { ...(await exportJWK(privateKey)), kid, alg: "ES256", use: "sig" };
    const pubJwk: JWK = { ...(await exportJWK(publicKey)), kid, alg: "ES256", use: "sig" };
    await db
      .prepare("INSERT OR IGNORE INTO oauth_keys (kid, private_jwk, public_jwk, created_at) VALUES (?, ?, ?, ?)")
      .bind(kid, JSON.stringify(privJwk), JSON.stringify(pubJwk), nowIso())
      .run();
    // Two isolates may both create a key; every isolate then uses the newest one.
    row = await db
      .prepare("SELECT kid, private_jwk, public_jwk FROM oauth_keys ORDER BY created_at DESC, kid DESC LIMIT 1")
      .first<{ kid: string; private_jwk: string; public_jwk: string }>();
  }

  if (!row) throw new Error("failed to initialize OAuth signing key");
  // A new key (rotation) changes the kid; the isolate notices it on the next token it issues.
  if (cachedSigningKey && cachedSigningKey.cacheKey === `${cacheKey}:${row.kid}`) return cachedSigningKey.material;
  const privJwk = JSON.parse(row.private_jwk) as JWK;
  const publicJwk = JSON.parse(row.public_jwk) as JWK;
  const privateKey = await importJWK(privJwk, "ES256");
  const material = { kid: row.kid, privateKey, publicJwk };
  cachedSigningKey = { cacheKey: `${cacheKey}:${row.kid}`, material };
  return material;
}

/**
 * Rotates the server's OAuth signing key: a new ES256 key becomes the signing key, older public keys stay in the
 * JWKS until their tokens expire. Refused when a fixed OAUTH_SIGNING_JWK is configured: replace that secret instead.
 */
export async function rotateSigningKey(db: D1Database, cfg: Config): Promise<{ rotated: boolean; kid?: string; reason?: string }> {
  if (cfg.oauthSigningJwk) return { rotated: false, reason: "this server signs with a fixed OAUTH_SIGNING_JWK; replace that secret and redeploy" };
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const kid = `threadpacket-${(await sha256Hex(crypto.getRandomValues(new Uint8Array(8)))).slice(0, 12)}`;
  const privJwk: JWK = { ...(await exportJWK(privateKey)), kid, alg: "ES256", use: "sig" };
  const pubJwk: JWK = { ...(await exportJWK(publicKey)), kid, alg: "ES256", use: "sig" };
  await db
    .prepare("INSERT INTO oauth_keys (kid, private_jwk, public_jwk, created_at) VALUES (?, ?, ?, ?)")
    .bind(kid, JSON.stringify(privJwk), JSON.stringify(pubJwk), nowIso())
    .run();
  cachedSigningKey = null;
  return { rotated: true, kid };
}

export async function builtinJwks(db: D1Database, cfg: Config): Promise<{ keys: JWK[] }> {
  const current = await getOrCreateSigningKey(db, cfg);
  if (cfg.oauthSigningJwk) return { keys: [current.publicJwk] };
  // Keep recently retired keys published: access tokens live an hour, so old keys are dropped only by time.
  const { results } = await db
    .prepare("SELECT public_jwk FROM oauth_keys WHERE created_at > ? ORDER BY created_at DESC LIMIT 10")
    .bind(new Date(Date.now() - 2 * 3_600_000).toISOString())
    .all<{ public_jwk: string }>();
  const keys = results.map((r) => JSON.parse(r.public_jwk) as JWK);
  if (!keys.some((k) => k.kid === current.kid)) keys.unshift(current.publicJwk);
  return { keys };
}

export function authorizationServerMetadata(cfg: Config): Record<string, unknown> {
  const base = cfg.publicUrl;
  return {
    issuer: base,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    jwks_uri: `${base}/.well-known/jwks.json`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    authorization_response_iss_parameter_supported: true,
    // An https client_id names the client's own metadata document (src/auth/clients.ts).
    client_id_metadata_document_supported: true,
    scopes_supported: SCOPES,
  };
}

/** Where an address points, without its path or query: enough to tell which app or site it is. */
function placeOf(raw: unknown): string {
  if (typeof raw !== "string") return typeof raw;
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}`.slice(0, 120);
  } catch {
    return "not_a_url";
  }
}

/**
 * Dynamic client registration (RFC 7591). The service-wide cap counts registrations in the last hour; the
 * per-address cap lives in dcr_limits and exists because the service-wide cap alone let one address exhaust it.
 * The redirect allowlist keeps a stranger from pointing a client at their own https site: loopback, the hosted
 * assistants, and whatever DCR_REDIRECT_ALLOWLIST names. A refused registration is recorded with the client's
 * name and the reason; a refused address only by its scheme and host.
 */
export async function registerOAuthClient(
  db: D1Database,
  body: Record<string, unknown> | null,
  opts: { perHour?: number; perIpPerHour?: number; ip?: string | null; redirectAllowlist?: readonly string[] } = {},
): Promise<{ status: number; body: Record<string, unknown>; retryAfter?: number }> {
  const { perHour = 0, perIpPerHour = 0, ip = null, redirectAllowlist = [] } = opts;
  const name = body && typeof body.client_name === "string" ? body.client_name.slice(0, 120) : null;
  const refuse = async (outcome: string, status: number, answer: Record<string, unknown>, detail: Record<string, unknown> | null = null) => {
    await recordEvent(db, { kind: "register", name, outcome, detail }, { unauthenticated: true });
    return { status, body: answer };
  };
  const limited = async (retryAfter: number) => {
    await recordEvent(db, { kind: "register", name, outcome: "rate_limited" }, { unauthenticated: true });
    return { status: 429, retryAfter, body: { error: "rate_limited", error_description: "Too many assistants registered in the last hour. Try again later." } };
  };
  const notArray = { error: "invalid_redirect_uri", error_description: "redirect_uris must be a non-empty array" };
  if (!body || !Array.isArray(body.redirect_uris) || body.redirect_uris.length === 0) return refuse("redirect_uris_missing", 400, notArray);
  if (body.redirect_uris.length > 10) return refuse("redirect_uris_too_many", 400, notArray);
  const uris: string[] = [];
  for (const item of body.redirect_uris) {
    if (typeof item !== "string" || !isAllowedRedirectUri(item)) {
      return refuse(
        "redirect_uri_not_allowed",
        400,
        { error: "invalid_redirect_uri", error_description: "redirect_uris must use https, http on localhost, or an app's own scheme (not javascript:, data:, file: and the like)" },
        { redirect: placeOf(item) },
      );
    }
    if (!dynamicRedirectAllowed(item, redirectAllowlist)) {
      return refuse(
        "redirect_uri_not_allowlisted",
        400,
        { error: "invalid_redirect_uri", error_description: "that https callback host is not one this server accepts for a new client; use a localhost callback or ask the server's operator to list the host" },
        { redirect: placeOf(item) },
      );
    }
    uris.push(item);
  }
  if (perHour > 0) {
    const since = new Date(Date.now() - 3_600_000).toISOString();
    const n = (await db.prepare("SELECT COUNT(*) AS n FROM oauth_clients WHERE created_at > ?").bind(since).first<{ n: number }>())?.n ?? 0;
    if (n >= perHour) return limited(600);
  }
  if (perIpPerHour > 0 && ip) {
    const hourStart = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    const bucket = `ip:${await sha256Hex(ip)}:${hourStart}`;
    const retryAfter = Math.max(1, Math.ceil((hourStart + 3_600_000 - Date.now()) / 1000));
    await db.prepare("DELETE FROM dcr_limits WHERE expires_at < ?").bind(nowIso()).run();
    const row = await db.prepare("SELECT attempts FROM dcr_limits WHERE bucket = ?").bind(bucket).first<{ attempts: number }>();
    if ((row?.attempts ?? 0) >= perIpPerHour) return limited(retryAfter);
    await db
      .prepare(
        `INSERT INTO dcr_limits (bucket, attempts, expires_at) VALUES (?, 1, ?)
         ON CONFLICT(bucket) DO UPDATE SET attempts = attempts + 1`,
      )
      .bind(bucket, new Date(hourStart + 3_600_000).toISOString())
      .run();
  }
  const clientId = `client_${newTicketToken().slice(0, 24)}`;
  const clientName = typeof body.client_name === "string" ? body.client_name.slice(0, 120) : "MCP Client";
  const now = nowIso();
  await db
    .prepare("INSERT INTO oauth_clients (client_id, redirect_uris, client_name, created_at) VALUES (?, ?, ?, ?)")
    .bind(clientId, JSON.stringify(uris), clientName, now)
    .run();
  return {
    status: 201,
    body: {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      client_id_issued_at: Math.floor(Date.now() / 1000),
    },
  };
}

export interface AuthorizeParams {
  client_id: string;
  redirect_uri: string;
  response_type: string;
  code_challenge: string;
  code_challenge_method: string;
  state: string;
  scope: string;
}

export function parseAuthorizeParams(input: URLSearchParams | Record<string, string>): AuthorizeParams {
  const get = (k: string) => (input instanceof URLSearchParams ? (input.get(k) ?? "") : (input[k] ?? "")).trim();
  return {
    client_id: get("client_id"),
    redirect_uri: get("redirect_uri"),
    response_type: get("response_type") || "code",
    code_challenge: get("code_challenge"),
    code_challenge_method: get("code_challenge_method") || "S256",
    state: get("state"),
    scope: get("scope") || "threadpacket offline_access",
  };
}

/** Why a known client's sign-in request cannot go on: this server signs in only with a code and PKCE S256. */
export type RequestProblem = "bad_response_type" | "missing_pkce" | "pkce_not_s256";

export function requestProblem(params: AuthorizeParams): RequestProblem | null {
  if (params.response_type !== "code") return "bad_response_type";
  if (!params.code_challenge) return "missing_pkce";
  if (params.code_challenge_method !== "S256") return "pkce_not_s256";
  return null;
}

/** What the "Create a team" form on the sign-in page sent back: an error and the values to keep. */
export interface CreateTeamForm {
  error?: string;
  team?: string;
  handle?: string;
}

/** How the sign-in page is drawn. */
export interface AuthorizePageOptions {
  /** A refused sign-in, shown in the sign-in form. */
  error?: string;
  create?: CreateTeamForm;
  /** The username to keep in the sign-in form. */
  handle?: string;
  nonce?: string;
  /** Which form comes first when the hosted service offers "Create a team". Sign-in, unless said otherwise. */
  first?: "sign_in" | "create_team";
  /** The signed-in browser's CSRF value, echoed in the sign-in form. Empty for a browser that is not signed in. */
  csrf?: string;
}

const AUTHORIZE_KEYS = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "scope"] as const;
const hiddenParams = (params: AuthorizeParams): string => AUTHORIZE_KEYS.map((k) => `<input type="hidden" name="${k}" value="${esc(params[k])}">`).join("");

/** The sign-in an assistant opens: the site's own header and two columns, as on /login and /join. */
function authorizeDocument(intro: string, stack: string, nonce = "", script = TEAM_CHECK_SCRIPT): string {
  return document(
    "Sign in",
    `${flowHeader("/connect", "Assistant setup", true)}
<main class="flow-wrap" id="main">
  <div class="flow-grid">
    <section class="flow-intro">${intro}</section>
    <div class="flow-stack">${stack}</div>
  </div>
</main>`,
    nonce ? { nonce, script, style: AVAIL_CSS } : undefined,
    "Threadpacket",
  );
}

/**
 * A known client's request that this server cannot complete: what is wrong, and a link that takes the standard
 * error response (RFC 6749 §4.1.2.1, RFC 7636 §4.4.1) back to the client's own redirect address.
 */
function requestProblemPage(cfg: Config, params: AuthorizeParams, client: KnownClient, problem: RequestProblem): string {
  const name = esc(client.name);
  const [error, description, why] =
    problem === "bad_response_type"
      ? ["unsupported_response_type", "response_type must be code", `It asked for <code>response_type=${esc(params.response_type)}</code>. Threadpacket signs assistants in with <code>response_type=code</code> only.`]
      : problem === "missing_pkce"
        ? ["invalid_request", "code_challenge required (PKCE S256)", "It sent no PKCE code challenge. Threadpacket requires PKCE with S256, which makes a sign-in code useless to anyone who intercepts it."]
        : ["invalid_request", "code_challenge_method must be S256", `It sent a PKCE code challenge with the method <code>${esc(params.code_challenge_method)}</code>. Threadpacket accepts S256 only.`];
  const back = new URL(params.redirect_uri);
  back.searchParams.set("error", error);
  back.searchParams.set("error_description", description);
  if (params.state) back.searchParams.set("state", params.state);
  back.searchParams.set("iss", cfg.issuer);
  return authorizeDocument(
    `<span class="kicker">Assistant sign-in</span><h1>${name} can't sign in here.</h1><p>${why}</p>`,
    `<div class="flow-panel"><div class="flash" role="alert">This sign-in request can't be completed.</div><p>Tell the makers of ${name}, or connect Threadpacket from another assistant.</p><a class="btn primary" href="/connect">Assistant setup</a><a class="btn" href="${esc(back.toString())}">Back to ${name}</a></div>`,
  );
}

/**
 * The sign-in and consent page. `client` is the known client whose redirect URI matches, or null: then there is
 * no form, because a code for an unknown client would go wherever the link says. A known client's request
 * without a code response type and PKCE S256 gets no form either: it could never finish.
 *
 * Username and access code: no team, because the code says which account it is. On the hosted service a new
 * person creates their account here (the team name is optional) and continues, without a separate sign-up page.
 */
export function builtinAuthorizePage(cfg: Config, params: AuthorizeParams, client: KnownClient | null, opts: AuthorizePageOptions = {}): string {
  const { error: errorMsg, create = {}, handle = "", nonce = "", csrf = "" } = opts;
  const hasOAuth = Boolean(params.client_id || params.redirect_uri);
  let returnsTo = "";
  try {
    const r = new URL(params.redirect_uri);
    // A desktop app's own scheme says more than its host: cursor://anysphere.cursor-mcp.
    returnsTo = r.protocol === "https:" || r.protocol === "http:" ? r.host : `${r.protocol}//${r.host}`;
  } catch {
    returnsTo = "";
  }
  const control = cfg.mode === "control";
  // While sign-up is paused (THREADPACKET_SIGNUPS=closed) the page is sign-in only.
  const offerTeams = control && cfg.signupsOpen;
  // Without the Create a team panel, its answer (sign-up paused) shows above the sign-in form.
  const shownError = errorMsg ?? (offerTeams ? undefined : create.error);
  const kicker = `<span class="kicker">Assistant sign-in</span>`;
  if (!hasOAuth || !client) {
    return authorizeDocument(
      `${kicker}<h1>Start from your assistant.</h1><p>${!hasOAuth ? "Your assistant opens this page when you add Threadpacket to it." : "This sign-in link did not come from an assistant registered with this server."}</p>`,
      `<div class="flow-panel">${hasOAuth ? `<div class="flash" role="alert">Start the connection again from your assistant.</div>` : ""}<p>Choose your assistant on the setup page, add Threadpacket, then sign in here when it asks.</p><a class="btn primary" href="/connect">Assistant setup</a></div>`,
    );
  }
  const problem = requestProblem(params);
  if (problem) return requestProblemPage(cfg, params, client, problem);
  const name = esc(client.name);
  const registeredAt = client.createdAt ? Date.parse(client.createdAt) : NaN;
  const ageMs = Number.isFinite(registeredAt) ? Math.max(0, Date.now() - registeredAt) : NaN;
  const age = !Number.isFinite(ageMs)
    ? "an unknown time"
    : ageMs < 3_600_000
      ? `${Math.max(1, Math.floor(ageMs / 60_000))} minutes`
      : ageMs < 172_800_000
        ? `${Math.floor(ageMs / 3_600_000)} hours`
        : `${Math.floor(ageMs / 86_400_000)} days`;
  const intro = `${kicker}<h1>Sign in to connect ${name}.</h1><p><strong>${name}</strong>${client.publisher ? ` <span title="who publishes this assistant's sign-in details">(${esc(client.publisher)})</span>` : ""} asks to use Threadpacket as you. After you sign in it returns to <code>${esc(returnsTo)}</code>.</p><p class="flow-note">The name <strong>${name}</strong> is self-declared by the client. This server first saw it ${age} ago. Your sign-in code goes only to <code>${esc(returnsTo)}</code>.</p><p class="flow-note">Use the same username and access code in each of your assistants.</p>`;
  // "Create a team" first (and its button the primary one) where the page says so: for someone new.
  const createFirst = offerTeams && opts.first === "create_team";
  const focus = create.error ? "create" : handle ? "code" : createFirst ? "create" : "handle";
  const autofocus = (field: typeof focus) => (focus === field ? " autofocus" : "");
  const signIn = `<form method="post" action="/authorize" class="flow-panel">
      ${hiddenParams(params)}
      ${csrf ? `<input type="hidden" name="csrf" value="${esc(csrf)}">` : ""}
      ${shownError ? `<div class="flash" role="alert">${esc(shownError)}</div>` : ""}
      <div><label class="lbl" for="handle">Username</label><input id="handle" name="handle" class="field" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" required maxlength="63" value="${esc(handle)}"${autofocus("handle")}></div>
      <div><label class="lbl" for="access_code">Access code</label><input id="access_code" name="access_code" class="field" type="password" autocomplete="current-password" required${autofocus("code")}></div>
      <button type="submit" class="btn${createFirst ? "" : " primary"}">Sign in and allow</button>
      <p class="flow-note">${offerTeams ? `Your access code comes from creating a team or from the invitation you got.${createFirst ? "" : ` New to Threadpacket? <a href="#new-team">Create a team</a>.`}` : control ? "Your access code comes from creating your team or from the invitation you got." : "Your access code comes from the person who runs this Threadpacket server."}</p>
    </form>`;
  // The hosted service: a new person creates their team here and continues with the same request.
  const newTeam = offerTeams
    ? `<section class="flow-panel" id="new-team" aria-labelledby="new-team-title">
      <div><h2 id="new-team-title">New to Threadpacket?</h2><p class="flow-note">No email or phone number. Pick a username and get an access code.</p></div>
      ${create.error ? `<div class="flash" role="alert">${esc(create.error)}</div>` : ""}
      <form method="post" action="/authorize" class="flow-stack" data-team-check>
        ${hiddenParams(params)}
        <input type="hidden" name="action" value="create_team">
        <div><label class="lbl" for="new-team-handle">Your name</label><input id="new-team-handle" name="handle" class="field" type="text" autocapitalize="none" spellcheck="false" required minlength="3" maxlength="63" pattern="${NEW_HANDLE_PATTERN}" title="${NEW_HANDLE_RULE}" placeholder="joe" value="${esc(create.handle ?? "")}"${autofocus("create")} ${NOT_A_SIGN_IN}><p class="field-help">Your username: you sign in with it and your access code.</p><p class="field-help" data-avail="handle" aria-live="polite"></p></div>
        <div><label class="lbl" for="new-team-name">Team or family name <span class="muted">(optional)</span></label><input id="new-team-name" name="team" class="field" type="text" autocapitalize="none" spellcheck="false" maxlength="32" pattern="${TEAM_NAME_PATTERN}" title="${TEAM_NAME_RULE}" placeholder="smiths" value="${esc(create.team ?? "")}" ${NOT_A_SIGN_IN}><p class="field-help" data-avail="team" data-help="Leave it empty to use your username." aria-live="polite">Leave it empty to use your username.</p></div>
        <button type="submit" class="btn${createFirst ? " primary" : ""}">Create team and continue</button>
      </form>
      ${createFirst ? `<div class="flow-switch"><span>Already have an access code?</span><a class="u" href="#handle">Sign in ↓</a></div>` : ""}
      <p class="flow-note">Free. <a href="/privacy" target="_blank" rel="noopener">Privacy</a></p>
    </section>`
    : "";
  return authorizeDocument(intro, createFirst ? newTeam + signIn : signIn + newTeam, control ? nonce : "");
}

/**
 * After "Create a team" on the sign-in page: the new access code, shown once, and a button that signs in with it
 * and returns to the assistant (the same POST as the sign-in form).
 */
export function teamCreatedAuthorizePage(cfg: Config, params: AuthorizeParams, client: KnownClient, team: string, handle: string, code: string, nonce: string): string {
  return authorizeDocument(
    `<div class="flow-complete">✓ Team ${esc(team)} is ready</div><h1>Save your<br>sign-in details.</h1><p>Your username and access code sign you in on any computer and in any assistant. The code is shown only once: save it in your password manager or notes.</p>`,
    `<section class="flow-panel">
      <dl class="credential-meta"><div><dt>Username</dt><dd>${esc(handle)}</dd></div><div><dt>Team</dt><dd>${esc(team)}</dd></div></dl>
      <div><span class="lbl small muted">Your access code</span><div class="secret" aria-label="access code">${esc(code)}</div><button type="button" class="btn" data-copy="${esc(signInDetails(cfg.publicUrl, handle, code))}">Copy sign-in details</button><p id="copy-status" class="sr-only" role="status"></p></div>
      <form method="post" action="/authorize">
        ${hiddenParams(params)}
        <input type="hidden" name="handle" value="${esc(handle)}">
        <input type="hidden" name="access_code" value="${esc(code)}">
        <button type="submit" class="btn primary">I saved it. Continue to ${esc(client.name)}</button>
      </form>
      <p class="flow-note">Next, invite the others: ask your assistant “invite anna to Threadpacket”.</p>
    </section>`,
    nonce,
    COPY_SCRIPT,
  );
}

/** The sign-in form's answer: a redirect to the assistant with a code, or the page again. The identity on success. */
export async function handleAuthorizeSubmission(db: D1Database, cfg: Config, form: Record<string, string>): Promise<{ response: Response; identity: string | null }> {
  const params = parseAuthorizeParams(form);
  const checked = await checkClient(db, params.client_id, params.redirect_uri);
  const client = checked.client;
  const problem = checked.problem ?? requestProblem(params);
  const nonce = problem ? "" : authorizeNonce(cfg, client);
  const page = (body: string, status: number) => ({ response: new Response(body, { status, headers: authorizeHeaders(nonce) }), identity: null });

  // A request that can never finish gets the page that says why, not the sign-in form again.
  if (problem) {
    await recordEvent(db, { kind: "sign_in", client_id: params.client_id || null, outcome: problem }, { unauthenticated: true });
    return page(builtinAuthorizePage(cfg, params, client), 400);
  }

  const attempt = await signInWithLockout(db, form.handle ?? "", form.access_code ?? "");
  if (attempt.state.locked) {
    await recordEvent(db, { kind: "sign_in", subject: refusedSubject(cfg, form.handle), client_id: params.client_id, outcome: "locked" }, { unauthenticated: true });
    const shown = { error: "Too many wrong codes for that username. Try again later.", handle: (form.handle ?? "").slice(0, 63), nonce, csrf: form.csrf ?? "" };
    return {
      response: new Response(builtinAuthorizePage(cfg, params, client, shown), {
        status: 429,
        headers: { ...authorizeHeaders(nonce), "retry-after": String(attempt.state.retryAfter) },
      }),
      identity: null,
    };
  }
  const handle = attempt.identity;
  if (!handle) {
    await recordEvent(db, { kind: "sign_in", subject: refusedSubject(cfg, form.handle), client_id: params.client_id, outcome: "bad_code" }, { unauthenticated: true });
    const shown = { error: "That username and access code do not match.", handle: (form.handle ?? "").slice(0, 63), nonce, csrf: form.csrf ?? "" };
    return page(builtinAuthorizePage(cfg, params, client, shown), 401);
  }
  await recordEvent(db, { kind: "sign_in", subject: handle, client_id: params.client_id, outcome: "ok" });

  const rawCode = `hc_${newTicketToken()}`;
  const codeHash = await sha256Hex(rawCode);
  const expiresAt = plusMs(10 * 60_000);
  await db
    .prepare(
      `INSERT INTO oauth_codes (code_hash, client_id, subject, redirect_uri, code_challenge, scope, expires_at, used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
    .bind(codeHash, params.client_id, handle, params.redirect_uri, params.code_challenge, params.scope, expiresAt)
    .run();

  const target = new URL(params.redirect_uri);
  target.searchParams.set("code", rawCode);
  if (params.state) target.searchParams.set("state", params.state);
  target.searchParams.set("iss", cfg.issuer);
  return { response: Response.redirect(target.toString(), 302), identity: handle };
}

async function isMember(db: D1Database, handle: string): Promise<boolean> {
  return (await db.prepare("SELECT 1 AS ok FROM members WHERE handle = ?").bind(handle).first()) !== null;
}

async function pkceChallengeS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

export async function handleTokenExchange(
  db: D1Database,
  cfg: Config,
  form: Record<string, string>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const grantType = (form.grant_type ?? "").trim();
  const { kid, privateKey } = await getOrCreateSigningKey(db, cfg);
  const nowSec = Math.floor(Date.now() / 1000);
  const expiresIn = 3600;
  // A refused exchange: no subject, because the console counts token events with one as an assistant in use.
  const refuse = async (outcome: string, clientId: string | null, error: string, description: string) => {
    await recordEvent(db, { kind: "token", name: grantType || null, client_id: clientId || null, outcome }, { unauthenticated: true });
    return { status: 400, body: { error, error_description: description } };
  };

  const issueTokens = async (subject: string, clientId: string, scope: string, familyId: string) => {
    await recordEvent(db, { kind: "token", name: grantType, subject, client_id: clientId, outcome: "ok" });
    await markClientUsed(db, clientId);
    const accessToken = await new SignJWT({ client_id: clientId, scope })
      .setProtectedHeader({ alg: "ES256", kid, typ: "at+jwt" })
      .setIssuer(cfg.issuer)
      .setAudience(cfg.mcpResource)
      .setSubject(subject)
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + expiresIn)
      .sign(privateKey);

    const rawRefresh = `hr_${newTicketToken()}`;
    const refreshHash = await sha256Hex(rawRefresh);
    await db
      .prepare(
        `INSERT INTO oauth_refresh_tokens (token_hash, client_id, subject, scope, expires_at, revoked_at, family_id)
         VALUES (?, ?, ?, ?, ?, NULL, ?)`,
      )
      .bind(refreshHash, clientId, subject, scope, plusMs(30 * 86_400_000), familyId)
      .run();

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: expiresIn,
      refresh_token: rawRefresh,
      scope,
    };
  };

  if (grantType === "authorization_code") {
    const code = (form.code ?? "").trim();
    const verifier = (form.code_verifier ?? "").trim();
    const clientId = (form.client_id ?? "").trim();
    const redirectUri = (form.redirect_uri ?? "").trim();
    if (!code || !verifier) return refuse("invalid_request", clientId, "invalid_request", "code and code_verifier are required");
    const codeHash = await sha256Hex(code);
    const row = await db
      .prepare("SELECT * FROM oauth_codes WHERE code_hash = ?")
      .bind(codeHash)
      .first<{
        code_hash: string;
        client_id: string;
        subject: string;
        redirect_uri: string;
        code_challenge: string;
        scope: string;
        expires_at: string;
        used_at: string | null;
      }>();
    const unusable = !row ? "code_unknown" : row.used_at ? "code_used" : row.expires_at <= nowIso() ? "code_expired" : null;
    if (!row || unusable) {
      return refuse(unusable ?? "code_unknown", clientId || row?.client_id || null, "invalid_grant", "authorization code is invalid, expired, or already used");
    }
    const used = await db
      .prepare("UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL")
      .bind(nowIso(), codeHash)
      .run();
    if ((used.meta.changes ?? 0) !== 1) return refuse("code_used", row.client_id, "invalid_grant", "authorization code already used");
    if (clientId && clientId !== row.client_id) return refuse("client_mismatch", clientId, "invalid_grant", "client_id mismatch");
    if (redirectUri && redirectUri !== row.redirect_uri) return refuse("redirect_mismatch", row.client_id, "invalid_grant", "redirect_uri mismatch");
    const computedChallenge = await pkceChallengeS256(verifier);
    if (!constantTimeEqual(computedChallenge, row.code_challenge)) return refuse("pkce_mismatch", row.client_id, "invalid_grant", "PKCE code_verifier check failed");
    if (!(await isMember(db, row.subject))) return refuse("member_removed", row.client_id, "invalid_grant", "this member was removed");
    return { status: 200, body: await issueTokens(row.subject, row.client_id, row.scope, `fam_${newTicketToken()}`) };
  }

  if (grantType === "refresh_token") {
    const rawRefresh = (form.refresh_token ?? "").trim();
    const clientId = (form.client_id ?? "").trim();
    if (!rawRefresh) return refuse("invalid_request", clientId, "invalid_request", "refresh_token is required");
    const refreshHash = await sha256Hex(rawRefresh);
    const row = await db
      .prepare("SELECT * FROM oauth_refresh_tokens WHERE token_hash = ?")
      .bind(refreshHash)
      .first<{
        token_hash: string;
        client_id: string;
        subject: string;
        scope: string;
        expires_at: string;
        revoked_at: string | null;
        family_id: string | null;
      }>();
    const unusable = !row ? "refresh_unknown" : row.revoked_at ? "refresh_revoked" : row.expires_at <= nowIso() ? "refresh_expired" : null;
    if (!row || unusable) {
      // Presenting a rotated or revoked refresh token is the signature of a copied token: revoke the whole
      // family and invalidate every access token this member already holds.
      if (row?.revoked_at) {
        const family = row.family_id ?? row.token_hash;
        const now = nowIso();
        await db.prepare("UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL").bind(now, family).run();
        await db.prepare("UPDATE members SET tokens_valid_after = ? WHERE handle = ?").bind(now, row.subject).run();
        return refuse("refresh_reuse", row.client_id, "invalid_grant", "refresh token was already used; every session for this member has been signed out");
      }
      return refuse(unusable ?? "refresh_unknown", clientId || row?.client_id || null, "invalid_grant", "refresh_token is invalid or expired");
    }
    if (clientId && clientId !== row.client_id) return refuse("client_mismatch", clientId, "invalid_grant", "client_id mismatch");
    const revoked = await db
      .prepare("UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
      .bind(nowIso(), refreshHash)
      .run();
    if ((revoked.meta.changes ?? 0) !== 1) return refuse("refresh_revoked", row.client_id, "invalid_grant", "refresh_token already rotated");
    if (!(await isMember(db, row.subject))) return refuse("member_removed", row.client_id, "invalid_grant", "this member was removed");
    return { status: 200, body: await issueTokens(row.subject, row.client_id, row.scope, row.family_id ?? `fam_${row.token_hash}`) };
  }

  return refuse("unsupported_grant_type", (form.client_id ?? "").trim(), "unsupported_grant_type", "supported grant_types: authorization_code, refresh_token");
}
