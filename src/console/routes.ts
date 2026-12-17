import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Variables } from "../app";
import type { Env } from "../env";
import { codeRecord, constantTimeEqual, isValidHandle, isValidIdentity, isValidNewHandle, newAccessCode, normalizeHandle, rotateSigningKey } from "../auth/builtin";
import { handleOf, isValidTenant, qualify, tenantOf } from "../domain/tenant";
import { runCleanup } from "../cleanup";
import { base64url, nowIso, sha256Hex } from "../domain/ids";
import { recordEvent, revokeAccess } from "../store/events";
import { CONSOLE_HEADERS, SETUP_CODE_MIN, esc, interactiveHeaders, problemPage, setupDonePage, setupPage, type Html, type Viewer } from "./html";
import { csrfOk, isAdmin, keptSessions, loginAllowed, sameOrigin, sessionFrom, startSession, type Session } from "./session";
import { deleteTeam } from "../domain/teams";
import { assistants, controlCenter, members, ops, overview, teamOverview } from "./stats";
import { assistantsPage, codePage, confirmPage, membersPage, opsPage, overviewPage, teamOverviewPage, tenantsPage } from "./views";

type ConsoleVariables = Variables & { session: Session; form: Record<string, string> };

const html = (body: Html, status = 200, extra: Record<string, string> = {}): Response =>
  new Response(body, { status, headers: { ...CONSOLE_HEADERS, ...extra } });
const redirect = (to: string, extra: Record<string, string> = {}): Response =>
  new Response(null, { status: 303, headers: { location: to, "cache-control": "no-store", ...extra } });
const notFound = () => html(problemPage("Not found", "No such member or page."), 404);

function formOf(body: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(body)) if (typeof v === "string") out[k] = v;
  return out;
}

/** Whether any member is an admin. Until one is, /console/setup is open (with the setup code). */
export async function hasAdmin(db: D1Database): Promise<boolean> {
  return (await db.prepare("SELECT 1 AS ok FROM admin_members LIMIT 1").first()) !== null;
}

/**
 * The setup code, if it may make the first admin. A server without members has nothing to protect yet, so any code
 * does. Once there are members, it needs SETUP_CODE_MIN characters.
 */
async function setupCodeOf(env: Env): Promise<string | null> {
  const v = env.THREADPACKET_SETUP_CODE?.trim() ?? "";
  if (v.length >= SETUP_CODE_MIN) return v;
  return v && (await env.DB.prepare("SELECT 1 AS ok FROM members LIMIT 1").first()) === null ? v : null;
}

async function memberExists(db: D1Database, identity: string): Promise<boolean> {
  return isValidIdentity(identity) && (await db.prepare("SELECT 1 AS ok FROM members WHERE handle = ?").bind(identity).first()) !== null;
}

/**
 * The console at /console: Overview, Members, Assistants, Ops. Admins sign in at /login like every member, and
 * the console checks the admin grant on every request. Every change is a form POST from this origin carrying the session's CSRF value, and
 * the ones that end access ask first on a page of their own.
 */
export function consoleRoutes(): Hono<{ Bindings: Env; Variables: ConsoleVariables }> {
  const app = new Hono<{ Bindings: Env; Variables: ConsoleVariables }>();

  app.get("/console", () => redirect("/console/overview"));
  app.use("/console/*", bodyLimit({ maxSize: 4096, onError: () => html(problemPage("Too large", "That form was larger than the console accepts."), 413) }));

  // First admin, for a server deployed without a terminal (the Deploy to Cloudflare button). Open only while no
  // member is an admin, and only with the THREADPACKET_SETUP_CODE secret the deployer chose.
  const tooShort = (env: Env) => {
    const n = env.THREADPACKET_SETUP_CODE?.trim().length ?? 0;
    return n > 0 && n < SETUP_CODE_MIN;
  };
  app.get("/console/setup", async (c) => {
    if (await hasAdmin(c.env.DB)) return redirect("/login");
    return html(setupPage((await setupCodeOf(c.env)) !== null, undefined, { tooShort: tooShort(c.env) }));
  });

  app.post("/console/setup", async (c) => {
    const db = c.env.DB;
    if (!sameOrigin(c.req.header("origin"), c.get("cfg").publicUrl)) {
      return html(problemPage("Setup refused", "The setup form must be sent from this server's own page."), 403);
    }
    if (await hasAdmin(db)) return redirect("/login");
    const secret = await setupCodeOf(c.env);
    if (!secret) return html(setupPage(false, undefined, { tooShort: tooShort(c.env) }), 403);
    if (!(await loginAllowed(db, c.req.header("cf-connecting-ip")))) {
      return html(setupPage(true, "Too many attempts. Try again in 10 minutes."), 429, { "retry-after": "600" });
    }
    const form = formOf(await c.req.parseBody());
    const given = (form.setup_code ?? "").trim();
    // Compare digests, so the comparison takes the same time whatever the lengths.
    if (given.length > 256 || !constantTimeEqual(await sha256Hex(given), await sha256Hex(secret))) {
      await recordEvent(db, { kind: "console", name: "setup", outcome: "refused" }, { unauthenticated: true });
      return html(setupPage(true, "That is not this server's setup code."), 401);
    }
    const handle = normalizeHandle(form.handle ?? "");
    if (!isValidNewHandle(handle)) {
      return html(setupPage(true, "Use 3 to 63 letters, digits, dots, underscores or hyphens, starting with a letter or digit. The usernames team and all are reserved."), 400);
    }
    const code = newAccessCode();
    const { salt, hash, lookup } = await codeRecord(code);
    // One transaction: the member and the admin grant are both written only if there is still no admin, so two
    // setup forms sent at once make one admin.
    const done = await db.batch([
      db
        .prepare(
          `INSERT OR IGNORE INTO members (handle, code_salt, code_hash, code_lookup, created_at)
           SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM admin_members)`,
        )
        .bind(handle, salt, hash, lookup, nowIso()),
      db
        .prepare(
          `INSERT INTO admin_members (handle) SELECT ?
           WHERE NOT EXISTS (SELECT 1 FROM admin_members) AND EXISTS (SELECT 1 FROM members WHERE handle = ? AND code_hash = ?)`,
        )
        .bind(handle, handle, hash),
    ]);
    if ((done[1]?.meta.changes ?? 0) !== 1) {
      if (await hasAdmin(db)) return redirect("/login");
      return html(setupPage(true, `${handle} is already a member. Choose another username, or make ${handle} an admin with npm run admin -- ${handle}.`), 409);
    }
    await recordEvent(db, { kind: "console", name: "setup", subject: handle, outcome: "ok" });
    const nonce = base64url(crypto.getRandomValues(new Uint8Array(16)));
    const res = html(setupDonePage(handle, code, c.get("cfg").publicUrl, nonce), 200, interactiveHeaders(nonce));
    const cookie = await startSession(db, handle, c.req.header("cookie"));
    if (cookie) res.headers.append("set-cookie", cookie);
    return res;
  });

  // Everything below needs a session; a POST also needs this origin and the session's CSRF value.
  app.use("/console/*", async (c, next) => {
    const session = await sessionFrom(c.env.DB, c.req.header("cookie"));
    if (!session) return redirect(`/login?next=${encodeURIComponent(c.req.path)}`);
    // A member without the admin grant has no console pages: Packets is theirs.
    if (!(await isAdmin(c.env.DB, session.handle))) return redirect("/packets");
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      if (!sameOrigin(c.req.header("origin"), c.get("cfg").publicUrl)) {
        return html(problemPage("Refused", "Changes must be sent from this console's own pages."), 403);
      }
      const form = formOf(await c.req.parseBody());
      if (!csrfOk(session, form.csrf)) return html(problemPage("This form has expired", "Go back, reload the page, and try again."), 403);
      c.set("form", form);
    }
    c.set("session", session);
    await next();
  });

  // The session holds the stored identity; pages show the handle and scope everything to the tenant.
  const viewer = (s: Session, control: boolean): Viewer => ({ handle: handleOf(s.handle), identity: s.handle, tenant: tenantOf(s.handle), control, admin: true, csrf: s.csrf, others: s.others });
  const tenantOfSession = (s: Session) => tenantOf(s.handle);
  const audit = (db: D1Database, s: Session, name: string, extra: { client_id?: string; member?: string } = {}) =>
    recordEvent(db, { kind: "console", name, subject: s.handle, client_id: extra.client_id ?? null, outcome: "ok", detail: extra.member ? { member: extra.member } : null });

  const vw = (c: { get: (k: "session") => Session } & { get(k: "cfg"): Variables["cfg"] }) => viewer(c.get("session"), c.get("cfg").mode === "control");

  app.get("/console/overview", async (c) => {
    const v = vw(c);
    return v.tenant
      ? html(teamOverviewPage(v, c.get("cfg"), await teamOverview(c.env.DB, v.tenant)))
      : html(overviewPage(v, c.get("cfg"), await overview(c.env, c.get("cfg"))));
  });

  // A hosted team's admin deletes the whole team. The operator can delete a team too, from Tenants (below).
  app.get("/console/team/delete", (c) => {
    const v = vw(c);
    if (!v.tenant) return redirect("/console/overview");
    return html(
      confirmPage(v, "overview", {
        title: `Delete team ${v.tenant}?`,
        text: `Every member of <strong>${esc(v.tenant)}</strong>, you included, is removed and signed out at once, in the browser and in every assistant. Every packet the team sent or received stops working, and its packets and files are deleted within 7 days. This cannot be undone.`,
        action: "/console/team/delete",
        button: "Delete team",
        danger: true,
        back: "/console/overview",
      }),
    );
  });

  app.post("/console/team/delete", async (c) => {
    const db = c.env.DB;
    const s = c.get("session");
    const tenant = tenantOfSession(s);
    if (!tenant) return redirect("/console/overview");
    await audit(db, s, "team_delete");
    await deleteTeam(db, tenant);
    const kept = await keptSessions(db, c.req.header("cookie"));
    const back = kept.signedIn ? { site: "Threadpacket", href: "/packets", label: "Back to Dashboard" } : { site: "Threadpacket", href: "/", label: "Back to Threadpacket" };
    return html(problemPage("Team deleted", `Team ${tenant} and its members are gone. Its packets and files are deleted within 7 days.`, back), 200, { "set-cookie": kept.cookie });
  });

  // The control center's operator: every tenant, and the project's tracking.
  app.get("/console/tenants", async (c) => {
    const v = vw(c);
    if (!v.control || v.tenant !== "") return redirect("/console/overview");
    const team = c.req.query("team") ?? "";
    const notes: Record<string, string> = {
      deleted: `Deleted team ${team}. Its members were signed out, and its packets and files are deleted within 7 days.`,
      internal: `Team ${team} is internal: it is left out of the outside counts and /stats.`,
      outside: `Team ${team} counts as an outside team again.`,
    };
    const note = isValidTenant(team) ? notes[c.req.query("did") ?? ""] ?? null : null;
    return html(tenantsPage(v, await controlCenter(c.env.DB), note));
  });

  // The operator deletes a team that abuses the service: the same deletion its own admin can make. Operator only;
  // a team's admin is sent to their overview.
  app.use("/console/tenants/*", async (c, next) => (c.get("cfg").mode === "control" && !tenantOfSession(c.get("session")) ? next() : redirect("/console/overview")));
  const existingTeam = async (db: D1Database, team: string) =>
    isValidTenant(team) && (await db.prepare("SELECT 1 AS ok FROM tenants WHERE slug = ?").bind(team).first()) !== null ? team : null;

  app.get("/console/tenants/:team/delete", async (c) => {
    const team = await existingTeam(c.env.DB, c.req.param("team"));
    if (!team) return notFound();
    return html(
      confirmPage(vw(c), "tenants", {
        title: `Delete team ${team}?`,
        text: `Every member of <strong>${esc(team)}</strong> is removed and signed out at once, in the browser and in every assistant. Every packet the team sent or received stops working, and its packets and files are deleted within 7 days. This cannot be undone.`,
        action: `/console/tenants/${team}/delete`,
        button: "Delete team",
        danger: true,
        back: "/console/tenants",
      }),
    );
  });

  app.post("/console/tenants/:team/delete", async (c) => {
    const db = c.env.DB;
    const team = await existingTeam(db, c.req.param("team"));
    if (!team) return notFound();
    await deleteTeam(db, team);
    await recordEvent(db, { kind: "console", name: "delete_team", subject: c.get("session").handle, outcome: "ok", detail: { team } });
    return redirect(`/console/tenants?did=deleted&team=${encodeURIComponent(team)}`);
  });

  // The operator marks a team internal (left out of the outside counts and /stats), or counts it again.
  app.post("/console/tenants/:team/internal", async (c) => {
    const db = c.env.DB;
    const team = await existingTeam(db, c.req.param("team"));
    if (!team) return notFound();
    const internal = c.get("form").internal === "1";
    await db.prepare("UPDATE tenants SET internal = ? WHERE slug = ?").bind(internal ? 1 : 0, team).run();
    await recordEvent(db, { kind: "console", name: internal ? "team_internal" : "team_outside", subject: c.get("session").handle, outcome: "ok", detail: { team } });
    return redirect(`/console/tenants?did=${internal ? "internal" : "outside"}&team=${encodeURIComponent(team)}`);
  });

  // ---- members ----

  app.get("/console/members", async (c) => {
    const did = c.req.query("did");
    const who = normalizeHandle(c.req.query("member") ?? "");
    const note =
      did === "removed" && isValidHandle(who)
        ? { text: `Removed ${who}. Their assistants were signed out and the packets they sent or received were revoked.`, ok: true }
        : null;
    return html(membersPage(vw(c), await members(c.env.DB, tenantOfSession(c.get("session"))), Date.now(), note));
  });

  app.post("/console/members", async (c) => {
    const db = c.env.DB;
    const s = c.get("session");
    const tenant = tenantOfSession(s);
    const handle = normalizeHandle(c.get("form").member ?? "");
    const refuse = async (text: string, status: number) => html(membersPage(vw(c), await members(db, tenant), Date.now(), { text, ok: false }), status);
    if (!isValidNewHandle(handle)) {
      return refuse("Use 3 to 63 letters, digits, dots, underscores or hyphens, starting with a letter or digit. The usernames team and all are reserved.", 400);
    }
    const cap = c.get("cfg").tenantMembersCap;
    if (tenant && cap > 0) {
      const n = await db.prepare("SELECT COUNT(*) AS n FROM members WHERE handle >= ? AND handle < ?").bind(`${tenant}/`, `${tenant}0`).first<{ n: number }>();
      if ((n?.n ?? 0) >= cap) return refuse(`This team has ${cap} members, the most the shared control center allows. Run your own private Threadpacket for a larger team.`, 409);
    }
    const identity = qualify(tenant, handle);
    const code = newAccessCode();
    const { salt, hash, lookup } = await codeRecord(code);
    const added = await db
      .prepare("INSERT INTO members (handle, code_salt, code_hash, code_lookup, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(handle) DO NOTHING")
      .bind(identity, salt, hash, lookup, nowIso())
      .run();
    if (added.meta.changes !== 1) return refuse(`${handle} is already a member. Use Reset code to give them a new code.`, 409);
    await audit(db, s, "member_add", { member: handle });
    const nonce = base64url(crypto.getRandomValues(new Uint8Array(16)));
    return html(codePage(vw(c), handle, code, "added", c.get("cfg").publicUrl, nonce), 200, interactiveHeaders(nonce));
  });

  app.get("/console/members/:handle/reset", async (c) => {
    const handle = c.req.param("handle");
    const identity = qualify(tenantOfSession(c.get("session")), handle);
    if (!(await memberExists(c.env.DB, identity))) return notFound();
    const self = identity === c.get("session").handle;
    return html(
      confirmPage(vw(c), "members", {
        title: `Reset the code of ${handle}?`,
        text: `${esc(handle)} gets a new access code, shown once on the next page. The old code stops working, and every assistant signed in as ${esc(handle)} is signed out at once.${self ? " This ends your console session too." : ""}`,
        action: `/console/members/${handle}/reset`,
        button: "Reset code",
        danger: true,
        back: "/console/members",
      }),
    );
  });

  app.post("/console/members/:handle/reset", async (c) => {
    const db = c.env.DB;
    const s = c.get("session");
    const handle = c.req.param("handle");
    const identity = qualify(tenantOfSession(s), handle);
    if (!(await memberExists(db, identity))) return notFound();
    const code = newAccessCode();
    const { salt, hash, lookup } = await codeRecord(code);
    await db.prepare("UPDATE members SET code_salt = ?, code_hash = ?, code_lookup = ? WHERE handle = ?").bind(salt, hash, lookup, identity).run();
    await revokeAccess(db, identity, "*");
    await audit(db, s, "member_reset", { member: handle });
    const nonce = base64url(crypto.getRandomValues(new Uint8Array(16)));
    return html(codePage(vw(c), handle, code, "reset", c.get("cfg").publicUrl, nonce), 200, interactiveHeaders(nonce));
  });

  app.get("/console/members/:handle/remove", async (c) => {
    const handle = c.req.param("handle");
    const identity = qualify(tenantOfSession(c.get("session")), handle);
    if (!(await memberExists(c.env.DB, identity))) return notFound();
    if (identity === c.get("session").handle) return html(problemPage("Not allowed", "You cannot remove yourself. Another admin can."), 400);
    return html(
      confirmPage(vw(c), "members", {
        title: `Remove ${handle}?`,
        text: `${esc(handle)} can no longer sign in, and every assistant signed in as ${esc(handle)} is signed out at once. The packets ${esc(handle)} sent, and the packets sent to ${esc(handle)}, are revoked, so a member added later with the same username cannot read them. Packets to the whole team stay.`,
        action: `/console/members/${handle}/remove`,
        button: `Remove ${handle}`,
        danger: true,
        back: "/console/members",
      }),
    );
  });

  app.post("/console/members/:handle/remove", async (c) => {
    const db = c.env.DB;
    const s = c.get("session");
    const handle = c.req.param("handle");
    const identity = qualify(tenantOfSession(s), handle);
    if (!(await memberExists(db, identity))) return notFound();
    if (identity === s.handle) return html(problemPage("Not allowed", "You cannot remove yourself. Another admin can."), 400);
    const at = nowIso();
    await db.batch([
      db.prepare("UPDATE packets SET revoked_at = ? WHERE (owner = ? OR recipient = ?) AND revoked_at IS NULL").bind(at, identity, identity),
      db.prepare("DELETE FROM member_sessions WHERE handle = ?").bind(identity),
      db.prepare("DELETE FROM admin_members WHERE handle = ?").bind(identity),
      db.prepare("DELETE FROM members WHERE handle = ?").bind(identity),
    ]);
    await revokeAccess(db, identity, "*");
    await audit(db, s, "member_remove", { member: handle });
    return redirect(`/console/members?did=removed&member=${encodeURIComponent(handle)}`);
  });

  // ---- assistants ----

  app.get("/console/assistants", async (c) => {
    const note = c.req.query("did") === "disconnected" ? "Disconnected. That assistant asks to sign in again at its next call." : null;
    return html(assistantsPage(vw(c), await assistants(c.env.DB, tenantOfSession(c.get("session"))), Date.now(), note));
  });

  // `member` in the page is the handle; the stored identity carries the session's tenant.
  const pairFrom = (s: Session, member: string | undefined, client: string | undefined) => {
    const m = normalizeHandle(member ?? "");
    const cl = client ?? "";
    return isValidHandle(m) && cl.length > 0 && cl.length <= 128 ? { member: m, identity: qualify(tenantOfSession(s), m), client: cl } : null;
  };

  app.get("/console/assistants/disconnect", async (c) => {
    const p = pairFrom(c.get("session"), c.req.query("member"), c.req.query("client"));
    if (!p) return notFound();
    const row = await c.env.DB.prepare("SELECT client_name FROM oauth_clients WHERE client_id = ?").bind(p.client).first<{ client_name: string | null }>();
    const name = row?.client_name ?? p.client;
    return html(
      confirmPage(vw(c), "assistants", {
        title: `Disconnect ${name}?`,
        text: `<strong>${esc(name)}</strong>, signed in as <strong>${esc(p.member)}</strong>, is signed out at once: its refresh token stops working and its current access token is refused. ${esc(p.member)} can sign it in again with their code. Their other assistants stay connected.`,
        action: "/console/assistants/disconnect",
        fields: { member: p.member, client: p.client },
        button: "Disconnect",
        danger: true,
        back: "/console/assistants",
      }),
    );
  });

  app.post("/console/assistants/disconnect", async (c) => {
    const form = c.get("form");
    const p = pairFrom(c.get("session"), form.member, form.client);
    if (!p) return notFound();
    await revokeAccess(c.env.DB, p.identity, p.client);
    await audit(c.env.DB, c.get("session"), "disconnect", { member: p.member, client_id: p.client });
    return redirect("/console/assistants?did=disconnected");
  });

  // ---- ops ----

  // Ops belongs to the deployment's operator (tenant ""); a tenant admin is sent to their overview.
  app.use("/console/ops", async (c, next) => (tenantOfSession(c.get("session")) ? redirect("/console/overview") : next()));
  app.use("/console/ops/*", async (c, next) => (tenantOfSession(c.get("session")) ? redirect("/console/overview") : next()));
  app.get("/console/ops", async (c) => {
    const did = c.req.query("did");
    const note = did === "cleanup" ? "Cleanup ran. Its result is the first row under Cleanup." : did === "cleanup_failed" ? "Cleanup failed. The error is the first row under Cleanup." : did === "key_rotated" ? "A new signing key is in use. Access tokens issued with the old key stop working at their next check." : did === "key_fixed" ? "This server uses a fixed OAUTH_SIGNING_JWK: replace that secret and redeploy to rotate." : null;
    return html(opsPage(vw(c), c.get("cfg"), await ops(c.env, c.get("cfg")), note));
  });

  app.post("/console/ops/cleanup", async (c) => {
    const s = c.get("session");
    try {
      await runCleanup(c.env, "console", s.handle);
    } catch {
      return redirect("/console/ops?did=cleanup_failed");
    }
    await audit(c.env.DB, s, "cleanup");
    return redirect("/console/ops?did=cleanup");
  });

  app.post("/console/ops/rotate-signing-key", async (c) => {
    const s = c.get("session");
    const result = await rotateSigningKey(c.env.DB, c.get("cfg"));
    await audit(c.env.DB, s, "signing_key_rotate", result.kid ? { member: result.kid } : {});
    return redirect(`/console/ops?did=${result.rotated ? "key_rotated" : "key_fixed"}`);
  });

  return app;
}
