export interface Env {
  DB: D1Database;
  /** Files. One of the two is bound: a KV namespace (the default of a self-hosted install) or an R2 bucket. */
  FILES?: KVNamespace;
  BLOBS?: R2Bucket;
  /** Which file store to use: "kv" (default) or "r2". Unset: R2 when a bucket is bound, otherwise KV. */
  FILE_STORE?: string;
  /** Public origin, without a trailing slash. Empty: the origin of the request. */
  PUBLIC_URL?: string;
  /** Optional ES256 private JWK (JSON) that signs access tokens. Empty: a key generated once and kept in D1. */
  OAUTH_SIGNING_JWK?: string;
  THREADPACKET_ENV?: string;
  /** Local development only (THREADPACKET_ENV=dev): JSON object { "<token>": "<subject>" }. */
  DEV_TOKENS?: string;
  /**
   * A secret the deployer chooses. While no member is an admin, /console/setup accepts it once to create the first
   * admin; one shorter than 12 characters only while the server has no members. The Deploy to Cloudflare button asks
   * for it because of .dev.vars.example.
   */
  THREADPACKET_SETUP_CODE?: string;
  MAX_ATTACHMENT_BYTES?: string;
  /** Files one account may hold outside packets at once. Default 10; tests raise it. */
  MAX_UNSENT_FILES?: string;
  IMPORT_HOST_ALLOWLIST?: string;
  /** Bytes one account may keep live (unsent, or in a packet that has not expired); 0 = no cap. Default 200 MiB. */
  ACCOUNT_STORAGE_BYTES?: string;
  /**
   * "off" disables every console/admin page: no /console, no admin actions. The packet pages and the member's own
   * Packets page remain. Default: on.
   */
  CONSOLE_ADMIN?: string;
  /**
   * Comma-separated https hosts dynamic client registration may return to, besides loopback and the hosted
   * assistants observed in the wild (claude.ai, chatgpt.com). Empty: only those defaults.
   */
  DCR_REDIRECT_ALLOWLIST?: string;
  /** Registrations one address may make in an hour. Empty: 60 (private) or 100 (control), in step with the service-wide cap. */
  DCR_PER_IP_PER_HOUR?: string;
  /** JSON map of member handle -> allowed MCP tool names. Empty: the built-in policy (fleet-bridge restricted). */
  MCP_TOOL_ALLOWLIST?: string;
  /** The git commit this build was deployed from, reported by /healthz next to the Worker version id. */
  GIT_COMMIT_SHA?: string;
  /**
   * "control" only on the hosted service (threadpacket.com): the homepage, /join, a console per team, the
   * operator's tracking dashboard. Anything else: a private install, which serves its console and
   * Connect page and sends "/" to /connect.
   */
  THREADPACKET_MODE?: string;
  /** "off" turns off the daily update check (src/update-check.ts). Anything else: on. */
  THREADPACKET_UPDATE_CHECK?: string;
  /** Where the update check asks. Empty: the project's hosted instance. */
  UPDATE_CHECK_URL?: string;
  /** "1" only on the project's hosted instance: it records the checks it receives and answers with its version. */
  UPDATE_CHECK_RECEIVER?: string;
  /**
   * The hosted service only: the token OpenAI's plugin portal shows for domain verification, served as plain text
   * at /.well-known/openai-apps-challenge. Unset: that path answers 404.
   */
  OPENAI_APPS_CHALLENGE?: string;
  /** The hosted service only: "closed" pauses sign-up (/join and Create a team). Existing teams are not affected. */
  THREADPACKET_SIGNUPS?: string;
  /**
   * The hosted service only (wrangler.hosted.jsonc "ratelimits"): Cloudflare's rate limiter, keyed by the signed-in
   * person, on /mcp and /v1. Unbound: no per-person limit.
   */
  MEMBER_LIMITER?: RateLimit;
  ASSETS?: Fetcher;
  /** The deployed version (wrangler.jsonc version_metadata), shown on the console's Ops page. */
  CF_VERSION_METADATA?: WorkerVersionMetadata;
}

/** Scopes this server offers. A token's scope is informational: every signed-in member may use every tool. */
export const SCOPES = ["threadpacket", "offline_access"];

export type Mode = "private" | "control";
/** Where a private install's pages point for "what is Threadpacket". */
export const CONTROL_CENTER_URL = "https://threadpacket.com";

/** How long a packet lives by default on a private install. */
export const PRIVATE_DEFAULT_EXPIRY_HOURS = 24 * 30;
export const PRIVATE_MAX_EXPIRY_HOURS = 24 * 90;
/** On the hosted service: a week by default (time for the other person to get to it), a month at most. */
export const HOSTED_DEFAULT_EXPIRY_HOURS = 24 * 7;
export const HOSTED_MAX_EXPIRY_HOURS = 24 * 30;

export interface Config {
  mode: Mode;
  /** Members one tenant may have on the control center; 0 = no cap (private installs). */
  tenantMembersCap: number;
  /** Bytes of live files one team may hold (unsent, or in a packet that has not expired); 0 = no cap. */
  teamStorageBytes: number;
  /** Bytes the whole service may hold; above it new uploads are refused. 0 = no cap. */
  serviceStorageBytes: number;
  /** Teams one address may create in a day; 0 = no cap. */
  teamsPerIpPerDay: number;
  /** OAuth clients the whole service registers in an hour; 0 = no cap. */
  clientRegistrationsPerHour: number;
  /** OAuth clients one address registers in an hour; 0 = no cap. */
  clientRegistrationsPerIpPerHour: number;
  /** https hosts dynamic client registration may return to. Loopback and known hosted callbacks are always allowed. */
  dcrRedirectAllowlist: string[];
  /** Bytes one account may keep live (unsent, or in an unexpired packet); 0 = no cap. */
  accountStorageBytes: number;
  /** False when CONSOLE_ADMIN=off: no console or admin action is served. */
  consoleAdmin: boolean;
  /** Default lifetime of a packet sent by the fleet-bridge member. */
  fleetBridgeDefaultExpiryHours: number;
  /** The commit this build came from, for /healthz; null when the deployer did not set it. */
  deployedCommit: string | null;
  /** Raw MCP_TOOL_ALLOWLIST JSON, parsed per member in src/domain/policy.ts. */
  mcpToolAllowlist: string | undefined;
  /** False while THREADPACKET_SIGNUPS=closed: no new teams. */
  signupsOpen: boolean;
  publicUrl: string;
  /** The MCP endpoint, PUBLIC_URL + "/mcp": the audience of every access token. */
  mcpResource: string;
  /** This Worker is its own OAuth 2.1 authorization server: the issuer is PUBLIC_URL. */
  issuer: string;
  oauthSigningJwk: string | null;
  /** Dev bearer token -> subject. Empty unless THREADPACKET_ENV=dev and the request is to localhost. A Map, so no inherited property can match. */
  devTokens: Map<string, string>;
  maxAttachmentBytes: number;
  importHostAllowlist: string[];
  /** Attachments larger than this are not returned inline as image content. */
  maxInlineImageBytes: number;
  maxInlineTextChars: number;
  maxBriefChars: number;
  maxTitleChars: number;
  maxAttachmentsPerPacket: number;
  /** Files of one owner that are uploading or uploaded but in no packet. A new upload or import beyond it is refused. */
  maxUnsentFilesPerOwner: number;
  /** Cleanup works in batches of this many rows, at most this many batches per kind of row in one run. */
  cleanupBatch: number;
  cleanupRounds: number;
  defaultExpiryHours: number;
  maxExpiryHours: number;
  uploadTicketTtlMs: number;
  downloadTicketTtlMs: number;
  stagingTtlMs: number;
  unattachedReadyTtlMs: number;
  expiredPacketGraceMs: number;
}

const list = (s: string | undefined): string[] =>
  (s ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

/** Whether a request came to this computer: dev tokens work only there, even if THREADPACKET_ENV=dev were deployed. */
export function isLoopbackOrigin(origin: string): boolean {
  try {
    const { protocol, hostname } = new URL(origin);
    return (protocol === "http:" || protocol === "https:") && ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
  } catch {
    return false;
  }
}

export function configFrom(env: Env, requestOrigin = ""): Config {
  const publicUrl = (env.PUBLIC_URL?.trim() || requestOrigin).replace(/\/+$/, "");
  const mcpResource = `${publicUrl}/mcp`;
  const devTokens = new Map<string, string>();
  if (env.THREADPACKET_ENV === "dev" && env.DEV_TOKENS && isLoopbackOrigin(requestOrigin)) {
    try {
      const parsed: unknown = JSON.parse(env.DEV_TOKENS);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [token, subject] of Object.entries(parsed)) {
          if (token && typeof subject === "string" && subject) devTokens.set(token, subject);
        }
      }
    } catch {
      // Malformed DEV_TOKENS: no dev tokens.
    }
  }
  const hour = 3_600_000;
  const control = (env.THREADPACKET_MODE ?? "").trim().toLowerCase() === "control";
  const attachmentBound = Number(env.MAX_ATTACHMENT_BYTES) || 10 * 1024 * 1024;
  const accountBound = env.ACCOUNT_STORAGE_BYTES === undefined ? 200 * 1024 * 1024 : Number(env.ACCOUNT_STORAGE_BYTES) || 0;
  const perIpDefault = control ? 100 : 60;
  return {
    mode: control ? "control" : "private",
    tenantMembersCap: control ? 10 : 0,
    // The hosted service runs on Cloudflare's free allowances: R2 is free up to 10 GB.
    teamStorageBytes: control ? 256 * 1024 * 1024 : 0,
    serviceStorageBytes: control ? 8 * 1024 * 1024 * 1024 : 0,
    teamsPerIpPerDay: control ? 5 : 0,
    clientRegistrationsPerHour: control ? 1000 : 60,
    clientRegistrationsPerIpPerHour: env.DCR_PER_IP_PER_HOUR === undefined ? perIpDefault : Number(env.DCR_PER_IP_PER_HOUR) || 0,
    dcrRedirectAllowlist: list(env.DCR_REDIRECT_ALLOWLIST).map((h) => h.toLowerCase()),
    accountStorageBytes: accountBound,
    consoleAdmin: (env.CONSOLE_ADMIN ?? "").trim().toLowerCase() !== "off",
    fleetBridgeDefaultExpiryHours: 24 * 7,
    deployedCommit: env.GIT_COMMIT_SHA?.trim() || null,
    mcpToolAllowlist: env.MCP_TOOL_ALLOWLIST,
    signupsOpen: !(control && (env.THREADPACKET_SIGNUPS ?? "").trim().toLowerCase() === "closed"),
    publicUrl,
    mcpResource,
    issuer: publicUrl,
    oauthSigningJwk: env.OAUTH_SIGNING_JWK?.trim() || null,
    devTokens,
    maxAttachmentBytes: attachmentBound,
    importHostAllowlist: list(env.IMPORT_HOST_ALLOWLIST).map((h) => h.toLowerCase()),
    maxInlineImageBytes: 3 * 1024 * 1024,
    maxInlineTextChars: 100_000,
    maxBriefChars: 64_000,
    maxTitleChars: 200,
    maxAttachmentsPerPacket: 10,
    maxUnsentFilesPerOwner: env.MAX_UNSENT_FILES === undefined ? 10 : Number(env.MAX_UNSENT_FILES) || 0,
    cleanupBatch: 200,
    cleanupRounds: 5,
    // The hosted service keeps packets shorter than a private install: it stores everyone's files.
    defaultExpiryHours: control ? HOSTED_DEFAULT_EXPIRY_HOURS : PRIVATE_DEFAULT_EXPIRY_HOURS,
    maxExpiryHours: control ? HOSTED_MAX_EXPIRY_HOURS : PRIVATE_MAX_EXPIRY_HOURS,
    uploadTicketTtlMs: 15 * 60_000,
    downloadTicketTtlMs: 10 * 60_000,
    stagingTtlMs: 24 * hour,
    unattachedReadyTtlMs: 7 * 24 * hour,
    expiredPacketGraceMs: 7 * 24 * hour,
  };
}
