# Deploy and connect

There are three ways to install Threadpacket, and each one creates the same private server on your Cloudflare account: by [running setup yourself](#run-it-yourself), [with a coding assistant](#ask-a-coding-assistant), or [from your browser](#from-your-browser) with the Deploy button. The [README](../README.md#self-host-on-cloudflare) has the short version. Install once for your whole team; teammates and new assistants only sign in.

Threadpacket runs on Cloudflare Workers with D1 for members, packets and OAuth state, and Workers KV for files by default. The Worker is its own OAuth 2.1 server; no external identity provider is needed. Default private installs need no payment method or R2 subscription, within Cloudflare's free-plan limits.

## Run it yourself

Prerequisites: **Node.js 22+**, npm and **Git**, and a **[free Cloudflare account](https://dash.cloudflare.com/sign-up)**. Wrangler declares Node `>=22.0.0`. No GitHub account or fork is required to clone this public repository. On Windows, run setup inside WSL.

Replace `tim` with your own username, first in the list. Add `tom` only if you want to seed that teammate now:

```sh
git clone https://github.com/evgolsh/threadpacket.git
cd threadpacket
npm install
npm run setup -- --members=tim,tom
```

For yourself only, use `--members=tim`. Without `--members`, setup asks for the usernames, or stops when nobody is there to answer. `npm run setup -- --help` lists the options. Usernames must be unique, 3 to 63 lowercase letters, digits, dots, underscores or hyphens, starting with a letter or digit; `team` and `all` are reserved.

### What setup does

[`scripts/deploy.mjs`](../scripts/deploy.mjs):

1. Checks `npx wrangler whoami`; opens `npx wrangler login` if authentication is needed. You sign in and approve Cloudflare access yourself. If the login has several accounts, setup asks which one to use, or takes `--account=<name or id>`, and saves the choice as `account_id` in `wrangler.local.jsonc`.
2. Creates gitignored `wrangler.local.jsonc` from `wrangler.jsonc` (if not already present), reuses or creates your account's D1 database named `threadpacket`, and writes its ID into `wrangler.local.jsonc` so tracked `wrangler.jsonc` stays clean.
3. Does the same for the KV namespace `threadpacket-FILES` (binding `FILES`), writing its ID into `wrangler.local.jsonc`. A namespace with any other name is left alone. An explicitly configured R2 bucket takes a separate path; R2 is not needed for the default install.
4. Applies D1 migrations, builds static assets and deploys the Worker.
5. **Only if the members table is empty**, seeds the requested usernames and grants the first one admin access.
6. Prints the deployment's `/mcp`, `/connect` and `/console` URLs, and any newly created access codes **once**.

Save codes privately in a password manager. Open the printed `/console` URL and sign in with your first username and code. **Do not use `/console/setup` or set `THREADPACKET_SETUP_CODE` for this CLI flow**: the admin already exists.

A new Cloudflare account may have no `workers.dev` subdomain. Setup then stops and shows the page to register one. Register it and run the same command again.

### Remote terminal or headless coding assistant

Sign Wrangler in before running setup if its normal localhost browser callback cannot reach the terminal host:

```sh
npx wrangler login --device
npx wrangler whoami
npm run setup -- --members=tim
```

Open the URL and complete the device-code approval yourself. Setup itself does not select device login; it uses normal `wrangler login` when unauthenticated. `--browser=false` suppresses browser launch but does not replace the localhost callback with device authentication.

### Existing deployments and reruns

**Stop before setup if this account already has a Worker named `threadpacket`, or resources named `threadpacket` / `threadpacket-FILES`, unless you intend to reuse that deployment.** Setup is not an isolated-instance wizard and does not ask before redeploying an existing Worker. Check the selected account, Worker name and bindings first. If you have several Cloudflare accounts, setup asks which one to use before it creates anything.

- Setup writes the account and resource IDs into gitignored `wrangler.local.jsonc`. Keep that clone and its `wrangler.local.jsonc` file for future updates and admin commands. If the saved IDs are not in the account you are signed in to, setup stops and changes nothing.
- From a new clone, setup takes up a server whose database is `threadpacket` and whose KV namespace is `threadpacket-FILES`. If the namespace has another name, setup stops and shows the IDs to put in `wrangler.local.jsonc`.
- `--members` is initial seeding, not member synchronization. With existing members it adds nobody, resets no codes and grants no new admin. Use Members, `member:add`, or `admin` instead.
- Rerunning setup redeploys and applies pending migrations. It is not a database reset and does not reprint old codes.
- A partially failed seed may leave members but no admin. Inspect the failure; use `npm run admin -- tim` to grant an existing intended member access. Reset a lost code separately, with consent.
- Do not assume changing only the Worker name creates an independent install: the script's fallback database and KV names are fixed. Review a separate configuration before attempting multiple deployments in one account.

## Ask a coding assistant

Any coding agent that can run terminal commands (Claude Code, Codex, Antigravity, Gemini CLI, or Hermes) can install Threadpacket. Give it the request in the [README](../README.md#option-2-ask-a-coding-agent). It follows [llms-install.md](../llms-install.md), which runs the same setup as [Run it yourself](#run-it-yourself) and checks for an existing deployment first. You approve the Cloudflare login and each assistant connection yourself.

The agent needs a terminal on the machine where you will keep the clone. Browser-only chats like Claude.ai, ChatGPT web, or Cloudflare's dashboard AI cannot run it.

## From your browser

You need a **Cloudflare account** and a **GitHub or GitLab account**. [Deploy to Cloudflare](https://threadpacket.com/deploy) copies the repository to your GitHub or GitLab account, creates the D1 database and KV namespace, and runs `npm run deploy` through Cloudflare's build flow.

1. In the deploy form, set `THREADPACKET_SETUP_CODE` to any 12+ character secret (for example from a password manager), and save it. [`.dev.vars.example`](../.dev.vars.example) describes it.
2. After the deploy, open `/console/setup` on your new server. Enter the setup code and your username.
3. Save the **access code** it shows once. You and your assistants sign in with it. The setup code only creates the first admin.
4. Connect your assistant and add teammates as described [below](#console-members-and-assistant-connections). Nobody deploys again.

The setup page works only while there is no admin. A secret shorter than 12 characters works only while the server has no members, and is easier for someone else to guess before you finish setup. Once an admin exists, the page redirects to the console login. If the secret is missing, follow the setup page's instructions for adding it in Cloudflare, or use the CLI member and admin commands from a clone configured for this deployment. Do not point an unconfigured fresh clone at existing data.

## Console, members and assistant connections

The **Threadpacket console** at your deployment's `/console` manages people, connections and service health. The **Cloudflare dashboard** manages the underlying account, resources, billing, domains and build settings. Everyday Threadpacket use does not require opening Cloudflare.

In the Threadpacket console:

1. Open **Assistant setup** (`/connect`). Add **your own deployment URL ending in `/mcp`**, sign in with your Threadpacket username and code, and approve access in each assistant. All of one person's assistants use that person's same username. Different people get different usernames and codes on the same deployment.
2. Open **Members** (or ask your assistant "invite tom to Threadpacket") to add a teammate or manage codes. The first member, seeded by setup or created at `/console/setup`, is the admin; ordinary members can connect assistants and open `/packets` without admin console access.
3. Send yourself a packet in one assistant and read it in a second connected as you. Then send a packet to a teammate's username. The [README](../README.md#common-workflows) has prompts.

The Connect page records tested hosts and limitations. Do not infer universal MCP-host or file-transfer compatibility. Each host controls its own connector availability and approval prompts; Threadpacket cannot automate those approvals.

Terminal alternatives, from the deployment clone:

```sh
npm run member:add -- tom
npm run admin -- tim
```

`member:add` creates a new member **or rotates an existing member's code**. A reset invalidates the old code and signs out that member's assistants; resetting your own code ends your console session too. Give each person only their own code privately. `admin` grants console access to an existing member; `npm run admin -- tim --revoke` removes it. See [Console](CONSOLE.md) for the actions and access rules.

### Host-specific notes

Use `/connect` on your deployment for copyable steps and status. For Claude Code, the command is `claude mcp add --transport http --scope user threadpacket YOUR_URL/mcp`, followed by `/mcp` and **Authenticate**; replace `YOUR_URL` with your actual HTTPS origin. The [install guide for coding assistants](../llms-install.md#4-connect-assistants) includes CLI commands for other hosts.

- Claude web/desktop file uploads need your server hostname in Claude's Settings > Capabilities > allowed domains. Without that, uploads fail with 403 even when text packets work.
- ChatGPT's custom MCP server/plugin availability depends on the plan or workspace. Follow the Connect page for the ChatGPT and Codex app route, rather than assuming the Codex CLI command configures the app.
- Repository plugin manifests point at `https://threadpacket.com/mcp`. Replace that with your own `/mcp` URL before using them for a private install; see [the plugin package](../plugin/README.md).

## Configuration

### Files

Default files live in Workers KV (`FILES`). Cloudflare's free allowance includes 1 GB storage and 1,000 writes per day; KV's 25 MiB value limit matches Threadpacket's per-file limit. Free-plan quotas still apply.

R2 is optional for larger workloads, not part of onboarding. It requires enabling R2 with a payment method. To use it, create a bucket and bind it as `BLOBS` instead of, or alongside, KV:

```jsonc
"r2_buckets": [{ "binding": "BLOBS", "bucket_name": "threadpacket-attachments" }]
```

`FILE_STORE=kv` or `FILE_STORE=r2` selects explicitly. If unset, the Worker uses R2 when bound, otherwise KV. Switching stores does not migrate existing files: copy them deliberately or let their packets expire first. The common adapter contract is `BlobStore` in [`src/store/blobs.ts`](../src/store/blobs.ts).

### URL and optional variables

By default `PUBLIC_URL` is unset and the Worker uses the request's origin as its OAuth issuer. `wrangler.jsonc` has no required `vars`. Optional settings can be kept under `vars` in your deployment config; preserve them on updates.

| Setting | Purpose |
|---|---|
| `PUBLIC_URL` | Pin one public HTTPS origin, with no trailing slash, when using several addresses. Changing it signs assistants out. |
| `FILE_STORE` | Select `kv` or `r2`. |
| `MAX_ATTACHMENT_BYTES` | Per-file limit, default 25 MiB. |
| `IMPORT_HOST_ALLOWLIST` | Host allowlist for server-side file imports (ChatGPT attachments), comma-separated, `*.` for subdomains. Empty: remote imports disabled. |
| `THREADPACKET_UPDATE_CHECK=off` | Disable the daily update check. |
| `THREADPACKET_ENV=dev` | Local development only, never production. |

### Sign-in and schema

The Worker publishes OAuth metadata, supports RFC 7591 client registration and HTTPS client metadata documents, uses PKCE S256, and issues ES256 access tokens (8 hours) with rotating refresh tokens (30 days). The issuer is the public origin; the audience is that origin plus `/mcp`. HTTPS client metadata is fetched with no redirects, a 5 KB limit and a 5-second timeout, and cached for a day. Loopback redirect ports may vary under RFC 8252.

The signing key is generated on first use and stored in D1 (`oauth_keys`) unless `OAUTH_SIGNING_JWK` supplies an ES256 private JWK. Replacing the key or changing the public origin invalidates existing assistant authentication.

Deploy applies D1 migrations before the Worker. New databases start from `migrations/0001_schema.sql`; later changes use subsequent numbered migrations. Older installations retain their historical migration records. Do not delete migration history to force a retry.

## Updates and recovery

Use the **same deployment clone**:

1. Keep your gitignored `wrangler.local.jsonc` in place (it holds your D1 database ID, KV namespace ID and any custom variables).
2. Run `git pull --ff-only`.
3. Run `npm install`, then `npm run deploy`.
4. Open your console's Ops page and check the version and health. Confirm an existing assistant can still read its inbox.

`npm run deploy` builds assets, applies migrations and deploys using your existing bindings. It does not provision a fresh database or reseed members. The console's Ops page reports available updates.

For a lost access code, reset it in Members or run `npm run member:add -- tim` from the configured clone. This is an intentional rotation, not a way to retrieve the old code. For a failed setup, read the failing Wrangler step, check account and bindings, and repair that cause. **Teardown is not a normal retry step.**

### Optional destructive removal

Only when you intend to permanently remove the deployment, run `npm run teardown` from its configured clone. It deletes the named Worker, D1 database and KV namespace or R2 bucket from the authenticated account. Members, packets and files are lost. It asks you to type the Worker name; Wrangler asks before deleting the Worker too. Already-missing resources are skipped; other failures stop the run. Review the account and all targets before confirming. This is not required for updates, new members or code resets.

## Operations

- Cleanup runs hourly at minute 17: staged/failed uploads older than 24 hours, ready unattached files after 7 days, packets expired or revoked over 7 days ago, and expired tickets. Each run is bounded to 5 batches of 200 rows per kind; backlog continues on the next run. Ops can trigger cleanup too.
- The daily update check sends a random instance ID, version and coarse usage buckets, as described in [the README](../README.md#update-check). `THREADPACKET_UPDATE_CHECK=off` disables it. `UPDATE_CHECK_URL` changes the receiver; `UPDATE_CHECK_RECEIVER=1` is for an intentional receiving deployment.
- `THREADPACKET_MODE=control` belongs to the project's hosted service (threadpacket.com), adding team signup, invitations by link, team consoles and operator views. Leave it unset for a private installation.
- Invocation logs are disabled because URLs can contain upload/download tickets. Application errors use route templates, not signed URLs. Console activity does not expose briefs, filenames, codes or tokens.
- Limits include 25 MiB per file, 10 files per packet and 50 unattached files per account. A private install has no per-request rate limit unless you bind Cloudflare's rate limiter as `MEMBER_LIMITER`: it then limits each signed-in person on `/mcp` and `/v1`. Add to `wrangler.jsonc`: `"ratelimits": [{ "name": "MEMBER_LIMITER", "namespace_id": "1001", "simple": { "limit": 120, "period": 60 } }]`. A WAF rate-limiting rule per IP suits the browser pages (`/login`, `/authorize`), not `/mcp` or `/oauth/*`: claude.ai and ChatGPT call those from shared servers, so one IP stands for many of their users.
- Cloudflare's Browser Integrity Check returns 403 with error code 1010 to some default HTTP clients, such as Python's urllib, before the Worker runs. If no Worker event appears, check this before diagnosing member authentication. On a custom domain, turn it off under Security > Settings, or for some paths with a configuration rule. On `workers.dev` it cannot be turned off: use curl or another HTTP client there.

For read-only deployment checks, replace `YOUR_URL` below with the actual HTTPS origin:

```sh
curl YOUR_URL/.well-known/oauth-protected-resource
curl YOUR_URL/.well-known/oauth-authorization-server
curl -i -X POST YOUR_URL/mcp
```

The metadata should name your own origin; an unauthenticated MCP POST should return 401 with a `WWW-Authenticate` header referencing resource metadata. A GET on `/mcp` returns 405: the Worker keeps no session and sends no server-initiated messages, and that answer stops MCP clients from reopening an event stream every second. These checks alone do not prove an authenticated packet round trip works.
