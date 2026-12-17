import { handleOf } from "./tenant";

/** The member the fleet bridge signs in as; its packets and tools are narrower than a person's. */
export const FLEET_BRIDGE_HANDLE = "fleet-bridge";

/** Whether a token subject is the fleet bridge (a tenant-qualified identity included). */
export function isFleetBridge(subject: string): boolean {
  return handleOf(subject).trim().toLowerCase() === FLEET_BRIDGE_HANDLE;
}

/** MCP tools a member may see and call. `threadpacket_invite` is console-only: it is not in this list. */
export const MCP_TOOLS = [
  "threadpacket_send",
  "threadpacket_inbox",
  "threadpacket_read",
  "threadpacket_revoke",
  "threadpacket_upload_url",
] as const;

export type McpToolName = (typeof MCP_TOOLS)[number];

/** The fleet bridge may send, read its inbox and open packets and files; it may not revoke. */
export const FLEET_BRIDGE_TOOLS: readonly McpToolName[] = [
  "threadpacket_send",
  "threadpacket_inbox",
  "threadpacket_read",
  "threadpacket_upload_url",
];

/**
 * The tools one member may use. The built-in policy restricts the fleet bridge; MCP_TOOL_ALLOWLIST adds or
 * replaces restrictions by bare handle (not tenant-qualified), as JSON: {"anna":["threadpacket_inbox"]}.
 * An unknown tool name is ignored, so a typo cannot widen the list.
 */
export function allowedMcpTools(subject: string, configured: string | undefined, known: readonly string[] = MCP_TOOLS): string[] {
  const handle = handleOf(subject).trim().toLowerCase();
  const valid = new Set(known);
  if (configured) {
    try {
      const parsed: unknown = JSON.parse(configured);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const entry = Object.entries(parsed as Record<string, unknown>).find(([h]) => h.trim().toLowerCase() === handle)?.[1];
        if (Array.isArray(entry)) return entry.filter((t): t is string => typeof t === "string" && valid.has(t));
      }
    } catch {
      // Malformed MCP_TOOL_ALLOWLIST: the built-in policy still applies.
    }
  }
  return handle === FLEET_BRIDGE_HANDLE ? [...FLEET_BRIDGE_TOOLS] : [...known];
}
