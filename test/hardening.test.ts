import { describe, expect, it } from "vitest";
import { SELF, createExecutionContext, env } from "cloudflare:test";
import worker from "../src/index";
import { createApp } from "../src/app";
import { configFrom, type Env } from "../src/env";
import { D1Repository } from "../src/store/d1";
import { R2BlobStore } from "../src/store/blobs";
import { ThreadpacketService } from "../src/domain/service";
import { lockoutMs, signInWithLockout, upsertMember } from "../src/auth/builtin";
import { ORIGIN, call, token } from "./helpers";

const now = () => Date.now();
const uid = () => crypto.randomUUID().slice(0, 6);

describe("v2 configuration defaults", () => {
  it("caps an attachment at 10 MiB, an account at 200 MiB, unsent files at 10, and fleet-bridge packets at 7 days", () => {
    const cfg = configFrom({} as Env);
    expect(cfg.maxAttachmentBytes).toBe(10 * 1024 * 1024);
    expect(cfg.accountStorageBytes).toBe(200 * 1024 * 1024);
    expect(cfg.maxUnsentFilesPerOwner).toBe(10);
    expect(cfg.fleetBridgeDefaultExpiryHours).toBe(24 * 7);
    expect(cfg.consoleAdmin).toBe(true);
    expect(configFrom({ CONSOLE_ADMIN: "off" } as Env).consoleAdmin).toBe(false);
  });
});

describe("sign-in lockout (exponential backoff, 1 min to 1 h)", () => {
  it("locks after five wrong codes, refuses the right code while locked, and backs off exponentially", async () => {
    expect([0, 1, 2, 3, 4].map(lockoutMs)).toEqual([0, 0, 0, 0, 0]);
    expect(lockoutMs(5)).toBe(60_000);
    expect(lockoutMs(6)).toBe(120_000);
    expect(lockoutMs(9)).toBe(960_000);
    expect(lockoutMs(10)).toBe(1_920_000);
    expect(lockoutMs(11)).toBe(60 * 60_000);
    expect(lockoutMs(50)).toBe(60 * 60_000);

    const handle = `locked-${uid()}`;
    await upsertMember(env.DB, handle, "right-code-123");
    for (let i = 1; i <= 5; i++) {
      const r = await signInWithLockout(env.DB, handle, "wrong-code-123");
      expect(r.identity).toBeNull();
      expect(r.state.locked).toBe(i === 5);
    }
    const refused = await signInWithLockout(env.DB, handle, "right-code-123");
    expect(refused.identity).toBeNull();
    expect(refused.state.locked).toBe(true);
    expect(refused.state.retryAfter).toBeGreaterThan(0);
    expect(refused.state.retryAfter).toBeLessThanOrEqual(3600);
  });
});

describe("dynamic client registration limits", () => {
  const dcrEnv = () =>
    ({
    ...env,
    PUBLIC_URL: ORIGIN,
    THREADPACKET_MODE: "control",
    DCR_PER_IP_PER_HOUR: "2",
  }) as Env;
  const register = (e: ReturnType<typeof dcrEnv>, ip: string, redirect = "http://127.0.0.1:8765/callback") =>
    createApp().fetch(
      new Request(`${ORIGIN}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": ip },
        body: JSON.stringify({ client_name: "Hermes Agent", redirect_uris: [redirect] }),
      }),
      e,
    );

  it("the third registration in an hour from one address is 429 with Retry-After", async () => {
    const e = dcrEnv();
    const ip = `198.51.100.${Math.floor(Math.random() * 200) + 1}`;
    expect((await register(e, ip)).status).toBe(201);
    expect((await register(e, ip)).status).toBe(201);
    const third = await register(e, ip);
    expect(third.status).toBe(429);
    expect(Number(third.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(JSON.stringify(await third.json())).toContain("rate_limited");
    // Another address is unaffected.
    expect((await register(e, `${ip}-other`)).status).toBe(201);
  });

  it("refuses an https callback nobody vouched for, and accepts an allowlisted host", async () => {
    const e = { ...dcrEnv(), DCR_PER_IP_PER_HOUR: "50" };
    const rejected = await register(e, `203.0.113.${Math.floor(Math.random() * 200) + 1}`, "https://phish.example/cb");
    expect(rejected.status).toBe(400);
    expect(JSON.stringify(await rejected.json())).toContain("redirect_uri");

    const allowed = { ...e, DCR_REDIRECT_ALLOWLIST: "assistant.example" };
    const ok = await register(allowed, `203.0.114.${Math.floor(Math.random() * 200) + 1}`, "https://assistant.example/cb");
    expect(ok.status).toBe(201);
  });
});

describe("storage limits", () => {
  const put = async (size: number, e: typeof env, bearer: string) => {
    const created = await worker.fetch(
      new Request(`${ORIGIN}/v1/uploads`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: JSON.stringify({ filename: `file-${uid()}.bin`, mime_type: "application/octet-stream" }),
      }),
      e,
      createExecutionContext(),
    );
    if (created.status !== 201) return created;
    const { upload_url } = (await created.json()) as { upload_url: string };
    return worker.fetch(
      new Request(upload_url, { method: "PUT", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/octet-stream" }, body: new Uint8Array(size) }),
      e,
      createExecutionContext(),
    );
  };

  it("the tenth unsent file is allowed and the eleventh is refused", async () => {
    const bearer = await token(`unsent-${uid()}`);
    const e = { ...env, ACCOUNT_STORAGE_BYTES: String(10 * 1024 * 1024), MAX_UNSENT_FILES: "10" };
    for (let i = 0; i < 10; i++) expect((await put(10, e, bearer)).status).toBe(200);
    const eleventh = await put(10, e, bearer);
    expect(eleventh.status).toBe(429);
    expect(await eleventh.text()).toContain("not in a packet yet");
  });

  it("a per-account quota refuses bytes past the limit", async () => {
    const bearer = await token(`quota-${uid()}`);
    const e = { ...env, ACCOUNT_STORAGE_BYTES: "1200" };
    expect((await put(700, e, bearer)).status).toBe(200);
    const over = await put(700, e, bearer);
    expect(over.status).toBe(429);
    expect(await over.text()).toContain("one account may keep");
  });
});

describe("per-member MCP tool allowlist", () => {
  const toolsFor = async (bearer: string) => {
    const r = await SELF.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const body = (await r.json()) as { result: { tools: { name: string }[] } };
    return body.result.tools.map((t) => t.name).sort();
  };

  it("fleet-bridge gets send, inbox, read and upload_url only: no revoke, and nobody gets invite over MCP", async () => {
    const fleet = await toolsFor(await token("fleet-bridge"));
    expect(fleet).toEqual(["threadpacket_inbox", "threadpacket_read", "threadpacket_send", "threadpacket_upload_url"]);
    const person = await toolsFor(await token(`person-${uid()}`));
    expect(person).toContain("threadpacket_revoke");
    expect(person).not.toContain("threadpacket_invite");
  });
});

describe("fleet-bridge packets expire in seven days by default", () => {
  it("send under fleet-bridge gets a 7-day expiry; an ordinary member keeps the default", async () => {
    const svc = new ThreadpacketService(new D1Repository(env.DB), new R2BlobStore(env.BLOBS), configFrom(env));
    const principal = (subject: string) => ({ subject, scopes: ["threadpacket"], clientId: "test", token: "t" });
    const fleet = await svc.send(principal("fleet-bridge"), { title: "handoff", brief: "see files", idempotency_key: crypto.randomUUID(), attachment_ids: [] });
    const fleetDays = (Date.parse(fleet.expires_at) - now()) / 86_400_000;
    expect(fleetDays).toBeGreaterThan(6.9);
    expect(fleetDays).toBeLessThan(7.1);
    const person = await svc.send(principal(`person-${uid()}`), { title: "note", brief: "hello", idempotency_key: crypto.randomUUID(), attachment_ids: [] });
    expect(Date.parse(person.expires_at) - now()).toBeGreaterThan(29 * 86_400_000);
  });
});
