import { createHash } from "node:crypto";
import { rmSync, statSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_ITEM_BYTES,
  formatBytes,
  formatFromMime,
  guardRef,
  isDeliverable,
  loadMediaData,
  makeToken,
  mediaLabel,
  notDeliveredNote,
  parseDataUrl,
  refFromPath,
  refFromUri,
  sanitizeName,
  sniffMedia,
} from "../src/media";
import { makeTempDir, mp4Bytes, pdfBytes, pngBytes, wavBytes, writeFixture } from "./helpers";

const dirs: string[] = [];
function tempDir(): string {
  const dir = makeTempDir();
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("sniffMedia", () => {
  it("detects WAV", () => {
    expect(sniffMedia(wavBytes())).toEqual({ kind: "audio", mime: "audio/wav" });
  });

  it("detects MP4 video", () => {
    expect(sniffMedia(mp4Bytes())).toEqual({ kind: "video", mime: "video/mp4" });
  });

  it("detects M4A audio from ftyp brand", () => {
    const bytes = mp4Bytes();
    bytes.write("M4A ", 8, "ascii");
    expect(sniffMedia(bytes)).toEqual({ kind: "audio", mime: "audio/mp4" });
  });

  it("detects FLAC, Ogg, WebM, FLV, and MP3", () => {
    expect(sniffMedia(Buffer.from("fLaC00000000", "ascii"))).toEqual({
      kind: "audio",
      mime: "audio/flac",
    });
    expect(sniffMedia(Buffer.from("OggS00000000", "ascii"))).toEqual({
      kind: "audio",
      mime: "audio/ogg",
    });
    expect(sniffMedia(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0]))).toEqual({
      kind: "video",
      mime: "video/webm",
    });
    expect(sniffMedia(Buffer.from("FLV000000000", "ascii"))).toEqual({
      kind: "video",
      mime: "video/x-flv",
    });
    expect(sniffMedia(Buffer.from("ID3xxxxxxxxx", "ascii"))).toEqual({
      kind: "audio",
      mime: "audio/mpeg",
    });
  });

  it("rejects PDFs", () => {
    expect(sniffMedia(pdfBytes())).toBeUndefined();
  });

  it("rejects AVIF and HEIC still images carried in ISO-BMFF containers", () => {
    const avif = mp4Bytes();
    avif.write("avif", 8, "ascii");
    const heic = mp4Bytes();
    heic.write("heic", 8, "ascii");
    const mif1 = mp4Bytes();
    mif1.write("mif1", 8, "ascii");
    expect(sniffMedia(avif)).toBeUndefined();
    expect(sniffMedia(heic)).toBeUndefined();
    expect(sniffMedia(mif1)).toBeUndefined();
  });

  it("accepts known MP4 video brands and identifies Theora Ogg as video", () => {
    for (const brand of ["isom", "iso5", "mp42", "avc1", "M4V "]) {
      const bytes = mp4Bytes();
      bytes.write(brand, 8, "ascii");
      expect(sniffMedia(bytes)).toEqual({ kind: "video", mime: "video/mp4" });
    }
    expect(sniffMedia(Buffer.from("OggS0000\x80theora000000", "binary"))).toEqual({
      kind: "video",
      mime: "video/ogg",
    });
  });

  it("rejects PNG images", () => {
    expect(sniffMedia(pngBytes())).toBeUndefined();
  });

  it("rejects UTF-8 text", () => {
    expect(sniffMedia(Buffer.from("hello world, text file", "utf8"))).toBeUndefined();
  });

  it("rejects truncated headers", () => {
    expect(sniffMedia(Buffer.from("RIFF", "ascii"))).toBeUndefined();
  });
});

describe("formatFromMime", () => {
  it("maps audio MIME types to short provider formats", () => {
    expect(formatFromMime("audio/wav")).toBe("wav");
    expect(formatFromMime("audio/mpeg")).toBe("mp3");
    expect(formatFromMime("audio/mp4")).toBe("m4a");
    expect(formatFromMime("audio/ogg")).toBe("ogg");
  });
});

describe("sanitizeName and notes", () => {
  it("strips control characters and collapses lines", () => {
    expect(sanitizeName("evil\nname\twith\u0000null")).toBe("evil name with null");
  });

  it("bounds long names to 80 characters", () => {
    expect(sanitizeName("a".repeat(400)).length).toBe(80);
  });

  it("falls back to media when the name is empty", () => {
    expect(sanitizeName("   \n\t")).toBe("media");
  });

  it("renders a bounded single-line label", () => {
    const ref = {
      v: 1 as const,
      kind: "audio" as const,
      uri: "file:///tmp/clip.wav",
      mime: "audio/wav",
      name: "clip.wav",
      bytes: 12800,
    };
    expect(mediaLabel(ref)).toBe("[audio: clip.wav (audio/wav, 12.5 KB)]");
    expect(mediaLabel({ ...ref, name: "line\n<script>".padEnd(400, "x") })).not.toContain("\n");
  });

  it("formats byte sizes", () => {
    expect(formatBytes(12)).toBe("12 B");
    expect(formatBytes(12800)).toBe("12.5 KB");
    expect(formatBytes(2 * 1024 * 1024)).toBe("2.0 MB");
  });

  it("renders a not-delivered note", () => {
    const ref = {
      v: 1 as const,
      kind: "video" as const,
      uri: "file:///tmp/a.mp4",
      mime: "video/mp4",
      name: "a.mp4",
      bytes: 10,
    };
    expect(notDeliveredNote(ref, "request limit reached")).toBe(
      "[video: a.mp4 not delivered: request limit reached]",
    );
  });
});

describe("makeToken", () => {
  it("returns unpredictable token-shaped values", () => {
    const first = makeToken();
    const second = makeToken();
    expect(first).toMatch(/^\[media-input:[0-9a-f]{24}\]$/);
    expect(second).toMatch(/^\[media-input:[0-9a-f]{24}\]$/);
    expect(second).not.toBe(first);
  });
});

describe("data URLs and file references", () => {
  it("parses base64 data URLs", () => {
    const parsed = parseDataUrl("data:audio/wav;base64,UklGRg==");
    expect(parsed).toEqual({ mime: "audio/wav", base64: "UklGRg==" });
    expect(parseDataUrl("data:audio/wav,notbase64")).toBeUndefined();
    expect(parseDataUrl("data:audio/wav;base64,***")).toBeUndefined();
  });

  it("captures audio/video file URIs and rejects PDFs and images", () => {
    const dir = tempDir();
    const wav = writeFixture(dir, "clip.wav", wavBytes());
    const mp4 = writeFixture(dir, "clip.mp4", mp4Bytes());
    const pdf = writeFixture(dir, "doc.pdf", pdfBytes());
    const png = writeFixture(dir, "img.png", pngBytes());
    expect(refFromUri(pathToFileURL(wav).href, "clip.wav", DEFAULT_MAX_ITEM_BYTES)?.mime).toBe(
      "audio/wav",
    );
    expect(refFromUri(pathToFileURL(mp4).href, "clip.mp4", DEFAULT_MAX_ITEM_BYTES)?.kind).toBe(
      "video",
    );
    expect(refFromUri(pathToFileURL(pdf).href, "doc.pdf", DEFAULT_MAX_ITEM_BYTES)).toBeUndefined();
    expect(refFromUri(pathToFileURL(png).href, "img.png", DEFAULT_MAX_ITEM_BYTES)).toBeUndefined();
  });

  it("rejects unsupported schemes and relative URIs", () => {
    expect(
      refFromUri("https://example.com/a.wav", "a.wav", DEFAULT_MAX_ITEM_BYTES),
    ).toBeUndefined();
    expect(refFromUri("relative.wav", "a.wav", DEFAULT_MAX_ITEM_BYTES)).toBeUndefined();
  });

  it("captures base64 WAV data URLs and rejects PDF data URLs", () => {
    const wav = wavBytes().toString("base64");
    expect(refFromUri(`data:audio/wav;base64,${wav}`, "a.wav", DEFAULT_MAX_ITEM_BYTES)?.bytes).toBe(
      wavBytes().length,
    );
    const pdf = pdfBytes().toString("base64");
    expect(
      refFromUri(`data:application/pdf;base64,${pdf}`, "a.pdf", DEFAULT_MAX_ITEM_BYTES),
    ).toBeUndefined();
  });

  it("enforces the item byte limit while capturing", () => {
    const dir = tempDir();
    const wav = writeFixture(dir, "clip.wav", wavBytes(200));
    expect(refFromPath(wav, 100)).toBeUndefined();
    expect(refFromPath(wav, DEFAULT_MAX_ITEM_BYTES)).toBeDefined();
  });
});

describe("guardRef and loadMediaData", () => {
  it("reads file bytes and reports matching guard", async () => {
    const dir = tempDir();
    const bytes = wavBytes(64);
    const path = writeFixture(dir, "clip.wav", bytes);
    const ref = refFromPath(path, DEFAULT_MAX_ITEM_BYTES);
    expect(ref).toBeDefined();
    if (!ref) return;
    expect(guardRef(ref, DEFAULT_MAX_ITEM_BYTES)).toBe("ok");
    const loaded = await loadMediaData(ref, DEFAULT_MAX_ITEM_BYTES);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) expect(loaded.data.equals(bytes)).toBe(true);
  });

  it("reports missing and changed files", async () => {
    const dir = tempDir();
    const path = writeFixture(dir, "clip.wav", wavBytes(64));
    const ref = refFromPath(path, DEFAULT_MAX_ITEM_BYTES);
    expect(ref).toBeDefined();
    if (!ref) return;
    writeFileSync(path, wavBytes(128));
    expect(guardRef(ref, DEFAULT_MAX_ITEM_BYTES)).toBe("changed");
    const changed = await loadMediaData(ref, DEFAULT_MAX_ITEM_BYTES);
    expect(changed).toEqual({ ok: false, reason: "changed" });
    rmSync(path);
    expect(guardRef(ref, DEFAULT_MAX_ITEM_BYTES)).toBe("missing");
    const missing = await loadMediaData(ref, DEFAULT_MAX_ITEM_BYTES);
    expect(missing).toEqual({ ok: false, reason: "missing" });
  });

  it("reports too_large before reading", async () => {
    const dir = tempDir();
    const path = writeFixture(dir, "clip.wav", wavBytes(512));
    const ref = refFromPath(path, DEFAULT_MAX_ITEM_BYTES);
    expect(ref).toBeDefined();
    if (!ref) return;
    expect(await loadMediaData(ref, 100)).toEqual({ ok: false, reason: "too_large" });
    expect(guardRef(ref, 100)).toBe("too_large");
  });

  it("rejects persisted refs whose bytes no longer match the claimed media type or digest", async () => {
    const dir = tempDir();
    const wavPath = writeFixture(dir, "clip.wav", wavBytes());
    const wavRef = refFromPath(wavPath, DEFAULT_MAX_ITEM_BYTES);
    if (!wavRef) throw new Error("fixture did not sniff");
    expect(
      await loadMediaData({ ...wavRef, sha256: "0".repeat(64) }, DEFAULT_MAX_ITEM_BYTES),
    ).toEqual({ ok: false, reason: "changed" });
    const digest = createHash("sha256").update(wavBytes()).digest("hex");
    expect(await loadMediaData({ ...wavRef, sha256: digest }, DEFAULT_MAX_ITEM_BYTES)).toEqual(
      expect.objectContaining({ ok: true }),
    );
  });

  it("rejects a persisted ref whose bytes no longer match its claimed media type", async () => {
    const dir = tempDir();
    const pdfPath = writeFixture(dir, "doc.pdf", pdfBytes());
    const fakeRef = {
      v: 1 as const,
      kind: "video" as const,
      uri: pathToFileURL(pdfPath).href,
      mime: "video/mp4",
      name: "doc.pdf",
      bytes: pdfBytes().length,
      mtimeMs: statSync(pdfPath).mtimeMs,
    };
    expect(refFromPath(pdfPath, DEFAULT_MAX_ITEM_BYTES)).toBeUndefined();
    expect(guardRef(fakeRef, DEFAULT_MAX_ITEM_BYTES)).toBe("changed");
    expect(await loadMediaData(fakeRef, DEFAULT_MAX_ITEM_BYTES)).toEqual({
      ok: false,
      reason: "changed",
    });
  });

  it("loads inline data URLs and rejects changed length", async () => {
    const bytes = wavBytes(32);
    const uri = `data:audio/wav;base64,${bytes.toString("base64")}`;
    const ref = refFromUri(uri, "a.wav", DEFAULT_MAX_ITEM_BYTES);
    expect(ref).toBeDefined();
    if (!ref) return;
    const loaded = await loadMediaData(ref, DEFAULT_MAX_ITEM_BYTES);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) expect(loaded.data.equals(bytes)).toBe(true);
    expect(guardRef({ ...ref, bytes: ref.bytes + 1 }, DEFAULT_MAX_ITEM_BYTES)).toBe("changed");
  });
});

describe("isDeliverable", () => {
  const audioRef = {
    v: 1 as const,
    kind: "audio" as const,
    uri: "file:///tmp/a.wav",
    mime: "audio/wav",
    bytes: 44,
  };
  const videoRef = { ...audioRef, kind: "video" as const, mime: "video/mp4" };

  it("requires both provider allowlist and declared modality", () => {
    expect(isDeliverable(audioRef, ["text", "audio"], "opencode-go", ["opencode-go"])).toBe(true);
    expect(isDeliverable(audioRef, ["text", "audio"], "other", ["opencode-go"])).toBe(false);
    expect(isDeliverable(audioRef, ["text", "image"], "opencode-go", ["opencode-go"])).toBe(false);
    expect(isDeliverable(audioRef, undefined, "opencode-go", ["opencode-go"])).toBe(false);
    expect(isDeliverable(videoRef, ["audio"], "opencode-go", ["opencode-go"])).toBe(false);
    expect(isDeliverable(videoRef, ["video"], "opencode-go", ["opencode-go"])).toBe(true);
  });
});
