import { createHash, randomBytes } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_MAX_ITEM_BYTES = 20 * 1024 * 1024;
export const MAX_ALLOWED_BYTES = 37_500_000;
export const DEFAULT_MAX_REQUEST_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_ITEMS_PER_REQUEST = 8;
export const HEADER_BYTES = 64;

export type MediaKind = "audio" | "video";

export interface MediaRef {
  v: 1;
  kind: MediaKind;
  uri: string;
  mime: string;
  name?: string;
  bytes: number;
  mtimeMs?: number;
  sha256?: string;
}

export interface SniffResult {
  kind: MediaKind;
  mime: string;
}

export type LoadResult =
  | { ok: true; data: Buffer }
  | { ok: false; reason: "missing" | "changed" | "too_large" | "unreadable" };

const MP4_VIDEO_BRANDS = new Set([
  "isom",
  "iso2",
  "iso3",
  "iso4",
  "iso5",
  "iso6",
  "mp41",
  "mp42",
  "avc1",
  "dash",
  "mmp4",
  "M4V ",
  "M4VH",
  "M4VP",
  "MSNV",
  "f4v ",
]);

const ALLOWED_AUDIO_MIMES = new Set([
  "audio/wav",
  "audio/flac",
  "audio/ogg",
  "audio/aiff",
  "audio/midi",
  "audio/mp4",
  "audio/aac",
  "audio/mpeg",
]);
const ALLOWED_VIDEO_MIMES = new Set([
  "video/mp4",
  "video/webm",
  "video/ogg",
  "video/quicktime",
  "video/3gpp",
  "video/x-msvideo",
  "video/x-flv",
  "video/mpeg",
  "video/x-ms-wmv",
]);

export function isAllowedMime(kind: MediaKind, mime: string): boolean {
  return kind === "audio" ? ALLOWED_AUDIO_MIMES.has(mime) : ALLOWED_VIDEO_MIMES.has(mime);
}

const ascii = (b: Uint8Array, start: number, len: number): string => {
  let out = "";
  for (let i = start; i < start + len && i < b.length; i++) out += String.fromCharCode(b[i] ?? 0);
  return out;
};

export function sniffMedia(head: Uint8Array): SniffResult | undefined {
  if (head.length < 12) return undefined;
  const b = head;

  if (ascii(b, 0, 4) === "RIFF") {
    const form = ascii(b, 8, 4);
    if (form === "WAVE") return { kind: "audio", mime: "audio/wav" };
    if (form === "AVI ") return { kind: "video", mime: "video/x-msvideo" };
    return undefined;
  }
  if (ascii(b, 0, 4) === "fLaC") return { kind: "audio", mime: "audio/flac" };
  if (ascii(b, 0, 4) === "OggS") {
    const head = ascii(b, 0, b.length);
    if (head.includes("theora")) return { kind: "video", mime: "video/ogg" };
    return { kind: "audio", mime: "audio/ogg" };
  }
  if (ascii(b, 0, 4) === "FORM") {
    const form = ascii(b, 8, 4);
    if (form === "AIFF" || form === "AIFC") return { kind: "audio", mime: "audio/aiff" };
    return undefined;
  }
  if (ascii(b, 0, 4) === "MThd") return { kind: "audio", mime: "audio/midi" };

  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    return { kind: "video", mime: "video/webm" };
  }
  if (ascii(b, 0, 3) === "FLV") return { kind: "video", mime: "video/x-flv" };
  if (b[0] === 0x00 && b[1] === 0x00 && b[2] === 0x01 && (b[3] === 0xba || b[3] === 0xb3)) {
    return { kind: "video", mime: "video/mpeg" };
  }
  if (ascii(b, 4, 4) === "ftyp") {
    const brand = ascii(b, 8, 4);
    if (brand === "M4A " || brand === "M4B " || brand === "M4P ") {
      return { kind: "audio", mime: "audio/mp4" };
    }
    if (brand === "qt  ") return { kind: "video", mime: "video/quicktime" };
    if (brand.startsWith("3gp") || brand.startsWith("3g2")) {
      return { kind: "video", mime: "video/3gpp" };
    }
    if (MP4_VIDEO_BRANDS.has(brand)) return { kind: "video", mime: "video/mp4" };
    return undefined;
  }
  if (
    b[0] === 0x30 &&
    b[1] === 0x26 &&
    b[2] === 0xb2 &&
    b[3] === 0x75 &&
    b[4] === 0x8e &&
    b[5] === 0x66 &&
    b[6] === 0xcf &&
    b[7] === 0x11
  ) {
    return { kind: "video", mime: "video/x-ms-wmv" };
  }
  if (b[0] === 0xff && ((b[1] ?? 0) & 0xf6) === 0xf0) return { kind: "audio", mime: "audio/aac" };
  if (ascii(b, 0, 3) === "ID3") return { kind: "audio", mime: "audio/mpeg" };
  if (b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0) return { kind: "audio", mime: "audio/mpeg" };

  return undefined;
}

const FORMAT_FROM_MIME: Record<string, string> = {
  "audio/wav": "wav",
  "audio/mpeg": "mp3",
  "audio/flac": "flac",
  "audio/ogg": "ogg",
  "audio/aac": "aac",
  "audio/mp4": "m4a",
  "audio/aiff": "aiff",
  "audio/midi": "midi",
};

export function formatFromMime(mime: string): string {
  return FORMAT_FROM_MIME[mime] ?? mime.replace(/^.*\//, "");
}

export function parseDataUrl(uri: string): { mime: string; base64: string } | undefined {
  const match = /^data:([^;,]*)((?:;[^,]*)*),(.*)$/s.exec(uri);
  if (!match) return undefined;
  const params = match[2] ?? "";
  if (!/;base64(?:;|$)/i.test(params)) return undefined;
  const base64 = (match[3] ?? "").replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) return undefined;
  return { mime: match[1] ?? "", base64 };
}

function base64DecodedLength(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

function isUnsafeNameChar(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  if (code >= 0x2028 && code <= 0x202e) return true;
  if (code >= 0x2060 && code <= 0x206f) return true;
  return code === 0xfeff;
}

export function sanitizeName(name: string | undefined, fallback = "media"): string {
  const raw = (name ?? "").replace(/^.*[\\/]/, "");
  let cleaned = "";
  for (const ch of Array.from(raw)) {
    cleaned += isUnsafeNameChar(ch) || /\s/.test(ch) ? " " : ch;
  }
  cleaned = cleaned.replace(/\s+/g, " ").trim();
  if (cleaned === "") return fallback;
  return cleaned.slice(0, 80);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function mediaLabel(ref: MediaRef): string {
  return `[${ref.kind}: ${sanitizeName(ref.name)} (${ref.mime}, ${formatBytes(ref.bytes)})]`;
}

export function notDeliveredNote(ref: MediaRef, reason: string): string {
  return `[${ref.kind}: ${sanitizeName(ref.name)} not delivered: ${reason}]`;
}

export function makeToken(): string {
  return `[media-relay:${randomBytes(12).toString("hex")}]`;
}

export function isDeliverable(
  ref: MediaRef,
  caps: readonly string[] | undefined,
  providerID: string,
  providerIDs: readonly string[],
): boolean {
  if (!providerIDs.includes(providerID)) return false;
  if (!caps) return false;
  return caps.includes(ref.kind);
}

function readHeaderFromFd(fd: number): Uint8Array | undefined {
  const buffer = Buffer.alloc(HEADER_BYTES);
  const read = readSync(fd, buffer, 0, HEADER_BYTES, 0);
  if (read <= 0) return undefined;
  return new Uint8Array(buffer.subarray(0, read));
}

function refFromFile(
  path: string,
  name: string | undefined,
  maxItemBytes: number,
): MediaRef | undefined {
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(path);
  } catch {
    return undefined;
  }
  if (!stat.isFile() || stat.size < 12 || stat.size > maxItemBytes) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile() || fdStat.size !== stat.size) return undefined;
    const head = readHeaderFromFd(fd);
    if (!head) return undefined;
    const sniffed = sniffMedia(head);
    if (!sniffed) return undefined;
    return {
      v: 1,
      kind: sniffed.kind,
      uri: pathToFileURL(path).href,
      mime: sniffed.mime,
      name: sanitizeName(name ?? basename(path)),
      bytes: fdStat.size,
      mtimeMs: fdStat.mtimeMs,
    };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function pathFromFileUri(uri: string): string | undefined {
  if (uri.startsWith("file:")) {
    try {
      return fileURLToPath(uri);
    } catch {
      return undefined;
    }
  }
  if (isAbsolute(uri)) return uri;
  return undefined;
}

export interface InspectedMedia {
  kind: MediaKind;
  mime: string;
  name: string;
  bytes: number;
  uri: string;
  mtimeMs?: number;
}

export function inspectUri(uri: unknown, name: string | undefined): InspectedMedia | undefined {
  if (typeof uri !== "string") return undefined;
  if (uri.startsWith("data:")) {
    const parsed = parseDataUrl(uri);
    if (!parsed) return undefined;
    const bytes = base64DecodedLength(parsed.base64);
    if (bytes < 12) return undefined;
    const head = Buffer.from(parsed.base64.slice(0, Math.ceil((HEADER_BYTES * 4) / 3)), "base64");
    const sniffed = sniffMedia(new Uint8Array(head));
    if (!sniffed) return undefined;
    return {
      kind: sniffed.kind,
      mime: sniffed.mime,
      name: sanitizeName(name),
      bytes,
      uri,
    };
  }
  const path = pathFromFileUri(uri);
  if (!path) return undefined;
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(path);
  } catch {
    return undefined;
  }
  if (!stat.isFile() || stat.size < 12) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile() || fdStat.size !== stat.size) return undefined;
    const head = readHeaderFromFd(fd);
    if (!head) return undefined;
    const sniffed = sniffMedia(head);
    if (!sniffed) return undefined;
    return {
      kind: sniffed.kind,
      mime: sniffed.mime,
      name: sanitizeName(name ?? basename(path)),
      bytes: fdStat.size,
      uri: pathToFileURL(path).href,
      mtimeMs: fdStat.mtimeMs,
    };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

export function refFromInspection(info: InspectedMedia): MediaRef {
  const ref: MediaRef = {
    v: 1,
    kind: info.kind,
    uri: info.uri,
    mime: info.mime,
    name: info.name,
    bytes: info.bytes,
  };
  if (info.mtimeMs !== undefined) ref.mtimeMs = info.mtimeMs;
  return ref;
}

export function refFromUri(
  uri: unknown,
  name: string | undefined,
  maxItemBytes: number,
): MediaRef | undefined {
  const info = inspectUri(uri, name);
  if (!info || info.bytes > maxItemBytes) return undefined;
  return refFromInspection(info);
}

export function refFromPath(path: string, maxItemBytes: number): MediaRef | undefined {
  const ref = refFromFile(path, undefined, maxItemBytes);
  if (!ref) return undefined;
  try {
    const data = readFileSync(path);
    if (data.length !== ref.bytes) return undefined;
    ref.sha256 = createHash("sha256").update(data).digest("hex");
    return ref;
  } catch {
    return undefined;
  }
}

function sniffedMatches(head: Uint8Array | undefined, ref: MediaRef): boolean {
  if (!head) return false;
  const sniffed = sniffMedia(head);
  return sniffed !== undefined && sniffed.kind === ref.kind && sniffed.mime === ref.mime;
}

function digestMatches(data: Buffer, ref: MediaRef): boolean {
  if (!ref.sha256) return true;
  return createHash("sha256").update(data).digest("hex") === ref.sha256;
}

function dataHead(parsed: { base64: string }): Uint8Array {
  const head = Buffer.from(parsed.base64.slice(0, Math.ceil((HEADER_BYTES * 4) / 3)), "base64");
  return new Uint8Array(head);
}

export function guardRef(
  ref: MediaRef,
  maxItemBytes: number,
): "ok" | "missing" | "changed" | "too_large" | "unreadable" {
  if (ref.bytes > maxItemBytes) return "too_large";
  if (ref.uri.startsWith("data:")) {
    const parsed = parseDataUrl(ref.uri);
    if (!parsed) return "unreadable";
    const expected = base64DecodedLength(parsed.base64);
    if (expected > maxItemBytes) return "too_large";
    if (expected !== ref.bytes) return "changed";
    if (!sniffedMatches(dataHead(parsed), ref)) return "changed";
    return "ok";
  }
  const path = pathFromFileUri(ref.uri);
  if (!path) return "unreadable";
  if (!ref.sha256) return "changed";
  let fd: number | undefined;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return "unreadable";
    if (stat.size > maxItemBytes) return "too_large";
    if (stat.size !== ref.bytes || stat.mtimeMs !== ref.mtimeMs) return "changed";
    fd = openSync(path, "r");
    if (!sniffedMatches(readHeaderFromFd(fd), ref)) return "changed";
    return "ok";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? "missing" : "unreadable";
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

export async function loadMediaData(ref: MediaRef, maxItemBytes: number): Promise<LoadResult> {
  if (ref.bytes > maxItemBytes) return { ok: false, reason: "too_large" };

  if (ref.uri.startsWith("data:")) {
    const parsed = parseDataUrl(ref.uri);
    if (!parsed) return { ok: false, reason: "unreadable" };
    const expected = base64DecodedLength(parsed.base64);
    if (expected > maxItemBytes) return { ok: false, reason: "too_large" };
    if (expected !== ref.bytes) return { ok: false, reason: "changed" };
    const data = Buffer.from(parsed.base64, "base64");
    if (!sniffedMatches(new Uint8Array(data.subarray(0, HEADER_BYTES)), ref)) {
      return { ok: false, reason: "changed" };
    }
    if (!digestMatches(data, ref)) return { ok: false, reason: "changed" };
    return { ok: true, data };
  }

  const path = pathFromFileUri(ref.uri);
  if (!path) return { ok: false, reason: "unreadable" };
  if (!ref.sha256) return { ok: false, reason: "changed" };
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, "r");
    const stat = await handle.stat();
    if (!stat.isFile()) return { ok: false, reason: "unreadable" };
    if (stat.size > maxItemBytes) return { ok: false, reason: "too_large" };
    if (stat.size !== ref.bytes || stat.mtimeMs !== ref.mtimeMs) {
      return { ok: false, reason: "changed" };
    }
    const buffer = Buffer.alloc(stat.size + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead <= 0) break;
      total += bytesRead;
    }
    if (total !== stat.size || total > maxItemBytes) return { ok: false, reason: "changed" };
    const data = buffer.subarray(0, total);
    if (!sniffedMatches(new Uint8Array(data.subarray(0, HEADER_BYTES)), ref)) {
      return { ok: false, reason: "changed" };
    }
    if (!digestMatches(data, ref)) return { ok: false, reason: "changed" };
    return { ok: true, data };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return { ok: false, reason: code === "ENOENT" ? "missing" : "unreadable" };
  } finally {
    await handle?.close().catch(() => {});
  }
}
