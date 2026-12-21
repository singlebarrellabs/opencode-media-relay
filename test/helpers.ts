import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, RuntimeDeps } from "../src/index";
import { normalizeOptions } from "../src/index";
import { ReadRefCache, TokenStore } from "../src/store";

export function wavBytes(extra = 0): Buffer {
  const data = Buffer.alloc(44 + extra);
  data.write("RIFF", 0, "ascii");
  data.writeUInt32LE(36 + extra, 4);
  data.write("WAVE", 8, "ascii");
  data.write("fmt ", 12, "ascii");
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(8000, 24);
  data.writeUInt32LE(8000, 28);
  data.writeUInt16LE(1, 32);
  data.writeUInt16LE(8, 34);
  data.write("data", 36, "ascii");
  data.writeUInt32LE(extra, 40);
  return data;
}

export function mp4Bytes(extra = 0): Buffer {
  const data = Buffer.alloc(32 + extra);
  data.writeUInt32BE(24, 0);
  data.write("ftyp", 4, "ascii");
  data.write("isom", 8, "ascii");
  data.writeUInt32BE(0x200, 12);
  return data;
}

export function pdfBytes(): Buffer {
  return Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "ascii");
}

export function pngBytes(): Buffer {
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);
}

export function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "media-input-test-"));
}

export function writeFixture(dir: string, name: string, bytes: Buffer): string {
  const file = join(dir, name);
  writeFileSync(file, bytes);
  return file;
}

export interface FakeDepsOptions {
  options?: Partial<Options>;
  caps?: Record<string, readonly string[] | undefined>;
  context?: unknown;
  location?: string;
}

export function fakeDeps(config: FakeDepsOptions = {}): RuntimeDeps {
  const options = normalizeOptions({ providerIDs: ["opencode-go"], ...config.options });
  const tokens = new TokenStore();
  const readRefs = new ReadRefCache();
  return {
    options,
    tokens,
    readRefs,
    inputCaps: async (providerID: string, modelID: string) => {
      const table = config.caps ?? {
        "opencode-go/mimo": ["text", "image", "audio", "video"],
      };
      return table[`${providerID}/${modelID}`];
    },
    sessionContext: async () => config.context ?? [],
    sessionLocation: async () => config.location,
  };
}
