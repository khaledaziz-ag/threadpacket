import { describe, expect, it } from "vitest";
import { createExecutionContext, env } from "cloudflare:test";
import worker from "../src/index";
import { upsertMember } from "../src/auth/builtin";
import { assistants } from "../src/console/stats";
import { COOKIE } from "../src/console/session";
import { base64url } from "../src/domain/ids";
import { ORIGIN } from "./helpers";

/**
 * Sign-in requests that can never finish, and the activity record of every refused sign-in, sign-up, client
 * registration and token exchange: what the console shows when connecting an assistant goes wrong.
 */
const ctl = { ...env, THREADPACKET_MODE: "control" };
const uid = () => crypto.randomUUID().slice(0, 8);
const ip = () => `192.0.2.${Math.floor(Math.random() * 250) + 1}-${uid()}`;
const fetchAs = (e: typeof env, path: string, init: RequestInit = {}) =>
  worker.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }), e, createExecutionContext());
const post = (fields: Record<string, string>, headers: Record<string, string> = { origin: ORIGIN }): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": ip(), ...headers },
  body: new URLSearchParams(fields),
});
const json = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const REDIRECT = "https://chat.example.com/oauth/callback";

async function register(name: string, e: typeof env = ctl): Promise<string> {
  const res = await fetchAs(e, "/oauth/register", json({ client_name: name, redirect_uris: [REDIRECT] }));
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

async function oauthFor(client_id: string) {
  const verifier = `verifier-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const params = { client_id, redirect_uri: REDIRECT, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "s1", scope: "threadpacket" };
  return { verifier, params };
}

const withoutPkce = (params: Record<string, string>) => {
  const { code_challenge: _challenge, code_challenge_method: _method, ...rest } = params;
  return rest;
};

interface Recorded {
  kind: string;
  name: string | null;
  subject: string | null;
  client_id: string | null;
  outcome: string;
  detail: string | null;
}

/** What was recorded for this assistant, oldest first. */
const eventsOf = async (clientId: string) =>
  (await env.DB.prepare("SELECT kind, name, subject, client_id, outcome, detail FROM events WHERE client_id = ? ORDER BY id").bind(clientId).all<Recorded>()).results;
const lastId = async () => (await env.DB.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM events").first<{ id: number }>())!.id;
/** What was recorded of one kind after the event `id`, oldest first. */
const eventsSince = async (id: number, kind: string) =>
  (await env.DB.prepare("SELECT kind, name, subject, client_id, outcome, detail FROM events WHERE id > ? AND kind = ? ORDER BY id").bind(id, kind).all<Recorded>()).results;

/** The link back to the assistant on a page that refuses its request, as the browser reads it. */
const backLink = (html: string) => new URL(/<a class="btn" href="([^"]+)">Back to /.exec(html)![1]!.replaceAll("&amp;", "&"));

describe("a sign-in request that can never finish", () => {
  it("without PKCE: a page that says why, no form to fill in, and the standard error back to the assistant", async () => {
    const client_id = await register("Example Chat");
    const { params } = await oauthFor(client_id);
    const res = await fetchAs(ctl, `/authorize?${new URLSearchParams(withoutPkce(params))}`);
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("Example Chat can't sign in here.");
    expect(html).toContain("It sent no PKCE code challenge.");
    expect(html).not.toContain("<form");
    expect(html).not.toContain("<script");
    const back = backLink(html);
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(Object.fromEntries(back.searchParams)).toEqual({ error: "invalid_request", error_description: "code_challenge required (PKCE S256)", state: "s1", iss: ORIGIN });

    // The forms of an older page get the same answer: no team is created and no sign-in form comes back.
    const team = `fam-${uid()}`;
    const create = await fetchAs(ctl, "/authorize", post({ ...withoutPkce(params), action: "create_team", team, handle: "joe" }));
    expect(create.status).toBe(400);
    expect(await create.text()).not.toContain("<form");
    expect(await env.DB.prepare("SELECT 1 AS ok FROM tenants WHERE slug = ?").bind(team).first()).toBeNull();
    const signIn = await fetchAs(ctl, "/authorize", post({ ...withoutPkce(params), handle: "joe", access_code: "tp-whatever" }));
    expect(signIn.status).toBe(400);
    const signInHtml = await signIn.text();
    expect(signInHtml).not.toContain("<form");
    expect(signInHtml).not.toContain('value="joe"');

    expect((await eventsOf(client_id)).map((e) => [e.kind, e.name, e.subject, e.outcome])).toEqual([
      ["sign_in", "authorize", null, "missing_pkce"],
      ["sign_in", "create_team", null, "missing_pkce"],
      ["sign_in", null, null, "missing_pkce"],
    ]);
  });

  it("another response type or PKCE method: the same page, with the matching error", async () => {
    const client_id = await register("Example Chat");
    const { params } = await oauthFor(client_id);

    const implicit = await fetchAs(ctl, `/authorize?${new URLSearchParams({ ...params, response_type: "token" })}`);
    expect(implicit.status).toBe(400);
    const implicitHtml = await implicit.text();
    expect(implicitHtml).toContain("<code>response_type=token</code>");
    expect(backLink(implicitHtml).searchParams.get("error")).toBe("unsupported_response_type");

    const plain = await fetchAs(ctl, `/authorize?${new URLSearchParams({ ...params, code_challenge_method: "plain" })}`);
    expect(plain.status).toBe(400);
    const plainHtml = await plain.text();
    expect(plainHtml).toContain("<code>plain</code>");
    expect(Object.fromEntries(backLink(plainHtml).searchParams)).toMatchObject({ error: "invalid_request", error_description: "code_challenge_method must be S256" });

    expect((await eventsOf(client_id)).map((e) => e.outcome)).toEqual(["bad_response_type", "pkce_not_s256"]);
  });
});

describe("what a sign-in page open records", () => {
  it("each open from an assistant and why it cannot go on; nothing for a visit without a request", async () => {
    const before = await lastId();
    expect((await fetchAs(ctl, "/authorize")).status).toBe(200);
    expect(await eventsSince(before, "sign_in")).toEqual([]);

    const client_id = await register("Example Chat");
    const { params } = await oauthFor(client_id);
    expect((await fetchAs(ctl, `/authorize?${new URLSearchParams(params)}`)).status).toBe(200);
    expect((await fetchAs(ctl, `/authorize?${new URLSearchParams({ ...params, redirect_uri: "https://elsewhere.example.com/cb" })}`)).status).toBe(200);
    expect((await fetchAs(ctl, `/authorize?${new URLSearchParams({ ...params, redirect_uri: "" })}`)).status).toBe(200);
    expect((await fetchAs(ctl, `/authorize?${new URLSearchParams({ ...params, redirect_uri: "javascript:alert(1)" })}`)).status).toBe(200);
    expect((await eventsOf(client_id)).map((e) => [e.name, e.outcome])).toEqual([
      ["authorize", "ok"],
      ["authorize", "redirect_uri_mismatch"],
      ["authorize", "missing_redirect_uri"],
      ["authorize", "bad_redirect_uri"],
    ]);

    const unknown = `client_unknown_${uid()}`;
    expect((await fetchAs(ctl, `/authorize?${new URLSearchParams({ ...params, client_id: unknown })}`)).status).toBe(200);
    expect((await eventsOf(unknown)).map((e) => e.outcome)).toEqual(["unknown_client"]);
  });

  it("someone new sees Create a team first; a browser signed in here before sees the sign-in form first", async () => {
    const client_id = await register("Example Chat");
    const { params } = await oauthFor(client_id);
    const path = `/authorize?${new URLSearchParams(params)}`;

    const fresh = await (await fetchAs(ctl, path)).text();
    expect(fresh.indexOf('id="new-team"')).toBeLessThan(fresh.indexOf('id="handle"'));
    expect(fresh).toMatch(/id="new-team-handle"[^>]* autofocus/);
    expect(fresh).toMatch(/<button type="submit" class="btn primary">Create team and continue<\/button>/);
    expect(fresh).toMatch(/<button type="submit" class="btn">Sign in and allow<\/button>/);
    expect(fresh).toContain('<a class="u" href="#handle">Sign in ↓</a>');

    const back = await (await fetchAs(ctl, path, { headers: { cookie: `${COOKIE}=${"returning".repeat(3)}` } })).text();
    expect(back.indexOf('id="handle"')).toBeLessThan(back.indexOf('id="new-team"'));
    expect(back).toMatch(/id="handle"[^>]* autofocus/);
    expect(back).toMatch(/<button type="submit" class="btn primary">Sign in and allow<\/button>/);
  });
});

describe("refused sign-ups", () => {
  it("each refusal is recorded with the page it came from", async () => {
    const before = await lastId();
    const client_id = await register("Example Chat");
    const { params } = await oauthFor(client_id);
    expect((await fetchAs(ctl, "/authorize", post({ ...params, action: "create_team", team: "", handle: "jo" }))).status).toBe(400);
    expect((await fetchAs(ctl, "/join", post({ team: "a_b", handle: `joe-${uid()}` }))).status).toBe(400);
    const made = await fetchAs(ctl, "/authorize", post({ ...params, action: "create_team", team: "", handle: `lee-${uid()}` }));
    expect(made.status).toBe(200);

    const joins = (await eventsSince(before, "console")).filter((e) => e.name === "join");
    expect(joins.map((e) => [e.outcome, JSON.parse(e.detail ?? "{}").via])).toEqual([
      ["bad_handle", "authorize"],
      ["bad_team", "join"],
      ["ok", "authorize"],
    ]);
    expect(joins.map((e) => e.subject === null)).toEqual([true, true, false]);
  });

  it("a sign-up form sent from another site, or with no origin, is recorded", async () => {
    const before = await lastId();
    const fields = { team: "", handle: `joe-${uid()}` };
    expect((await fetchAs(ctl, "/join", post(fields, { origin: "https://evil.example" }))).status).toBe(403);
    expect((await fetchAs(ctl, "/join", post(fields, {}))).status).toBe(403);
    const web = (await eventsSince(before, "web")).map((e) => [e.name, e.outcome, e.detail ? JSON.parse(e.detail) : null]);
    expect(web).toEqual([
      ["join", "bad_origin", { origin: "https://evil.example" }],
      ["join", "no_origin", null],
    ]);
  });

  it("the team name field on the sign-in page says its rule, as on the sign-up page", async () => {
    const client_id = await register("Example Chat");
    const { params } = await oauthFor(client_id);
    const html = await (await fetchAs(ctl, `/authorize?${new URLSearchParams(params)}`)).text();
    expect(html).toMatch(/id="new-team-name"[^>]* pattern="[^"]+" title="3 to 32 letters, digits or hyphens/);
    const join = await (await fetchAs(ctl, "/join")).text();
    expect(join).toMatch(/id="team"[^>]* pattern="[^"]+" title="3 to 32 letters, digits or hyphens/);
  });
});

describe("refused client registrations", () => {
  it("records the client's name and the reason; a refused address only by its scheme and host", async () => {
    const before = await lastId();
    const name = `Refused ${uid()}`;
    expect((await fetchAs(ctl, "/oauth/register", json({ client_name: name, redirect_uris: [] }))).status).toBe(400);
    expect((await fetchAs(ctl, "/oauth/register", json({ client_name: name, redirect_uris: ["javascript:alert(document.cookie)"] }))).status).toBe(400);
    expect((await fetchAs(ctl, "/oauth/register", json({ client_name: name, redirect_uris: ["https://ok.example.com/cb", "http://example.com/cb?secret=1"] }))).status).toBe(400);
    const recorded = (await eventsSince(before, "register")).map((e) => [e.name, e.outcome, e.detail ? JSON.parse(e.detail) : null]);
    expect(recorded).toEqual([
      [name, "redirect_uris_missing", null],
      [name, "redirect_uri_not_allowed", { redirect: "javascript://" }],
      [name, "redirect_uri_not_allowlisted", { redirect: "https://ok.example.com" }],
    ]);
  });
});

describe("refused token exchanges", () => {
  it("records each refusal with its reason and the assistant, and never a member", async () => {
    const client_id = await register("Token Tester", env);
    const handle = `tok-${uid()}`;
    const accessCode = `code-${uid()}-${uid()}`;
    await upsertMember(env.DB, handle, accessCode);
    const signIn = async () => {
      const { verifier, params } = await oauthFor(client_id);
      const res = await fetchAs(env, "/authorize", post({ ...params, handle, access_code: accessCode }));
      expect(res.status).toBe(302);
      return { verifier, code: new URL(res.headers.get("location")!).searchParams.get("code")! };
    };
    const exchange = async (fields: Record<string, string>) => {
      const res = await fetchAs(env, "/oauth/token", post(fields));
      return { status: res.status, body: (await res.json()) as Record<string, string> };
    };

    const first = await signIn();
    expect((await exchange({ grant_type: "authorization_code", code: first.code, client_id })).body.error).toBe("invalid_request");
    const wrongVerifier = await exchange({ grant_type: "authorization_code", code: first.code, code_verifier: "not-the-verifier", client_id, redirect_uri: REDIRECT });
    expect(wrongVerifier.body).toEqual({ error: "invalid_grant", error_description: "PKCE code_verifier check failed" });
    expect((await exchange({ grant_type: "authorization_code", code: first.code, code_verifier: first.verifier, client_id })).body.error).toBe("invalid_grant");
    expect((await exchange({ grant_type: "authorization_code", code: "hc_unknown", code_verifier: first.verifier, client_id })).body.error).toBe("invalid_grant");

    const second = await signIn();
    const tokens = await exchange({ grant_type: "authorization_code", code: second.code, code_verifier: second.verifier, client_id, redirect_uri: REDIRECT });
    expect(tokens.status).toBe(200);
    const refresh = tokens.body.refresh_token!;
    const someoneElse = `client_other_${uid()}`;
    expect((await exchange({ grant_type: "refresh_token", refresh_token: refresh, client_id: someoneElse })).body.error).toBe("invalid_grant");
    expect((await exchange({ grant_type: "refresh_token", refresh_token: refresh, client_id })).status).toBe(200);
    expect((await exchange({ grant_type: "refresh_token", refresh_token: refresh, client_id })).body.error).toBe("invalid_grant");
    expect((await exchange({ grant_type: "refresh_token", refresh_token: "hr_unknown", client_id })).body.error).toBe("invalid_grant");
    expect((await exchange({ grant_type: "client_credentials", client_id })).body.error).toBe("unsupported_grant_type");

    const recorded = (await eventsOf(client_id)).filter((e) => e.kind === "token");
    expect(recorded.map((e) => [e.name, e.outcome, e.subject])).toEqual([
      ["authorization_code", "invalid_request", null],
      ["authorization_code", "pkce_mismatch", null],
      ["authorization_code", "code_used", null],
      ["authorization_code", "code_unknown", null],
      ["authorization_code", "ok", handle],
      ["refresh_token", "ok", handle],
      ["refresh_token", "refresh_reuse", null],
      ["refresh_token", "refresh_unknown", null],
      ["client_credentials", "unsupported_grant_type", null],
    ]);
    expect((await eventsOf(someoneElse)).map((e) => [e.kind, e.outcome, e.subject])).toEqual([["token", "client_mismatch", null]]);
  });
});

describe("the console", () => {
  it("counts only wrong codes as wrong sign-in codes, and lists refused sign-ins and sign-ups under Problems", async () => {
    const wrongCodes = async () => (await assistants(env.DB)).badSignIns.reduce((n, r) => n + r.n, 0);
    const counted = await wrongCodes();
    const client_id = await register("Console Chat", env);
    const { params } = await oauthFor(client_id);
    expect((await fetchAs(env, `/authorize?${new URLSearchParams(withoutPkce(params))}`)).status).toBe(400);
    expect((await fetchAs(ctl, "/join", post({ team: "", handle: `joe-${uid()}` }, {}))).status).toBe(403);
    expect(await wrongCodes()).toBe(counted);

    const handle = `wc-${uid()}`;
    await upsertMember(env.DB, handle, `code-${uid()}-${uid()}`);
    expect((await fetchAs(env, "/authorize", post({ ...params, handle, access_code: "not-the-code" }))).status).toBe(401);
    expect(await wrongCodes()).toBe(counted + 1);

    const admin = `adm-${uid()}`;
    const adminCode = `code-${uid()}-${uid()}`;
    await upsertMember(env.DB, admin, adminCode);
    await env.DB.prepare("INSERT INTO admin_members (handle) VALUES (?)").bind(admin).run();
    const login = await fetchAs(env, "/login", post({ handle: admin, access_code: adminCode }));
    expect(login.status).toBe(303);
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const ops = await fetchAs(env, "/console/ops", { headers: { cookie } });
    expect(ops.status).toBe(200);
    const problems = /<div class="t">Problems[\s\S]*?<\/section>/.exec(await ops.text())![0];
    expect(problems).toContain("failed sign-ins and sign-ups");
    expect(problems).toContain('sign-in <span class="muted small">· authorize</span>');
    expect(problems).toContain("missing_pkce");
    expect(problems).toContain("Console Chat");
    expect(problems).toContain("sign-up");
    expect(problems).toContain("no_origin");
    expect(problems).toContain("bad_code");
  });
});
