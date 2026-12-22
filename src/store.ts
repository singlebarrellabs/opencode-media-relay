import {
  isAllowedMime,
  MAX_ALLOWED_BYTES,
  type MediaKind,
  type MediaRef,
  sanitizeName,
} from "./media";

export const META_KEY = "mediaRelay";
export const META_NOTES_KEY = "mediaRelayNotes";
const LEGACY_META_KEY = "mediaInput";
const LEGACY_META_NOTES_KEY = "mediaInputNotes";

export interface MediaNote {
  id?: string;
  kind: MediaKind;
  name: string;
  bytes: number;
  reason: string;
}

export interface TokenEntry {
  sessionID: string;
  providerID: string;
  modelID: string;
  ref: MediaRef;
  createdAt: number;
}

export class TokenStore {
  private readonly entries = new Map<string, TokenEntry>();

  constructor(
    private readonly ttlMs = 15 * 60_000,
    private readonly maxEntries = 4096,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private prune(now: number): void {
    for (const [token, entry] of this.entries) {
      if (now - entry.createdAt >= this.ttlMs) this.entries.delete(token);
    }
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  set(token: string, entry: Omit<TokenEntry, "createdAt">): void {
    const now = this.now();
    this.prune(now);
    this.entries.delete(token);
    this.entries.set(token, { ...entry, createdAt: now });
  }

  get(
    token: string,
    sessionID: string,
    providerID: string,
    modelID: string,
  ): TokenEntry | undefined {
    const now = this.now();
    const entry = this.entries.get(token);
    if (!entry) return undefined;
    if (now - entry.createdAt >= this.ttlMs) {
      this.entries.delete(token);
      return undefined;
    }
    if (
      entry.sessionID !== sessionID ||
      entry.providerID !== providerID ||
      entry.modelID !== modelID
    ) {
      return undefined;
    }
    return entry;
  }

  get size(): number {
    return this.entries.size;
  }
}

export class ReadRefCache {
  private readonly sessions = new Map<string, Map<string, MediaRef[]>>();

  constructor(
    readonly maxSessions = 128,
    private readonly maxEntriesPerSession = 256,
  ) {}

  private ensureSession(sessionID: string): Map<string, MediaRef[]> {
    let session = this.sessions.get(sessionID);
    if (session) return session;
    while (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
    session = new Map();
    this.sessions.set(sessionID, session);
    return session;
  }

  private setEntry(
    session: Map<string, MediaRef[]>,
    callID: string,
    refs: readonly MediaRef[],
  ): void {
    if (!session.has(callID)) {
      while (session.size >= this.maxEntriesPerSession) {
        const oldest = session.keys().next().value;
        if (oldest === undefined) break;
        session.delete(oldest);
      }
    }
    session.set(
      callID,
      refs.map((ref) => ({ ...ref })),
    );
  }

  remember(sessionID: string, toolCallID: string, refs: readonly MediaRef[]): void {
    if (refs.length === 0) return;
    this.setEntry(this.ensureSession(sessionID), toolCallID, refs);
  }

  get(sessionID: string, toolCallID: string): MediaRef[] | undefined {
    return this.sessions.get(sessionID)?.get(toolCallID);
  }

  hydrate(sessionID: string, refs: ReadonlyMap<string, MediaRef[]>): void {
    const session = this.ensureSession(sessionID);
    for (const [callID, items] of refs) {
      if (!session.has(callID)) this.setEntry(session, callID, items);
    }
  }
}

export function normalizeRef(value: unknown): MediaRef | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.v !== 1) return undefined;
  if (raw.kind !== "audio" && raw.kind !== "video") return undefined;
  if (typeof raw.uri !== "string" || typeof raw.mime !== "string") return undefined;
  if (!raw.uri.startsWith("file:") && !raw.uri.startsWith("data:")) return undefined;
  if (!isAllowedMime(raw.kind, raw.mime)) return undefined;
  if (
    typeof raw.bytes !== "number" ||
    !Number.isFinite(raw.bytes) ||
    raw.bytes < 0 ||
    raw.bytes > MAX_ALLOWED_BYTES
  ) {
    return undefined;
  }
  if (raw.name !== undefined && typeof raw.name !== "string") return undefined;
  if (
    raw.mtimeMs !== undefined &&
    (typeof raw.mtimeMs !== "number" || !Number.isFinite(raw.mtimeMs))
  ) {
    return undefined;
  }
  if (
    raw.sha256 !== undefined &&
    (typeof raw.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(raw.sha256))
  ) {
    return undefined;
  }
  if (raw.uri.startsWith("file:") && raw.sha256 === undefined) return undefined;
  const ref: MediaRef = {
    v: 1,
    kind: raw.kind,
    uri: raw.uri,
    mime: raw.mime,
    bytes: raw.bytes,
  };
  if (raw.name !== undefined) ref.name = sanitizeName(raw.name);
  if (raw.mtimeMs !== undefined) ref.mtimeMs = raw.mtimeMs;
  if (raw.sha256 !== undefined) ref.sha256 = raw.sha256;
  return ref;
}

export function refsFromMetadata(metadata: unknown): MediaRef[] {
  if (!metadata || typeof metadata !== "object") return [];
  const record = metadata as Record<string, unknown>;
  const value = record[META_KEY] ?? record[LEGACY_META_KEY];
  if (!Array.isArray(value)) return [];
  const refs: MediaRef[] = [];
  for (const item of value) {
    const ref = normalizeRef(item);
    if (ref) refs.push(ref);
  }
  return refs;
}

export function normalizeNote(value: unknown): MediaNote | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.kind !== "audio" && raw.kind !== "video") return undefined;
  if (typeof raw.name !== "string" || typeof raw.reason !== "string") return undefined;
  if (typeof raw.bytes !== "number" || !Number.isFinite(raw.bytes) || raw.bytes < 0) {
    return undefined;
  }
  const note: MediaNote = {
    kind: raw.kind,
    name: sanitizeName(raw.name),
    bytes: raw.bytes,
    reason: sanitizeName(raw.reason, "not delivered"),
  };
  if (typeof raw.id === "string" && /^[0-9a-f]{16}$/.test(raw.id)) note.id = raw.id;
  return note;
}

export function notesFromMetadata(metadata: unknown): MediaNote[] {
  if (!metadata || typeof metadata !== "object") return [];
  const record = metadata as Record<string, unknown>;
  const value = record[META_NOTES_KEY] ?? record[LEGACY_META_NOTES_KEY];
  if (!Array.isArray(value)) return [];
  const notes: MediaNote[] = [];
  for (const item of value) {
    const note = normalizeNote(item);
    if (note) notes.push(note);
  }
  return notes;
}

export function collectToolRefsFromContext(context: unknown): Map<string, MediaRef[]> {
  const out = new Map<string, MediaRef[]>();
  const list = Array.isArray(context)
    ? context
    : context && typeof context === "object" && Array.isArray((context as { data?: unknown }).data)
      ? ((context as { data: unknown[] }).data ?? [])
      : [];
  for (const message of list) {
    if (!message || typeof message !== "object") continue;
    const msg = message as { type?: string; content?: unknown };
    if (msg.type !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (!part || typeof part !== "object") continue;
      const tool = part as {
        type?: string;
        id?: string;
        state?: { status?: string; metadata?: unknown };
      };
      if (tool.type !== "tool" || typeof tool.id !== "string") continue;
      if (tool.state?.status !== "completed") continue;
      const refs = refsFromMetadata(tool.state.metadata);
      if (refs.length > 0) out.set(tool.id, refs);
    }
  }
  return out;
}
