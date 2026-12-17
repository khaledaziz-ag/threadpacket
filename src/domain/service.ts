import type { Config } from "../env";
import type { Principal } from "../auth/verify";
import type { BlobStore } from "../store/blobs";
import type { AttachmentRow, InboxFilter, InboxRow, PacketRow, PickupRow, PickupVia, Repository, TicketKind, TicketRow } from "../store/repository";
import { AttachmentUnavailable, UniqueViolation } from "../store/repository";
import { ThreadpacketError } from "./errors";
import { declaredUploadType, detectType } from "./filetypes";
import { base64url, newAttachmentId, newPacketId, newTicketToken, nowIso, plusMs, sha256Hex } from "./ids";
import { handleOf, isTeam, qualify, shownRecipient, teamOf, tenantOf } from "./tenant";
import { isFleetBridge } from "./policy";

export interface SendInput {
  title: string;
  brief: string;
  to?: string;
  attachment_ids: string[];
  idempotency_key: string;
  expires_in_hours?: number;
  /** References used for the idempotency hash when attachments are created during the request (host imports). */
  hash_refs?: string[];
}

export interface AttachmentDescriptor {
  attachment_id: string;
  filename: string;
  mime_type: string | null;
  size: number | null;
  sha256: string | null;
  state: AttachmentRow["state"];
}

export interface PacketSummary {
  packet_id: string;
  from: string;
  to: string;
  title: string;
  created_at: string;
  expires_at: string;
}

export interface SendResult extends PacketSummary {
  attachments: AttachmentDescriptor[];
  replayed: boolean;
}

export interface PacketView extends PacketSummary {
  brief: string;
  attachments: AttachmentDescriptor[];
}

export interface HostFile {
  download_url: string;
  file_id: string;
  mime_type?: string;
  file_name?: string;
}

/** A file of the caller's that no packet carries yet: uploaded in Packets or by an assistant. */
export interface UnsentFile {
  attachment_id: string;
  filename: string;
  mime_type: string | null;
  size: number | null;
  uploaded_at: string;
  /** The note typed in Packets, if any. */
  note: string | null;
  /** Uploaded in Packets (browser) or by an assistant. */
  via: "browser" | "assistant";
}

/** Where a file came from and the uploader's note, from attachments.provenance (JSON). */
export const WEB_PROVENANCE = "web";
const fromBrowser = (a: AttachmentRow): boolean => {
  try {
    return a.provenance !== null && (JSON.parse(a.provenance) as { via?: string }).via === WEB_PROVENANCE;
  } catch {
    return false;
  }
};
export function webNote(a: AttachmentRow): string | null {
  try {
    const p = a.provenance ? (JSON.parse(a.provenance) as { via?: string; note?: unknown }) : null;
    return p?.via === WEB_PROVENANCE && typeof p.note === "string" && p.note ? p.note : null;
  } catch {
    return null;
  }
}

const unsent = (a: AttachmentRow): UnsentFile => ({
  attachment_id: a.id,
  filename: a.filename,
  mime_type: a.mime_type,
  size: a.size,
  uploaded_at: a.ready_at ?? a.created_at,
  note: webNote(a),
  via: fromBrowser(a) ? "browser" : "assistant",
});

/** A name as people say it: no folders, case and surrounding space ignored. */
const nameKey = (name: string): string => (name.split(/[\\/]/).pop() ?? "").trim().toLowerCase();

/** "lease.pdf" numbered 2 is "lease (2).pdf"; a name without an extension gets the number at the end. At most 255 characters. */
export function numberedName(name: string, n: number): string {
  const dot = name.lastIndexOf(".");
  const [base, ext] = dot > 0 && name.length - dot <= 16 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  const suffix = ` (${n})`;
  return `${base.slice(0, 255 - suffix.length - ext.length)}${suffix}${ext}`;
}

/** A recipient's assistant picking the packet up (its first threadpacket_read, with the assistant's name), or the recipient's first open in the browser. */
export interface Pickup {
  /** The reader's handle. */
  by: string;
  via: PickupVia;
  /** The assistant's name, for via "assistant", when known. */
  client: string | null;
  at: string;
}

/**
 * Who got a packet, as the viewer may see it. Its sender sees every recipient's pickups and the recipients with
 * none yet (`waiting`); a recipient sees only their own pickups.
 */
export interface Delivery {
  pickups: Pickup[];
  waiting: string[];
}

/** A live packet as Packets lists it: who sent it to whom, when it expires, its files, and who picked it up. */
export type PacketWithFiles = PacketSummary & Delivery & { attachments: AttachmentDescriptor[]; sent_via: string | null };

/** An assistant's registered name, unless it is a generic one that says nothing. */
export const assistantName = (name: string | null): string | null => {
  const n = (name ?? "").trim().slice(0, 60);
  return n && !/^(an )?mcp client$/i.test(n) ? n : null;
};

/** Longest note Packets stores with an upload. */
export const MAX_NOTE_CHARS = 200;

export const describe = (a: AttachmentRow): AttachmentDescriptor => ({
  attachment_id: a.id,
  filename: a.filename,
  mime_type: a.mime_type,
  size: a.size,
  sha256: a.sha256,
  state: a.state,
});

/** People see handles; the stored identities may carry a tenant prefix (src/domain/tenant.ts). */
const summary = (p: PacketRow): PacketSummary => ({
  packet_id: p.id,
  from: handleOf(p.owner),
  to: shownRecipient(p.recipient ?? p.owner),
  title: p.title,
  created_at: p.created_at,
  expires_at: p.expires_at,
});

/**
 * Empty means the sender; "team", "all" and "*" mean every member of the sender's tenant; any other name is a
 * member handle (lower case) in that tenant. The result is a stored identity (tenant-qualified where the owner is).
 */
export function normalizeRecipient(owner: string, to?: string): string {
  if (!to || !to.trim()) return owner;
  const raw = to.trim().replace(/^@/, "");
  const tenant = tenantOf(owner);
  const lower = raw.toLowerCase();
  if (raw === "*" || lower === "team" || lower === "all") return teamOf(tenant);
  const qualified = qualify(tenant, handleOf(lower) === lower ? lower : handleOf(lower));
  return qualified === owner ? owner : qualified;
}

export function encodeCursor(row: InboxRow): string {
  return base64url(new TextEncoder().encode(`${row.created_at}|${row.id}`));
}

export function decodeCursor(cursor: string): { created_at: string; id: string } {
  try {
    const padded = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const text = atob(padded);
    const i = text.lastIndexOf("|");
    if (i <= 0) throw new Error("bad");
    return { created_at: text.slice(0, i), id: text.slice(i + 1) };
  } catch {
    throw new ThreadpacketError("invalid_input", "cursor is not valid");
  }
}

export class ThreadpacketService {
  constructor(
    private readonly repo: Repository,
    private readonly blobs: BlobStore,
    readonly cfg: Config,
  ) {}

  // ---- packets -----------------------------------------------------------

  async requestHash(input: SendInput): Promise<string> {
    // Deduplicated like send() does, so [a, a] and [a] are the same request.
    const refs = [...new Set(input.hash_refs ?? input.attachment_ids)].sort();
    const to = input.to?.trim();
    const tuple = to
      ? [input.title, input.brief, refs, input.expires_in_hours ?? null, normalizeRecipient("", to)]
      : [input.title, input.brief, refs, input.expires_in_hours ?? null];
    return sha256Hex(JSON.stringify(tuple));
  }

  /**
   * Returns the already-published packet for this idempotency key, or null. Throws on a conflicting reuse,
   * and when that packet was revoked or has expired: the recipient cannot read it, so it is not a success.
   */
  async findReplay(owner: string, input: SendInput): Promise<SendResult | null> {
    const existing = await this.repo.getPacketByIdempotencyKey(owner, input.idempotency_key);
    if (!existing) return null;
    const hash = await this.requestHash(input);
    if (existing.request_hash !== hash) {
      throw new ThreadpacketError(
        "idempotency_conflict",
        `idempotency_key "${input.idempotency_key}" was already used for a different packet (${existing.id}); choose a new key`,
      );
    }
    const again = "; to send it again, use a new idempotency_key";
    if (existing.revoked_at) {
      throw new ThreadpacketError("revoked", `idempotency_key "${input.idempotency_key}" already sent packet ${existing.id}, which was revoked at ${existing.revoked_at}${again}`);
    }
    if (existing.expires_at <= nowIso()) {
      throw new ThreadpacketError("expired", `idempotency_key "${input.idempotency_key}" already sent packet ${existing.id}, which expired at ${existing.expires_at}${again}`);
    }
    const atts = await this.repo.getPacketAttachments(existing.id);
    return { ...summary(existing), attachments: atts.map(describe), replayed: true };
  }

  /**
   * Sends a packet with attachments named in other ways than by id: files that the host passes as download URLs
   * (OpenAI `files`), and file names of the caller's unsent files (`names`, see resolveNames). The request,
   * every URL and any earlier send with the same key are checked first, so a retry of a sent request returns
   * that packet even though its files are no longer unsent. Files imported by a call that does not publish them
   * (an error, or a concurrent identical call that won) are deleted at once.
   */
  async sendWithImports(principal: Principal, input: SendInput, files: HostFile[], host: string, names: string[] = []): Promise<SendResult> {
    if (files.length === 0 && names.length === 0) return this.send(principal, input);
    const keys = [...new Set(names.map(nameKey))];
    const withRefs: SendInput = { ...input, hash_refs: [...input.attachment_ids, ...files.map((f) => `file:${f.file_id}`), ...keys.map((k) => `name:${k}`)] };
    this.validateSend(withRefs, files.length + keys.length);
    for (const f of files) this.validateImportUrl(f.download_url);
    await this.recipientFor(principal.subject, input.to);
    const replay = await this.findReplay(principal.subject, withRefs);
    if (replay) return replay;
    const named = await this.resolveNames(principal.subject, names);
    const imported: AttachmentRow[] = [];
    let result: SendResult | null = null;
    try {
      for (const f of files) imported.push(await this.importHostFile(principal, f, host));
      result = await this.send(principal, { ...withRefs, attachment_ids: [...input.attachment_ids, ...named, ...imported.map((a) => a.id)] });
      return result;
    } finally {
      if (!result || result.replayed) await this.discardUnattached(imported);
    }
  }

  /**
   * Turns file names into the ids of the caller's unsent files. Only the caller's own files are searched, never
   * a teammate's. Each name must match exactly one file (case ignored); otherwise nothing is sent and the error
   * lists the candidates, so the assistant can ask which one. It never picks the most recent of several.
   */
  async resolveNames(owner: string, names: string[]): Promise<string[]> {
    if (names.length === 0) return [];
    const files = await this.repo.listUnsentAttachments(owner, 100);
    const line = (a: AttachmentRow) => {
      const note = webNote(a);
      return `${a.id} "${a.filename}" (${a.size ?? "?"} bytes, uploaded ${a.ready_at ?? a.created_at}${note ? `, note: ${JSON.stringify(note)}` : ""})`;
    };
    const ids: string[] = [];
    for (const name of names) {
      const key = nameKey(name);
      const matches = files.filter((a) => a.filename.toLowerCase() === key);
      if (matches.length === 1) {
        ids.push(matches[0]!.id);
        continue;
      }
      const shown = JSON.stringify(name.trim());
      if (matches.length === 0) {
        const list = files.slice(0, 10).map(line);
        throw new ThreadpacketError(
          "not_found",
          `attachment_names: none of your unsent files is named ${shown}. Nothing was sent. ` +
            (list.length
              ? `Your unsent files: ${list.join("; ")}. Pass the right one in attachment_ids, or ask the user to upload the file at ${this.cfg.publicUrl}/packets.`
              : `You have no unsent files. Ask the user to upload it at ${this.cfg.publicUrl}/packets, or upload it with threadpacket_upload_url.`),
        );
      }
      throw new ThreadpacketError(
        "ambiguous",
        `attachment_names: ${shown} matches ${matches.length} of your unsent files. Nothing was sent. Ask the user which one they mean, then pass its id in attachment_ids: ${matches.map(line).join("; ")}.`,
      );
    }
    return ids;
  }

  /** Deletes files that no packet links. A file that a packet does link is left alone. Best effort: cleanup takes what remains. */
  private async discardUnattached(rows: AttachmentRow[]): Promise<void> {
    for (const a of rows) {
      try {
        if (await this.repo.claimUnattachedForDeletion(a.id, null)) await this.dropClaimed(a);
      } catch {
        // Left for the scheduled cleanup.
      }
    }
  }

  /** Deletes the bytes and the row of an attachment that this caller has claimed for deletion. */
  private async dropClaimed(a: AttachmentRow): Promise<void> {
    await this.blobs.delete(a.blob_key);
    await this.repo.deleteClaimedAttachment(a.id);
  }

  async send(principal: Principal, input: SendInput): Promise<SendResult> {
    const owner = principal.subject;
    this.validateSend(input);
    const recipient = await this.recipientFor(owner, input.to);
    const replay = await this.findReplay(owner, input);
    if (replay) return replay;

    const ids = [...new Set(input.attachment_ids)];
    const rows = await this.repo.getAttachmentsByIds(owner, ids);
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const id of ids) {
      const a = byId.get(id);
      if (!a || a.claim === "delete") throw new ThreadpacketError("not_found", `attachment ${id} not found`);
      if (a.state !== "ready") {
        throw new ThreadpacketError("attachment_not_ready", `attachment ${id} is ${a.state}${a.fail_reason ? ` (${a.fail_reason})` : ""}; upload it fully before sending`);
      }
    }

    const now = new Date();
    // The fleet bridge is an unmanned integration: its packets expire in a week unless it says otherwise.
    const hours = input.expires_in_hours ?? (isFleetBridge(owner) ? this.cfg.fleetBridgeDefaultExpiryHours : this.cfg.defaultExpiryHours);
    const packet: PacketRow = {
      id: newPacketId(),
      owner,
      recipient,
      title: input.title,
      brief: input.brief,
      created_at: now.toISOString(),
      expires_at: plusMs(hours * 3_600_000, now),
      revoked_at: null,
      idempotency_key: input.idempotency_key,
      request_hash: await this.requestHash(input),
      sent_via: await this.clientLabel(principal.clientId),
    };
    try {
      await this.repo.createPacket(packet, ids);
    } catch (e) {
      if (e instanceof UniqueViolation) {
        const again = await this.findReplay(owner, input);
        if (again) return again;
      }
      if (e instanceof AttachmentUnavailable) {
        throw new ThreadpacketError("not_found", "an attachment stopped being available while sending (it was removed as unused); upload it again");
      }
      throw e;
    }
    return { ...summary(packet), attachments: ids.map((id) => describe(byId.get(id)!)), replayed: false };
  }

  /** `pendingFiles`: host files still to be imported, which will become attachments too. */
  private validateSend(input: SendInput, pendingFiles = 0): void {
    const { cfg } = this;
    if (!input.title.trim()) throw new ThreadpacketError("invalid_input", "title is empty");
    if (input.title.length > cfg.maxTitleChars) throw new ThreadpacketError("invalid_input", `title longer than ${cfg.maxTitleChars} characters`);
    if (!input.brief.trim()) throw new ThreadpacketError("invalid_input", "brief is empty");
    if (input.brief.length > cfg.maxBriefChars) throw new ThreadpacketError("invalid_input", `brief longer than ${cfg.maxBriefChars} characters`);
    if (input.to !== undefined) {
      const r = input.to.trim();
      if (!r || r.length > 128 || /[\u0000-\u001f\u007f]/.test(r)) {
        throw new ThreadpacketError("invalid_input", "to must be 1..128 printable characters");
      }
    }
    if (!input.idempotency_key.trim() || input.idempotency_key.length > 128) throw new ThreadpacketError("invalid_input", "idempotency_key must be 1..128 characters");
    if (input.attachment_ids.length + pendingFiles > cfg.maxAttachmentsPerPacket) throw new ThreadpacketError("invalid_input", `more than ${cfg.maxAttachmentsPerPacket} attachments`);
    const h = input.expires_in_hours;
    if (h !== undefined && (!Number.isInteger(h) || h < 1 || h > cfg.maxExpiryHours)) {
      throw new ThreadpacketError("invalid_input", `expires_in_hours must be an integer from 1 to ${cfg.maxExpiryHours}`);
    }
  }

  /**
   * The recipient a send stores: the sender, a member handle, or "*" for every member. The team is the members
   * table: only the operator adds members, so "team" never reaches a stranger.
   */
  private async recipientFor(owner: string, to?: string): Promise<string> {
    const r = normalizeRecipient(owner, to);
    if (r === owner) return owner;
    if (!isTeam(r) && !(await this.repo.isMember(r))) {
      const mates = (await this.repo.listTenantMembers(tenantOf(owner))).filter((m) => m !== owner).map(handleOf);
      const said = to?.trim() ?? "";
      const invite = (await this.repo.isAdmin(owner))
        ? `If "${said}" is someone new, ask the user whether to invite them. Only if they agree: invite them in the console (Members page), then send this packet again to the new username, and give the user the invitation link to forward. Opening it shows them this packet in their browser, with no assistant needed.`
        : `If "${said}" is someone new, only the team's admin can invite them: tell the user to ask their admin.`;
      throw new ThreadpacketError(
        "invalid_input",
        mates.length
          ? `to: "${said}" is not on the user's team. Teammates: ${mates.join(", ")}. If the user meant one of them, pass that username, or "team" for everyone; if unsure which, ask the user. ${invite}`
          : `to: "${said}" is not on the user's team, and they have no teammates yet. Omit to to send to themselves. ${invite}`,
      );
    }
    return r;
  }

  /** The sender, the named recipient, or for a team packet every member of that tenant. */
  private canAccessPacket(subject: string, p: PacketRow): boolean {
    const recipient = p.recipient ?? p.owner;
    return p.owner === subject || recipient === subject || recipient === teamOf(tenantOf(subject));
  }

  /** Whether this subject is one the packet was sent to: the named member, the sender of a packet to themselves, or a teammate for the team. */
  private isRecipient(subject: string, p: { owner?: string; recipient?: string | null }): boolean {
    const recipient = p.recipient ?? p.owner;
    if (recipient === subject) return true;
    return isTeam(recipient) && recipient === teamOf(tenantOf(subject)) && p.owner !== subject;
  }

  /** The name of the assistant behind an OAuth client, when it has a useful one. */
  private async clientLabel(clientId: string): Promise<string | null> {
    return clientId ? assistantName(await this.repo.clientName(clientId)) : null;
  }

  /** Who got each of these packets, from this subject's side (see Delivery). */
  private async deliveries(subject: string, rows: Array<{ id: string; owner?: string; recipient?: string | null }>): Promise<Map<string, Delivery>> {
    const all = await this.repo.getPickups(rows.map((r) => r.id));
    let team: string[] | null = null;
    const out = new Map<string, Delivery>();
    for (const r of rows) {
      const owner = r.owner ?? subject;
      const recipient = r.recipient ?? owner;
      const sent = owner === subject;
      const seen = all.filter((k) => k.packet_id === r.id && (sent || k.reader === subject));
      let waiting: string[] = [];
      if (sent && recipient !== subject) {
        const expected = isTeam(recipient) ? (team ??= await this.repo.listTenantMembers(tenantOf(subject))).filter((m) => m !== subject) : [recipient];
        const readers = new Set(seen.map((k) => k.reader));
        waiting = expected.filter((m) => !readers.has(m)).map(handleOf);
      }
      out.set(r.id, { pickups: seen.map((k) => ({ by: handleOf(k.reader), via: k.via, client: k.client, at: k.at })), waiting });
    }
    return out;
  }

  /**
   * Notes that a recipient opened the packet in the browser, the first time. The sender's own opens are not
   * noted. A failure here never stops the page.
   */
  private async noteOpened(principal: Principal, p: PacketRow): Promise<void> {
    if (!this.isRecipient(principal.subject, p)) return;
    try {
      await this.repo.recordPickup({ packet_id: p.id, reader: principal.subject, via: "browser", client: null, at: nowIso() });
    } catch (e) {
      console.error("opened not recorded", e);
    }
  }

  async inbox(
    principal: Principal,
    opts: { limit?: number; cursor?: string; filter?: InboxFilter },
  ): Promise<{ packets: (PacketSummary & Delivery & { attachment_count: number; sent_via: string | null })[]; next_cursor: string | null }> {
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 50);
    const cursor = opts.cursor ? decodeCursor(opts.cursor) : null;
    const rows = await this.repo.listInbox(principal.subject, nowIso(), limit + 1, cursor, opts.filter ?? "all");
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const got = await this.deliveries(principal.subject, page);
    return {
      packets: page.map((r) => ({
        packet_id: r.id,
        from: handleOf(r.owner ?? principal.subject),
        to: shownRecipient(r.recipient ?? r.owner ?? principal.subject),
        title: r.title,
        created_at: r.created_at,
        expires_at: r.expires_at,
        attachment_count: r.attachment_count,
        sent_via: r.sent_via ?? null,
        ...got.get(r.id)!,
      })),
      next_cursor: rows.length > limit && last ? encodeCursor(last) : null,
    };
  }

  /** Loads a packet the principal owns or received and that is still live. Other packets read as not found. */
  async livePacket(subject: string, packetId: string): Promise<PacketRow> {
    const p = await this.repo.getPacket(packetId);
    if (!p || !this.canAccessPacket(subject, p)) throw new ThreadpacketError("not_found", `packet ${packetId} not found`);
    if (p.revoked_at) throw new ThreadpacketError("revoked", `packet ${packetId} was revoked at ${p.revoked_at}`);
    if (p.expires_at <= nowIso()) throw new ThreadpacketError("expired", `packet ${packetId} expired at ${p.expires_at}`);
    return p;
  }

  /**
   * Reads a packet in the browser. `via` "browser" notes a recipient opening it in Packets; null records nothing (a
   * page that shows the packet to its sender, such as Revoke). An assistant's read is readInAssistant.
   */
  async read(principal: Principal, packetId: string, via: "browser" | null): Promise<PacketView> {
    const p = await this.livePacket(principal.subject, packetId);
    if (via) await this.noteOpened(principal, p);
    return this.viewOf(p);
  }

  /**
   * An assistant reads a packet. For a recipient that is the pickup: the sender sees it picked up, with the
   * assistant's name, the first time. `picked_up_at`: when, or undefined if the caller is not a recipient (they sent it).
   */
  async readInAssistant(principal: Principal, packetId: string): Promise<{ view: PacketView; picked_up_at: string | null | undefined }> {
    const p = await this.livePacket(principal.subject, packetId);
    const view = await this.viewOf(p);
    if (!this.isRecipient(principal.subject, p)) return { view, picked_up_at: undefined };
    return { view, picked_up_at: await this.notePickedUp(principal, p) };
  }

  /**
   * A recipient's assistant read the packet or one of its files: it is picked up, first time only, named after the
   * assistant. The time, or null if it could not be noted; a failure here never stops the read.
   */
  private async notePickedUp(principal: Principal, p: PacketRow): Promise<string | null> {
    try {
      const earlier = await this.ownPickup(principal.subject, p.id);
      if (earlier) return earlier.at;
      const at = nowIso();
      await this.repo.recordPickup({ packet_id: p.id, reader: principal.subject, via: "assistant", client: await this.clientLabel(principal.clientId), at });
      return (await this.ownPickup(principal.subject, p.id))?.at ?? at;
    } catch (e) {
      console.error("pickup not recorded", e);
      return null;
    }
  }

  /** An assistant reads one file of a packet. For a recipient that is the pickup too, as with the packet itself. */
  async readAttachmentInAssistant(principal: Principal, packetId: string, attachmentId: string): Promise<{ packet: PacketRow; attachment: AttachmentRow }> {
    const r = await this.readAttachment(principal, packetId, attachmentId);
    if (this.isRecipient(principal.subject, r.packet)) await this.notePickedUp(principal, r.packet);
    return r;
  }

  private async viewOf(p: PacketRow): Promise<PacketView> {
    const atts = await this.repo.getPacketAttachments(p.id);
    return { ...summary(p), brief: p.brief, attachments: atts.map(describe) };
  }

  /** This member's pickup of a packet in an assistant, if any. */
  private async ownPickup(subject: string, packetId: string): Promise<PickupRow | undefined> {
    return (await this.repo.getPickups([packetId])).find((k) => k.reader === subject && k.via === "assistant");
  }

  /** A live packet's sending assistant and who got it, for its page in Packets. */
  async delivery(principal: Principal, packetId: string): Promise<Delivery & { sent_via: string | null }> {
    const p = await this.livePacket(principal.subject, packetId);
    const got = (await this.deliveries(principal.subject, [p])).get(p.id)!;
    return { ...got, sent_via: p.sent_via ?? null };
  }

  /** The handles of the subject's teammates (their tenant's other members), sorted. */
  async teammates(principal: Principal): Promise<string[]> {
    return (await this.repo.listTenantMembers(tenantOf(principal.subject))).filter((m) => m !== principal.subject).map(handleOf);
  }

  /** The attachment must belong to this live packet; owning it through another packet is not enough. */
  async readAttachment(principal: Principal, packetId: string, attachmentId: string): Promise<{ packet: PacketRow; attachment: AttachmentRow }> {
    const packet = await this.livePacket(principal.subject, packetId);
    const attachment = await this.repo.getPacketAttachment(packet.id, attachmentId);
    if (!attachment || attachment.owner !== packet.owner) {
      throw new ThreadpacketError("not_found", `attachment ${attachmentId} is not part of packet ${packetId}`);
    }
    if (attachment.state !== "ready") throw new ThreadpacketError("attachment_not_ready", `attachment ${attachmentId} is ${attachment.state}`);
    return { packet, attachment };
  }

  async revoke(principal: Principal, packetId: string): Promise<{ packet_id: string; revoked_at: string }> {
    const p = await this.repo.getPacket(packetId);
    if (!p || !this.canAccessPacket(principal.subject, p)) throw new ThreadpacketError("not_found", `packet ${packetId} not found`);
    if (p.owner !== principal.subject && isTeam(p.recipient)) {
      throw new ThreadpacketError("invalid_input", `packet ${packetId} went to the whole team; only its sender can revoke it`);
    }
    if (p.revoked_at) return { packet_id: p.id, revoked_at: p.revoked_at };
    const at = nowIso();
    await this.repo.revokePacket(p.id, at);
    return { packet_id: p.id, revoked_at: at };
  }

  // ---- attachments -------------------------------------------------------

  private cleanFilename(name: string | undefined, fallback: string): string {
    const base = (name ?? "").split(/[\\/]/).pop()?.trim() ?? "";
    const safe = base.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 255);
    return safe && safe !== "." && safe !== ".." ? safe : fallback;
  }

  async createUpload(principal: Principal, input: { filename: string; mime_type?: string }, source: AttachmentRow["source"] = "upload", provenance: Record<string, unknown> | null = null): Promise<AttachmentRow> {
    // A full team or a full service is told now, before any bytes are sent.
    await this.checkStorage(principal.subject, 1);
    // Bounds the storage one account can hold outside packets. Not atomic: concurrent calls may pass it by a few.
    const unsent = await this.repo.countUnsentAttachments(principal.subject);
    if (unsent >= this.cfg.maxUnsentFilesPerOwner) {
      throw new ThreadpacketError(
        "quota_exceeded",
        `${unsent} of your files are not in a packet yet (limit ${this.cfg.maxUnsentFilesPerOwner}); send them, or wait: unfinished uploads are removed after 24 hours and unsent files after 7 days`,
      );
    }
    const id = newAttachmentId();
    const cleanedName = this.cleanFilename(input.filename, id);
    const initialMime = input.mime_type ? declaredUploadType(input.mime_type) : null;
    const row: AttachmentRow = {
      id,
      owner: principal.subject,
      filename: cleanedName,
      mime_type: initialMime === "application/octet-stream" ? null : initialMime,
      size: null,
      sha256: null,
      state: "staging",
      blob_key: `att/${principal.subject}/${id}`,
      source,
      provenance: provenance ? JSON.stringify(provenance) : null,
      fail_reason: null,
      created_at: nowIso(),
      ready_at: null,
      claim: null,
    };
    await this.repo.createAttachment(row);
    return row;
  }

  /**
   * The hosted service's storage caps (src/env.ts): a team's live files, and everything the service stores.
   * Refuses when `adding` more bytes would pass either. Not atomic: uploads at the same moment may pass it by a file.
   */
  private async checkStorage(owner: string, adding: number): Promise<void> {
    const mib = (n: number) => `${Math.ceil(n / 1048576)} MiB`;
    const { teamStorageBytes: team, serviceStorageBytes: service, accountStorageBytes: account } = this.cfg;
    if (account > 0) {
      const used = await this.repo.ownerLiveBytes(owner, nowIso());
      if (used + adding > account) {
        throw new ThreadpacketError(
          "quota_exceeded",
          `your files take ${mib(used)} of the ${mib(account)} one account may keep${adding > 1 ? `, and this file needs ${mib(adding)}` : ""}. Space comes back when packets expire or are revoked, or when you remove unsent files in Packets`,
        );
      }
    }
    if (team > 0) {
      const used = await this.repo.teamLiveBytes(tenantOf(owner), nowIso());
      if (used + adding > team) {
        throw new ThreadpacketError(
          "quota_exceeded",
          `your team's files take ${mib(used)} of the ${mib(team)} a team may keep on the hosted service${adding > 1 ? `, and this file needs ${mib(adding)}` : ""}. Space comes back when packets expire or are revoked, or when you remove unsent files in Packets`,
        );
      }
    }
    if (service > 0 && (await this.repo.storedBytes()) + adding > service) {
      throw new ThreadpacketError("quota_exceeded", "the hosted service's file storage is full right now. Try again later, or send the packet without files");
    }
  }

  /**
   * Verifies and stores the bytes of a staging attachment, then marks it ready. One writer per slot: the
   * writer first claims the slot in the database, so a second request for the same slot is refused before
   * it can write. A ready attachment never accepts bytes again, so a published file cannot change.
   */
  async receiveBytes(attachment: AttachmentRow, bytes: Uint8Array, declared: { mime_type?: string | null; sha256?: string | null }): Promise<AttachmentRow> {
    if (attachment.state !== "staging") throw new ThreadpacketError("upload_conflict", `attachment ${attachment.id} is ${attachment.state}; it does not accept bytes`);
    if (bytes.byteLength === 0) throw new ThreadpacketError("invalid_input", "empty body");
    const claim = `upload:${newTicketToken()}`;
    if (!(await this.repo.claimUpload(attachment.id, claim))) {
      throw new ThreadpacketError("upload_conflict", `attachment ${attachment.id} already has its bytes or another upload is in progress`);
    }
    const fail = async (reason: string, err: ThreadpacketError): Promise<never> => {
      await this.repo.failUpload(attachment.id, claim, reason);
      throw err;
    };
    if (bytes.byteLength > this.cfg.maxAttachmentBytes) {
      await fail("too large", new ThreadpacketError("too_large", `attachment larger than ${this.cfg.maxAttachmentBytes} bytes`));
    }
    try {
      await this.checkStorage(attachment.owner, bytes.byteLength);
    } catch (e) {
      if (e instanceof ThreadpacketError) return fail("storage full", e);
      await this.repo.releaseUpload(attachment.id, claim);
      throw e;
    }
    let mime: string;
    try {
      const effectiveDeclared =
        declared.mime_type && declared.mime_type.trim() && declared.mime_type.trim().toLowerCase() !== "application/octet-stream"
          ? declared.mime_type
          : (attachment.mime_type ?? declared.mime_type);
      mime = detectType(bytes, effectiveDeclared, attachment.filename);
    } catch (e) {
      if (e instanceof ThreadpacketError) return fail(e.message, e);
      await this.repo.releaseUpload(attachment.id, claim);
      throw e;
    }
    const digest = await sha256Hex(bytes);
    if (declared.sha256 && declared.sha256.toLowerCase() !== digest) {
      await fail("checksum mismatch", new ThreadpacketError("invalid_input", `sha256 mismatch: declared ${declared.sha256}, stored ${digest}`));
    }
    try {
      await this.blobs.put(attachment.blob_key, bytes, { contentType: mime, sha256: digest });
    } catch (e) {
      await this.repo.releaseUpload(attachment.id, claim);
      throw e;
    }
    const ready_at = nowIso();
    if (!(await this.repo.completeUpload(attachment.id, claim, { mime_type: mime, size: bytes.byteLength, sha256: digest, ready_at }))) {
      // Only cleanup can take a claimed slot away (after the staging lifetime). Remove what this writer stored.
      await this.blobs.delete(attachment.blob_key).catch(() => undefined);
      throw new ThreadpacketError("upload_conflict", `attachment ${attachment.id} was removed while its bytes were arriving`);
    }
    return { ...attachment, state: "ready", mime_type: mime, size: bytes.byteLength, sha256: digest, ready_at, claim: null };
  }

  /** Validates an upload ticket without burning it yet, so empty/oversize pre-checks do not destroy the ticket. */
  async verifyUploadTicket(token: string, attachmentId: string): Promise<AttachmentRow> {
    const t = await this.lookupTicket("upload", token);
    if (t.attachment_id !== attachmentId) throw new ThreadpacketError("ticket_invalid", "ticket is for another attachment");
    if (t.used_at) throw new ThreadpacketError("ticket_invalid", "ticket already used");
    const a = await this.repo.getAttachment(t.attachment_id);
    if (!a || a.owner !== t.owner) throw new ThreadpacketError("not_found", `attachment ${attachmentId} not found`);
    return a;
  }

  /** The upload slot that a single-use upload ticket opens. Uses up the ticket. */
  async redeemUploadTicket(token: string, attachmentId: string): Promise<AttachmentRow> {
    const t = await this.consumeUploadTicket(token, attachmentId);
    const a = await this.repo.getAttachment(t.attachment_id);
    if (!a || a.owner !== t.owner) throw new ThreadpacketError("not_found", `attachment ${attachmentId} not found`);
    return a;
  }

  async getOwnedAttachment(principal: Principal, id: string): Promise<AttachmentRow> {
    const a = await this.repo.getAttachment(id);
    if (!a || a.owner !== principal.subject) throw new ThreadpacketError("not_found", `attachment ${id} not found`);
    return a;
  }

  /**
   * Owner download of the original. The uploader reads their own file while it is unsent (in no packet), as in
   * Packets; once sent, only through a live packet: with packetId, that packet; without it, any live packet of the
   * owner that contains the file. Sent and then revoked or expired: unavailable, so revoking still closes it.
   */
  async ownerOriginal(principal: Principal, attachmentId: string, packetId?: string): Promise<AttachmentRow> {
    if (packetId) return (await this.readAttachment(principal, packetId, attachmentId)).attachment;
    const unsentFile = await this.repo.getUnsentAttachment(principal.subject, attachmentId);
    if (unsentFile) return unsentFile;
    const live = await this.repo.findLivePacketWithAttachment(principal.subject, attachmentId, nowIso());
    if (!live) {
      const a = await this.getOwnedAttachment(principal, attachmentId);
      if (a.state !== "ready") throw new ThreadpacketError("attachment_not_ready", `attachment ${attachmentId} is ${a.state}`);
      throw new ThreadpacketError("unavailable", `attachment ${attachmentId} was sent in a packet that was revoked or has expired`);
    }
    return (await this.readAttachment(principal, live, attachmentId)).attachment;
  }

  async openBlob(attachment: AttachmentRow): Promise<{ body: ReadableStream<Uint8Array>; size: number }> {
    const blob = await this.blobs.get(attachment.blob_key);
    if (!blob) throw new ThreadpacketError("not_found", `stored bytes for ${attachment.id} are missing`);
    return blob;
  }

  async readBlobBytes(attachment: AttachmentRow): Promise<Uint8Array> {
    const blob = await this.openBlob(attachment);
    return new Uint8Array(await new Response(blob.body).arrayBuffer());
  }

  // ---- Packets (/packets) --------------------------------------------------

  /** The caller's files that no packet carries yet, newest first. */
  async unsentFiles(principal: Principal, limit = 20): Promise<UnsentFile[]> {
    return (await this.repo.listUnsentAttachments(principal.subject, limit)).map(unsent);
  }

  /** One of the caller's unsent files, for an assistant to open: only its uploader can, and only while unsent. */
  async readUnsent(principal: Principal, attachmentId: string): Promise<{ attachment: AttachmentRow; file: UnsentFile }> {
    const a = await this.repo.getUnsentAttachment(principal.subject, attachmentId);
    if (!a) throw new ThreadpacketError("not_found", `${attachmentId} is not one of your unsent files; a file in a packet is read with that packet's packet_id`);
    return { attachment: a, file: unsent(a) };
  }

  /**
   * A file uploaded in Packets. Stored like an assistant's upload (same table, store, checks and quota),
   * owned by the uploader and visible to nobody else until an assistant sends it in a packet. If one of the
   * caller's unsent files already has the name (case ignored), it is stored as "name (2).ext", so an assistant
   * can always attach it by name; `renamed` says so.
   */
  async webUpload(principal: Principal, file: { name: string; type: string; bytes: Uint8Array }, note: string): Promise<{ attachment: AttachmentRow; renamed: boolean }> {
    const cleanNote = note.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, MAX_NOTE_CHARS);
    if (file.bytes.byteLength > this.cfg.maxAttachmentBytes) throw new ThreadpacketError("too_large", `the file is larger than ${this.cfg.maxAttachmentBytes} bytes`);
    const wanted = this.cleanFilename(file.name, "file");
    const taken = new Set((await this.repo.listUnsentAttachments(principal.subject, 100)).map((a) => a.filename.toLowerCase()));
    let filename = wanted;
    for (let n = 2; taken.has(filename.toLowerCase()); n++) filename = numberedName(wanted, n);
    const row = await this.createUpload(principal, { filename }, "upload", { via: WEB_PROVENANCE, ...(cleanNote ? { note: cleanNote } : {}) });
    return { attachment: await this.receiveBytes(row, file.bytes, { mime_type: file.type || null }), renamed: filename !== wanted };
  }

  /** Deletes one of the caller's unsent files. A file that a packet carries is not touched. */
  async removeUnsent(principal: Principal, attachmentId: string): Promise<AttachmentRow> {
    const a = await this.getOwnedAttachment(principal, attachmentId);
    if (!(await this.repo.claimUnattachedForDeletion(a.id, null))) {
      throw new ThreadpacketError("unavailable", `attachment ${attachmentId} is in a packet or is already being removed`);
    }
    await this.dropClaimed(a);
    return a;
  }

  /** One page of the caller's live packets (sent or received), newest first, each with its files. */
  async packetsPage(principal: Principal, opts: { limit?: number; cursor?: string; filter?: InboxFilter } = {}): Promise<{ packets: PacketWithFiles[]; next_cursor: string | null }> {
    const page = await this.inbox(principal, opts);
    return { packets: await this.withFiles(page.packets), next_cursor: page.next_cursor };
  }

  /** Packets others sent this member that they have neither picked up nor opened, newest first. */
  async unseen(principal: Principal, limit = 10): Promise<PacketWithFiles[]> {
    const rows = await this.repo.listUnseen(principal.subject, nowIso(), limit);
    return this.withFiles(
      rows.map((r) => ({
        packet_id: r.id,
        from: handleOf(r.owner ?? principal.subject),
        to: shownRecipient(r.recipient ?? r.owner ?? principal.subject),
        title: r.title,
        created_at: r.created_at,
        expires_at: r.expires_at,
        attachment_count: r.attachment_count,
        sent_via: r.sent_via ?? null,
        pickups: [],
        waiting: [],
      })),
    );
  }

  private async withFiles(packets: (PacketSummary & Delivery & { attachment_count: number; sent_via: string | null })[]): Promise<PacketWithFiles[]> {
    const rows = await this.repo.getAttachmentsForPackets(packets.map((p) => p.packet_id));
    return packets.map(({ attachment_count: _n, ...p }) => ({
      ...p,
      attachments: rows.filter((r) => r.packet_id === p.packet_id && r.state === "ready").map(describe),
    }));
  }

  // ---- server-side import of a host file reference (OpenAI `files`) --------

  validateImportUrl(raw: string): URL {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new ThreadpacketError("import_rejected", "download_url is not a valid URL");
    }
    if (url.protocol !== "https:") throw new ThreadpacketError("import_rejected", "download_url must use https");
    if (url.port && url.port !== "443") throw new ThreadpacketError("import_rejected", "download_url must use the default https port");
    if (url.username || url.password) throw new ThreadpacketError("import_rejected", "download_url must not carry credentials");
    const rawHost = url.hostname.toLowerCase();
    const host = rawHost.replace(/\.+$/, "");
    const ipLike = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[") || host.includes(":");
    const rebind = /\.(local|internal|localhost|nip\.io|sslip\.io|xip\.io|localtest\.me|lvh\.me)$/.test(host);
    let selfHost = "";
    try {
      selfHost = this.cfg.publicUrl ? new URL(this.cfg.publicUrl).hostname.toLowerCase().replace(/\.+$/, "") : "";
    } catch {
      selfHost = "";
    }
    if (rawHost !== host || ipLike || host === "localhost" || rebind || !host.includes(".") || (selfHost && host === selfHost)) {
      throw new ThreadpacketError("import_rejected", "download_url host must be a public DNS name");
    }
    // Deny by default: remote imports are disabled until IMPORT_HOST_ALLOWLIST names the allowed hosts.
    const allow = this.cfg.importHostAllowlist;
    if (!allow.length) {
      throw new ThreadpacketError("import_rejected", "download_url rejected: IMPORT_HOST_ALLOWLIST is not configured");
    }
    if (!allow.some((a) => host === a || (a.startsWith("*.") && host.endsWith(a.slice(1))))) {
      throw new ThreadpacketError("import_rejected", `download_url host ${host} is not in IMPORT_HOST_ALLOWLIST`);
    }
    return url;
  }

  async importHostFile(principal: Principal, file: HostFile, host: string): Promise<AttachmentRow> {
    const url = this.validateImportUrl(file.download_url);
    const row = await this.createUpload(
      principal,
      { filename: file.file_name ?? file.file_id, mime_type: file.mime_type },
      "import",
      { host, file_id: file.file_id, file_name: file.file_name ?? null, mime_type: file.mime_type ?? null, download_host: url.hostname },
    );
    let res: Response;
    try {
      res = await fetch(url.toString(), { redirect: "manual", headers: { accept: "*/*" }, signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      await this.repo.markAttachmentFailed(row.id, "download failed");
      throw new ThreadpacketError("import_rejected", `download of ${file.file_id} failed: ${(e as Error).name}`);
    }
    if (res.status >= 300 && res.status < 400) {
      await this.repo.markAttachmentFailed(row.id, "redirect");
      throw new ThreadpacketError("import_rejected", `download of ${file.file_id} redirected; redirects are not followed`);
    }
    if (!res.ok) {
      await this.repo.markAttachmentFailed(row.id, `http ${res.status}`);
      throw new ThreadpacketError("import_rejected", `download of ${file.file_id} returned HTTP ${res.status}`);
    }
    const declaredLen = Number(res.headers.get("content-length") ?? "0");
    if (declaredLen > this.cfg.maxAttachmentBytes) {
      await this.repo.markAttachmentFailed(row.id, "too large");
      throw new ThreadpacketError("too_large", `file ${file.file_id} larger than ${this.cfg.maxAttachmentBytes} bytes`);
    }
    let bytes: Uint8Array | null;
    try {
      bytes = await readBounded(res.body, this.cfg.maxAttachmentBytes);
    } catch (e) {
      await this.repo.markAttachmentFailed(row.id, "download failed");
      throw new ThreadpacketError("import_rejected", `download of ${file.file_id} failed while reading: ${(e as Error).name}`);
    }
    if (!bytes) {
      await this.repo.markAttachmentFailed(row.id, "too large");
      throw new ThreadpacketError("too_large", `file ${file.file_id} larger than ${this.cfg.maxAttachmentBytes} bytes`);
    }
    const declaredType = file.mime_type ?? res.headers.get("content-type");
    return this.receiveBytes(row, bytes, { mime_type: declaredType });
  }

  // ---- tickets -------------------------------------------------------------

  async issueTicket(kind: TicketKind, owner: string, attachmentId: string, packetId: string | null): Promise<{ token: string; expires_at: string }> {
    const token = newTicketToken();
    const ttl = kind === "upload" ? this.cfg.uploadTicketTtlMs : this.cfg.downloadTicketTtlMs;
    const row: TicketRow = {
      id: await sha256Hex(token),
      kind,
      owner,
      attachment_id: attachmentId,
      packet_id: packetId,
      created_at: nowIso(),
      expires_at: plusMs(ttl),
      used_at: null,
    };
    await this.repo.createTicket(row);
    return { token, expires_at: row.expires_at };
  }

  async lookupTicket(kind: TicketKind, token: string): Promise<TicketRow> {
    const t = await this.repo.getTicket(await sha256Hex(token));
    if (!t || t.kind !== kind) throw new ThreadpacketError("ticket_invalid", "ticket not found");
    if (t.expires_at <= nowIso()) throw new ThreadpacketError("ticket_invalid", "ticket expired");
    return t;
  }

  /** Single use: the first caller wins. */
  async consumeUploadTicket(token: string, attachmentId: string): Promise<TicketRow> {
    const t = await this.lookupTicket("upload", token);
    if (t.attachment_id !== attachmentId) throw new ThreadpacketError("ticket_invalid", "ticket is for another attachment");
    if (!(await this.repo.useTicket(t.id, nowIso()))) throw new ThreadpacketError("ticket_invalid", "ticket already used");
    return t;
  }

  /**
   * A download ticket stays valid for its window, but at fetch time the packet must still be live, or (a ticket
   * without a packet) the file must still be its holder's own: unsent, or in one of their live packets.
   */
  async redeemDownloadTicket(token: string): Promise<AttachmentRow> {
    const t = await this.lookupTicket("download", token);
    const owner = { subject: t.owner, scopes: [], clientId: "ticket", token: "" };
    if (!t.packet_id) return this.ownerOriginal(owner, t.attachment_id);
    const { attachment } = await this.readAttachment(owner, t.packet_id, t.attachment_id);
    return attachment;
  }

  // ---- cleanup -----------------------------------------------------------

  /**
   * Deletes stale uploads, old unattached files and long-dead packets. A candidate list only proposes rows:
   * each file is deleted only after an atomic claim that a send cannot pass (see Repository.createPacket),
   * so a file is either linked by a packet or deleted, never both.
   */
  async cleanup(now: Date = new Date()): Promise<{ attachments_deleted: number; packets_deleted: number; backlog: boolean }> {
    const { cleanupBatch, cleanupRounds } = this.cfg;
    const iso = (ms: number) => new Date(now.getTime() - ms).toISOString();
    let attachments_deleted = 0;
    let packets_deleted = 0;
    let backlog = false;
    const drop = async (a: AttachmentRow): Promise<true> => {
      await this.dropClaimed(a);
      attachments_deleted++;
      return true;
    };
    // Works through one kind of row a batch at a time. Stops on a short batch, on a batch where nothing could
    // be removed (rows another actor holds), or after `cleanupRounds` batches; then the next run continues.
    const drain = async <T>(list: () => Promise<T[]>, handle: (row: T) => Promise<boolean>) => {
      for (let round = 1; ; round++) {
        const rows = await list();
        let removed = 0;
        for (const r of rows) if (await handle(r)) removed++;
        if (rows.length < cleanupBatch || removed === 0) return;
        if (round >= cleanupRounds) {
          backlog = true;
          return;
        }
      }
    };
    // Finish deletions that an earlier run claimed but did not complete.
    await drain(() => this.repo.listClaimedForDeletion(cleanupBatch), drop);
    const staleBefore = iso(this.cfg.stagingTtlMs);
    for (const state of ["staging", "failed"] as const) {
      await drain(
        () => this.repo.listAttachmentsInStateBefore(state, staleBefore, cleanupBatch),
        async (a) => (await this.repo.claimStaleForDeletion(a.id, staleBefore)) && drop(a),
      );
    }
    const unattachedBefore = iso(this.cfg.unattachedReadyTtlMs);
    await drain(
      () => this.repo.listUnattachedReadyBefore(unattachedBefore, cleanupBatch),
      async (a) => (await this.repo.claimUnattachedForDeletion(a.id, unattachedBefore)) && drop(a),
    );
    await drain(
      () => this.repo.listDeadPacketsBefore(iso(this.cfg.expiredPacketGraceMs), cleanupBatch),
      async (p) => {
        const atts = await this.repo.getPacketAttachments(p.id);
        await this.repo.deletePacket(p.id);
        packets_deleted++;
        for (const a of atts) if (await this.repo.claimUnattachedForDeletion(a.id, null)) await drop(a);
        return true;
      },
    );
    await this.repo.deleteExpiredTickets(now.toISOString());
    return { attachments_deleted, packets_deleted, backlog };
  }
}

/** Reads a stream up to `max` bytes. Returns null when the stream exceeds it. */
export async function readBounded(body: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}
