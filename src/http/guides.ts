import type { Config } from "../env";
import { GITHUB_URL } from "./header";
import { claudeInstallLink, inClaudeDirectory } from "./meta";

export interface Guide {
  slug: string;
  path: string;
  title: string;
  heading: string;
  description: string;
  updated: string;
  body: (cfg: Config) => string;
}

export const GUIDES: readonly Guide[] = [
  {
    slug: "claude-code-to-codex",
    path: "/guides/claude-code-to-codex",
    title: "Move Context and Files Between Claude Code and Codex · Threadpacket",
    heading: "Move context and files between Claude Code and Codex",
    description:
      "Hand off a structured brief, diffs, logs, and screenshots from Claude Code to Codex, Cursor, or Hermes without copy-pasting or syncing temp folders.",
    updated: "29 November 2026",
    body: (cfg) => `---
title: Move context and files between Claude Code and Codex
description: Hand off a structured brief, diffs, logs, and screenshots from Claude Code to Codex, Cursor, or Hermes without copy-pasting or syncing temp folders.
canonical: ${cfg.publicUrl}/guides/claude-code-to-codex
---

# Move context and files between Claude Code and Codex

Many developers plan or implement a feature in **Claude Code**, then switch to **Codex** or **Cursor** for a second pass, code review, or test fix, or run **Hermes** on a Mac mini or VPS and pick up the output on a laptop. Copying a summary into a scratch file loses what was ruled out and leaves screenshots, logs, and PDFs behind.

Threadpacket is an open-source remote MCP server (\`${cfg.mcpResource}\`) built for that exact handoff. One agent writes a short brief (purpose, decisions, what was ruled out, constraints, next step, open questions) and attaches the original files byte for byte. The next agent reads the same brief and opens the same files.

## Set up both tools once

Connect Threadpacket in both assistants with the same username and access code (no email, phone number, or Google login):

1. **Claude Code:** run this command, then run \`/mcp\`, choose **threadpacket**, select **Authenticate**, and choose **Create a team** on the sign-in page. Save the access code it shows once.
   \`\`\`sh
   claude mcp add --transport http --scope user threadpacket ${cfg.mcpResource}
   \`\`\`
2. **Codex CLI:** run these commands and sign in with the same username and access code. (If you use the Codex desktop app, add Threadpacket under ChatGPT once and it syncs automatically.)
   \`\`\`sh
   codex mcp add threadpacket --url ${cfg.mcpResource}
   codex mcp login threadpacket
   \`\`\`
3. **Cursor or Hermes:** in Cursor, add \`${cfg.mcpResource}\` as a remote MCP server. In Hermes, install the catalog plugin with the command below. Full steps for every client are on [Assistant setup](/connect).
   \`\`\`sh
   hermes plugins install threadpacket
   \`\`\`

## Hand off a task with files

1. In **Claude Code**, say: “Send myself a packet with \`retry-plan.md\` and \`failing-run.log\`.” Claude Code writes the brief, uploads the original file bytes (any type, up to 25 MiB each, SHA-256 checked), and returns a packet id.
2. Open **Codex** (or Cursor) and say: “Continue my packet.” Codex reads the exact brief, opens the attached files, and starts on the next step with full context.
3. Working with a teammate? Say “Invite anna to Threadpacket” once, then “Send a packet to anna with the plan and the failing log.” You see when her assistant picks it up.

## Why a packet instead of shared memory or temp files

- **Task-scoped, not a workspace:** one prepared handoff for the job at hand, not another note-taking tool or noisy long-term memory store.
- **Original binary files:** screenshots, logs, PDFs, CSVs, and ZIPs arrive verbatim without stuffing base64 through chat history.
- **Private and ephemeral:** 7-day auto-delete by default, zero AI model calls on the server, and MIT open source on [GitHub](${GITHUB_URL}) if you want to self-host on your own Cloudflare account.

Ready to try it? Open [Assistant setup](/connect) and send your first packet in under a minute.
`,
  },
  {
    slug: "claude-to-chatgpt",
    path: "/guides/claude-to-chatgpt",
    title: "Hand Off Claude Context and PDFs to ChatGPT · Threadpacket",
    heading: "Hand off Claude context and PDFs to ChatGPT",
    description:
      "Send a structured brief and original PDFs, images, or docs from Claude to ChatGPT (your own account or a teammate's) without pasting summaries or re-uploading files.",
    updated: "29 November 2026",
    body: (cfg) => `---
title: Hand off Claude context and PDFs to ChatGPT
description: Send a structured brief and original PDFs, images, or docs from Claude to ChatGPT (your own account or a teammate's) without pasting summaries or re-uploading files.
canonical: ${cfg.publicUrl}/guides/claude-to-chatgpt
---

# Hand off Claude context and PDFs to ChatGPT

When you work through a spec, contract, research memo, or set of PDFs in **Claude** and want to continue in **ChatGPT** (either for a second opinion or because your teammate or partner uses ChatGPT), copying chat text into a messenger and re-uploading every attachment breaks the thread.

Threadpacket connects both assistants to one ephemeral mailroom (\`${cfg.mcpResource}\`). Claude packs the decisions and the original files into a packet, and ChatGPT picks up the exact same brief and files on demand.

## Connect Claude and ChatGPT

1. **Add Threadpacket to Claude:** ${inClaudeDirectory(cfg.mcpResource) ? `open [Threadpacket in Claude's connector directory](${claudeInstallLink(cfg.mcpResource)}) and select **Connect to Claude** or **Add**, whichever Claude shows.` : `open [Add to Claude](${claudeInstallLink(cfg.mcpResource)}) to open Claude's custom connector form with the name and server address prefilled, select **Continue** and **Add**, then **Connect**.`} Choose **Create a team** if you are new and save your access code once.
2. **Enable file uploads from Claude:** add \`${new URL(cfg.publicUrl).host}\` to allowed domains under Claude's Settings > Capabilities, or upload files in [Packets](/packets) from your browser or phone and ask Claude to attach them by name.
3. **Add Threadpacket to ChatGPT:** open ChatGPT Plugins, add \`${cfg.mcpResource}\` as a custom MCP server with OAuth, install it from personal plugins, and sign in with your username and access code. Full steps for both apps are on [Assistant setup](/connect).

## Send a packet from Claude and pick it up in ChatGPT

1. In **Claude**, say: “Send a packet to anna with \`spec.pdf\` and \`notes.md\`” (or “Send myself a packet” to move to your own ChatGPT).
2. If your teammate is not on your team yet, ask Claude to “Invite anna to Threadpacket.” It returns a single-use link valid for 7 days. Opening that link shows any waiting packet directly in her browser before she even connects an assistant.
3. In **ChatGPT**, say: “Continue the packet from joe” (or “Continue my packet”). ChatGPT reads the brief and downloads the original PDFs, and the sender sees when and in which assistant the packet was picked up.

## Built for privacy

- **No email, phone number, or Google login:** accounts use only a username and an access code.
- **Zero AI inside:** Threadpacket stores what your assistant sends byte for byte and makes no model calls.
- **Short-lived:** packets are auto-deleted after 7 days by default and can be revoked at any time.
- **Open source:** inspect the code or self-host on Cloudflare's free plan from [GitHub](${GITHUB_URL}).

Start on [Assistant setup](/connect).
`,
  },
  {
    slug: "remote-mcp-oauth-cloudflare",
    path: "/guides/remote-mcp-oauth-cloudflare",
    title: "Built-in OAuth 2.1 for Remote MCP Servers on Cloudflare Workers · Threadpacket",
    heading: "Built-in OAuth 2.1 and file transfer for remote MCP servers on Cloudflare Workers",
    description:
      "How Threadpacket runs a 5-tool Streamable HTTP MCP server with built-in OAuth 2.1 (DCR, Client ID Metadata Documents, PKCE) and 10 MiB file transfers on Cloudflare Workers.",
    updated: "29 November 2026",
    body: (cfg) => `---
title: Built-in OAuth 2.1 and file transfer for remote MCP servers on Cloudflare Workers
description: How Threadpacket runs a 5-tool Streamable HTTP MCP server with built-in OAuth 2.1 (DCR, Client ID Metadata Documents, PKCE) and 10 MiB file transfers on Cloudflare Workers.
canonical: ${cfg.publicUrl}/guides/remote-mcp-oauth-cloudflare
---

# Built-in OAuth 2.1 and file transfer for remote MCP servers on Cloudflare Workers

Shipping a remote Streamable HTTP MCP server that works across **Claude**, **ChatGPT**, **Claude Code**, **Codex**, **Cursor**, and **Hermes** runs into two hard problems right away: OAuth 2.1 client differences and moving real binary files without pushing base64 through JSON-RPC.

Threadpacket solves both inside a single MIT-licensed Cloudflare Worker with zero external identity providers and zero AI calls. The full source code is on [GitHub](${GITHUB_URL}).

## 1. Built-in OAuth 2.1 with zero external IdP

Instead of wiring Auth0 or Stytch, the Worker serves its own OAuth 2.1 authorization server backed by D1:

- **Discovery:** \`POST /mcp\` without a bearer token returns \`401\` with \`WWW-Authenticate: Bearer resource_metadata="..."\` pointing to RFC 9728 protected-resource metadata and RFC 8414 authorization-server metadata.
- **Client registration:** supports both RFC 7591 dynamic client registration (\`/oauth/register\`, used by Codex, Cursor, and Hermes) and HTTPS **Client ID Metadata Documents** (used by Claude and ChatGPT).
- **Tokens and PKCE:** enforces PKCE \`S256\`, signs 1-hour ES256 JWT access tokens scoped to \`aud: ${cfg.mcpResource}\`, and issues 30-day rotating refresh tokens stored as hashes in D1.
- **Minimal identity:** users sign in with a username and a PBKDF2-hashed access code, with no email address, phone number, or third-party login. See the full protocol spec in [auth.md](/auth.md).

## 2. Six focused tools, not fifty

Keeping the tool surface small prevents context bloat across clients:

- \`threadpacket_send\`, \`threadpacket_inbox\`, \`threadpacket_read\`, \`threadpacket_upload_url\`, \`threadpacket_revoke\`. Invitations are console-only, in the console at /console/members.
- Reading a packet records the pickup receipt (assistant name and timestamp) on the recipient's first \`threadpacket_read\`, with no extra acknowledge tool to forget.

## 3. Byte-for-byte 10 MiB files without base64 in JSON-RPC

- **Local uploads (Claude Code, Codex, Claude, Hermes):** \`threadpacket_upload_url\` mints a single-use 15-minute \`PUT /v1/uploads/:id?ticket=...\` URL. The client streams raw bytes directly to R2 (or Workers KV on self-hosted free-tier installs), hashed with SHA-256 on arrival.
- **Remote imports (ChatGPT):** the Worker imports the original bytes with redirect refusal and strict size bounds.
- **Reads:** text and Markdown return inline; PNG and JPEG return as image content; PDFs, Office files, and ZIPs return a 10-minute verified download URL plus the SHA-256 digest.

## Try it or self-host on Cloudflare's free plan

Use the free hosted service at [Assistant setup](/connect), or deploy a private Worker, D1 database, and KV file store to your own Cloudflare account in one minute from [GitHub](${GITHUB_URL}).
`,
  },
];

export const GUIDE_PATHS: readonly string[] = ["/guides", ...GUIDES.map((g) => g.path)];

export function guideBySlug(slug: string): Guide | undefined {
  return GUIDES.find((g) => g.slug === slug);
}

export function guidesIndexMd(cfg: Config): string {
  const items = GUIDES.map((g) => `- [${g.heading}](${g.path}): ${g.description}`).join("\n");
  return `---
title: Threadpacket guides
description: Practical guides for moving context and original files between Claude Code, Codex, Cursor, Claude, ChatGPT, and Hermes with Threadpacket MCP.
canonical: ${cfg.publicUrl}/guides
---

# Guides

Practical walkthroughs for moving briefs and original files between AI agents, and how Threadpacket works under the hood.

${items}

Ready to connect your assistants? Open [Assistant setup](/connect) or inspect the MIT source on [GitHub](${GITHUB_URL}).
`;
}

export function guideJsonLd(cfg: Config, g: Guide): string {
  const data = {
    "@context": "https://schema.org",
    "@type": "TechArticle",
    headline: g.heading,
    description: g.description,
    url: `${cfg.publicUrl}${g.path}`,
    author: { "@type": "Person", name: "Eugene Olshenbaum" },
    publisher: { "@type": "Organization", name: "Threadpacket", url: `${cfg.publicUrl}/` },
    mainEntityOfPage: `${cfg.publicUrl}${g.path}`,
  };
  return `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>`;
}
