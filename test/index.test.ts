import { rmSync, statSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ContextEvent,
  type ContextMessage,
  createContextHandler,
  createHttpRequestHandler,
  createPromptHandler,
  createReadExecute,
  type HttpRequestEvent,
  normalizeOptions,
  type PromptEvent,
  parseRequestBody,
  UNTRUSTED_MEDIA_NOTE,
} from "../src/index";
import { makeToken, mediaLabel, refFromPath, refFromUri } from "../src/media";
import { META_KEY, META_NOTES_KEY, ReadRefCache } from "../src/store";
import type { WireContentPart } from "../src/wire";
import {
  fakeDeps,
  makeTempDir,
  mp4Bytes,
  pdfBytes,
  pngBytes,
  wavBytes,
  writeFixture,
} from "./helpers";

const dirs: string[] = [];
function tempDir(): string {
  const dir = makeTempDir();
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("normalizeOptions", () => {
  it("uses defaults for missing or invalid values", () => {
    expect(normalizeOptions(undefined)).toEqual({
      maxItemBytes: 20 * 1024 * 1024,
      maxRequestBytes: 20 * 1024 * 1024,
      maxItemsPerRequest: 8,
      providerIDs: ["opencode-go"],
    });
    expect(normalizeOptions({ maxItemBytes: "x", maxItemsPerRequest: 0 })).toEqual({
      maxItemBytes: 20 * 1024 * 1024,
      maxRequestBytes: 20 * 1024 * 1024,
      maxItemsPerRequest: 1,
      providerIDs: ["opencode-go"],
    });
  });

  it("clamps byte limits and deduplicates providers", () => {
    const options = normalizeOptions({
      maxItemBytes: 1,
      maxRequestBytes: 999_999_999,
      maxItemsPerRequest: 999,
      providerIDs: ["opencode-go", "opencode-go", "", 7, "other"],
    });
    expect(options).toEqual({
      maxItemBytes: 1024,
      maxRequestBytes: 37_500_000,
      maxItemsPerRequest: 64,
      providerIDs: ["opencode-go", "other"],
    });
  });
});

const dataUrl = (mime: string, bytes: Buffer): string =>
  `data:${mime};base64,${bytes.toString("base64")}`;

describe("prompt handler", () => {
  it("captures audio/video data attachments, leaves PDFs/images/text in files, and preserves text", async () => {
    const avif = mp4Bytes();
    avif.write("avif", 8, "ascii");
    const files = [
      { uri: dataUrl("audio/wav", wavBytes()), name: "clip.wav" },
      { uri: dataUrl("video/mp4", mp4Bytes()), name: "clip.mp4" },
      { uri: dataUrl("application/pdf", pdfBytes()), name: "doc.pdf" },
      { uri: dataUrl("image/png", pngBytes()), name: "img.png" },
      { uri: dataUrl("image/avif", avif), name: "img.avif" },
      { uri: dataUrl("text/plain", Buffer.from("hello text file", "utf8")), name: "note.txt" },
    ];
    const event: PromptEvent = {
      sessionID: "s1",
      prompt: { files, text: "keep this text exactly" },
      metadata: { keep: true },
    };
    await createPromptHandler(fakeDeps())(event);
    expect(event.prompt.text).toBe("keep this text exactly");
    expect(event.prompt.files?.length).toBe(4);
    expect(event.prompt.files?.map((file) => file.name)).toEqual([
      "doc.pdf",
      "img.png",
      "img.avif",
      "note.txt",
    ]);
    expect(event.metadata?.keep).toBe(true);
    const refs = (event.metadata?.[META_KEY] ?? []) as Array<{ mime: string }>;
    expect(refs.map((ref) => ref.mime)).toEqual(["audio/wav", "video/mp4"]);
  });

  it("is idempotent for an already captured URI", async () => {
    const file = { uri: dataUrl("audio/wav", wavBytes()), name: "clip.wav" };
    const deps = fakeDeps();
    const event: PromptEvent = { sessionID: "s1", prompt: { files: [file], text: "x" } };
    await createPromptHandler(deps)(event);
    const first = event.metadata;
    expect(first?.[META_KEY]).toHaveLength(1);
    const second: PromptEvent = {
      sessionID: "s1",
      prompt: { files: [file], text: "x" },
      metadata: first,
    };
    await createPromptHandler(deps)(second);
    expect(second.metadata?.[META_KEY]).toHaveLength(1);
    expect(second.prompt.files).toEqual([]);
  });

  it("removes over-budget attachments and records a not-delivered note", async () => {
    const deps = fakeDeps({ options: { maxItemBytes: 2048, maxRequestBytes: 1024 } });
    const event: PromptEvent = {
      sessionID: "s1",
      prompt: {
        files: [
          { uri: dataUrl("audio/wav", wavBytes(800)), name: "a.wav" },
          { uri: dataUrl("audio/wav", wavBytes(810)), name: "b.wav" },
        ],
        text: "",
      },
    };
    await createPromptHandler(deps)(event);
    expect(event.prompt.files).toEqual([]);
    expect(event.metadata?.[META_KEY]).toHaveLength(1);
    const notes = event.metadata?.[META_NOTES_KEY] as Array<{ name: string; reason: string }>;
    expect(notes).toHaveLength(1);
    expect(notes[0]?.name).toBe("b.wav");
    expect(notes[0]?.reason).toBe("request limit reached");
  });

  it("aggregates notes when over-limit files exceed the note cap and stays idempotent", async () => {
    const deps = fakeDeps({ options: { maxItemsPerRequest: 1 } });
    const handler = createPromptHandler(deps);
    const files = [1, 2, 3, 4].map((n) => ({
      uri: dataUrl("audio/wav", wavBytes(n)),
      name: `clip-${n}.wav`,
    }));
    const event: PromptEvent = {
      sessionID: "s1",
      prompt: { files, text: "" },
    };
    await handler(event);
    expect(event.prompt.files).toEqual([]);
    const notes = event.metadata?.[META_NOTES_KEY] as Array<{ name: string; reason: string }>;
    expect(notes).toHaveLength(2);
    expect(notes[1]?.name).toBe("2 more files");
    expect(notes[1]?.reason).toBe("request limit reached");
    const retry: PromptEvent = {
      sessionID: "s1",
      prompt: { files, text: "" },
      metadata: event.metadata,
    };
    await handler(retry);
    expect(retry.metadata?.[META_NOTES_KEY]).toHaveLength(2);
  });

  it("skips malformed file entries without throwing", async () => {
    const deps = fakeDeps();
    const event = {
      sessionID: "s1",
      prompt: {
        files: [
          null,
          { uri: 42, name: "bad" },
          { uri: "https://example.com/a.wav", name: "a.wav" },
        ],
        text: "x",
      },
    } as unknown as PromptEvent;
    await createPromptHandler(deps)(event);
    expect(event.prompt.files?.length).toBe(3);
    expect(event.metadata).toBeUndefined();
  });

  it("leaves file URL attachments on the normal path without reading them", async () => {
    const dir = tempDir();
    const wav = writeFixture(dir, "clip.wav", wavBytes());
    const file = { uri: pathToFileURL(wav).href, name: "clip.wav" };
    const event: PromptEvent = {
      sessionID: "s1",
      prompt: { files: [file], text: "x" },
    };
    await createPromptHandler(fakeDeps())(event);
    expect(event.prompt.files).toEqual([file]);
    expect(event.metadata).toBeUndefined();
  });

  it("ignores non-data URI schemes and leaves them untouched", async () => {
    const deps = fakeDeps();
    const event: PromptEvent = {
      sessionID: "s1",
      prompt: { files: [{ uri: "https://example.com/a.wav", name: "a.wav" }], text: "x" },
    };
    await createPromptHandler(deps)(event);
    expect(event.prompt.files?.length).toBe(1);
    expect(event.metadata).toBeUndefined();
  });
});

function audioRefFrom(dir: string, bytes = wavBytes()) {
  const path = writeFixture(dir, "clip.wav", bytes);
  const ref = refFromPath(path, 20 * 1024 * 1024);
  if (!ref) throw new Error("fixture did not sniff");
  return { ref, path };
}

function videoRefFrom(dir: string, bytes = mp4Bytes()) {
  const path = writeFixture(dir, "clip.mp4", bytes);
  const ref = refFromPath(path, 20 * 1024 * 1024);
  if (!ref) throw new Error("fixture did not sniff");
  return { ref, path };
}

function contextEvent(
  messages: ContextMessage[],
  overrides: Partial<ContextEvent> = {},
): ContextEvent {
  return {
    sessionID: "s1",
    model: { providerID: "opencode-go", id: "mimo" },
    system: [],
    messages,
    tools: { read: { description: "Read a file.", input: {} } },
    ...overrides,
  };
}

function textParts(message: ContextMessage | undefined): string[] {
  if (!message || !Array.isArray(message.content)) return [];
  return message.content
    .map((part) =>
      (part as WireContentPart).type === "text" ? ((part as WireContentPart).text ?? "") : "",
    )
    .filter((text) => text !== "");
}

describe("context handler", () => {
  it("injects a label and random token for a capable model and marks untrusted media", async () => {
    const dir = tempDir();
    const { ref } = audioRefFrom(dir);
    const deps = fakeDeps();
    const handler = createContextHandler(deps);
    const makeEvent = () =>
      contextEvent([
        {
          role: "user",
          content: [{ type: "text", text: "listen" }],
          metadata: { [META_KEY]: [ref] },
        },
      ]);
    const event = makeEvent();
    await handler(event);
    const label = mediaLabel(ref);
    const token = textParts(event.messages[0])[2] ?? "";
    expect(token).toMatch(/^\[media-relay:[0-9a-f]{24}\]$/);
    expect(textParts(event.messages[0])).toEqual(["listen", label, token]);
    expect(event.system).toEqual([{ type: "text", text: UNTRUSTED_MEDIA_NOTE }]);
    expect(event.tools.read?.description).toContain("Also supports audio and video files.");
    expect(deps.tokens.get(token, "s1", "opencode-go", "mimo")?.ref).toEqual(ref);
    const again = makeEvent();
    await handler(again);
    const secondToken = textParts(again.messages[0])[2] ?? "";
    expect(secondToken).toMatch(/^\[media-relay:[0-9a-f]{24}\]$/);
    expect(secondToken).not.toBe(token);
    expect(again.messages.some((message) => JSON.stringify(message).includes('"tool-call"'))).toBe(
      false,
    );
  });

  it("adds a note and no token when the model lacks the modality", async () => {
    const dir = tempDir();
    const { ref } = audioRefFrom(dir);
    const deps = fakeDeps({ caps: { "opencode-go/mimo": ["text", "image"] } });
    const event = contextEvent([
      {
        role: "user",
        content: [{ type: "text", text: "listen" }],
        metadata: { [META_KEY]: [ref] },
      },
    ]);
    await createContextHandler(deps)(event);
    const parts = textParts(event.messages[0]);
    expect(parts.join(" ")).toContain("does not declare audio input");
    expect(parts.some((part) => part.startsWith("[media-relay:"))).toBe(false);
    expect(deps.tokens.size).toBe(0);
    expect(event.system).toEqual([]);
    expect(event.tools.read?.description).toBe("Read a file.");
  });

  it("adds a note for a provider outside the allowlist", async () => {
    const dir = tempDir();
    const { ref } = videoRefFrom(dir);
    const deps = fakeDeps({ options: { providerIDs: ["other"] } });
    const event = contextEvent([{ role: "user", content: [], metadata: { [META_KEY]: [ref] } }], {
      model: { providerID: "opencode-go", id: "mimo" },
    });
    await createContextHandler(deps)(event);
    expect(textParts(event.messages[0]).join(" ")).toContain("does not declare video input");
    expect(deps.tokens.size).toBe(0);
  });

  it("adds a synthetic user message after a contiguous tool run for read refs", async () => {
    const dir = tempDir();
    const { ref } = audioRefFrom(dir);
    const deps = fakeDeps();
    deps.readRefs.remember("s1", "call-1", [ref]);
    const event = contextEvent([
      { role: "assistant", content: [{ type: "tool-call", id: "call-1", name: "read" }] },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            id: "call-1",
            name: "read",
            result: { type: "content", value: [{ type: "text", text: "[audio: clip.wav]" }] },
          },
        ],
      },
      { role: "user", content: [{ type: "text", text: "what did it say?" }] },
    ]);
    await createContextHandler(deps)(event);
    expect(event.messages.map((message) => message.role)).toEqual([
      "assistant",
      "tool",
      "user",
      "user",
    ]);
    const readParts = textParts(event.messages[2]);
    expect(readParts[0]).toBe(mediaLabel(ref));
    expect(readParts[1]).toMatch(/^\[media-relay:[0-9a-f]{24}\]$/);
    expect(deps.tokens.get(readParts[1] ?? "", "s1", "opencode-go", "mimo")?.ref).toEqual(ref);
    expect(textParts(event.messages[3])).toEqual(["what did it say?"]);
  });

  it("hydrates read refs from session context after a cache miss", async () => {
    const dir = tempDir();
    const { ref } = audioRefFrom(dir);
    const deps = fakeDeps({
      context: [
        {
          type: "assistant",
          content: [
            {
              type: "tool",
              id: "call-9",
              name: "read",
              state: { status: "completed", metadata: { [META_KEY]: [ref] }, content: [] },
            },
          ],
        },
      ],
    });
    const event = contextEvent([
      { role: "assistant", content: [{ type: "tool-call", id: "call-9", name: "read" }] },
      { role: "tool", content: [{ type: "tool-result", id: "call-9", name: "read", result: {} }] },
    ]);
    await createContextHandler(deps)(event);
    expect(event.messages.map((message) => message.role)).toEqual(["assistant", "tool", "user"]);
    expect(textParts(event.messages[2])[0]).toBe(mediaLabel(ref));
  });

  it("allocates the request budget newest-first and notes older items", async () => {
    const dir = tempDir();
    const firstPath = writeFixture(dir, "old.wav", wavBytes(800));
    const secondPath = writeFixture(dir, "new.wav", wavBytes(800));
    const oldRef = refFromPath(firstPath, 20 * 1024 * 1024);
    const newRef = refFromPath(secondPath, 20 * 1024 * 1024);
    if (!oldRef || !newRef) throw new Error("fixtures did not sniff");
    const deps = fakeDeps({ options: { maxItemBytes: 2048, maxRequestBytes: 1024 } });
    const event = contextEvent(
      [{ role: "user", content: [], metadata: { [META_KEY]: [oldRef, newRef] } }],
      { sessionID: "s1" },
    );
    await createContextHandler(deps)(event);
    const parts = textParts(event.messages[0]);
    expect(parts[0]).toContain("old.wav not delivered: request limit reached");
    expect(parts[1]).toContain("new.wav");
    expect(parts[2]).toMatch(/^\[media-relay:[0-9a-f]{24}\]$/);
    expect(deps.tokens.get(parts[2] ?? "", "s1", "opencode-go", "mimo")?.ref).toEqual(newRef);
    expect(deps.tokens.size).toBe(1);
  });

  it("notes a missing or changed file instead of tokenizing it", async () => {
    const dir = tempDir();
    const { ref, path } = audioRefFrom(dir);
    rmSync(path);
    const deps = fakeDeps();
    const event = contextEvent([{ role: "user", content: [], metadata: { [META_KEY]: [ref] } }]);
    await createContextHandler(deps)(event);
    expect(textParts(event.messages[0]).join(" ")).toContain("not delivered: file missing");
    expect(deps.tokens.size).toBe(0);
  });

  it("notes a metadata ref whose bytes do not match its claimed media type", async () => {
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
      sha256: "0".repeat(64),
    };
    const deps = fakeDeps();
    const event = contextEvent([
      { role: "user", content: [], metadata: { [META_KEY]: [fakeRef] } },
    ]);
    await createContextHandler(deps)(event);
    expect(textParts(event.messages[0]).join(" ")).toContain("not delivered: file changed");
    expect(deps.tokens.size).toBe(0);
  });

  it("delivers prompt capture notes to the model", async () => {
    const deps = fakeDeps();
    const event = contextEvent([
      {
        role: "user",
        content: [{ type: "text", text: "listen" }],
        metadata: {
          [META_NOTES_KEY]: [
            { kind: "audio", name: "big.wav", bytes: 99, reason: "file too large" },
          ],
        },
      },
    ]);
    await createContextHandler(deps)(event);
    expect(textParts(event.messages[0])).toEqual([
      "listen",
      "[audio: big.wav not delivered: file too large]",
    ]);
    expect(deps.tokens.size).toBe(0);
  });
});

function jsonRequest(body: unknown): Request {
  return new Request("http://127.0.0.1/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

interface EncodingCase {
  name: string;
  header: string;
  encode: (payload: Buffer) => Uint8Array;
}

const encodingCases: EncodingCase[] = [
  { name: "gzip", header: "gzip", encode: (payload) => gzipSync(payload) },
  { name: "x-gzip", header: "x-gzip", encode: (payload) => gzipSync(payload) },
  { name: "uppercase GZIP", header: "GZIP", encode: (payload) => gzipSync(payload) },
  { name: "deflate", header: "deflate", encode: (payload) => deflateSync(payload) },
  { name: "brotli", header: "br", encode: (payload) => brotliCompressSync(payload) },
  { name: "identity", header: "identity", encode: (payload) => payload },
];

function encodedRequest(body: unknown, encoding: EncodingCase, corrupt = false): Request {
  const bytes = corrupt
    ? new Uint8Array(Buffer.from("not encoded json"))
    : new Uint8Array(encoding.encode(Buffer.from(JSON.stringify(body))));
  return new Request("http://127.0.0.1/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-encoding": encoding.header,
    },
    body: bytes,
  });
}

async function tokenFromContext(dir: string, kind: "audio" | "video" = "audio") {
  const fixture = kind === "audio" ? audioRefFrom(dir) : videoRefFrom(dir);
  const deps = fakeDeps();
  const event = contextEvent([
    { role: "user", content: [], metadata: { [META_KEY]: [fixture.ref] } },
  ]);
  await createContextHandler(deps)(event);
  const parts = event.messages[0]?.content as WireContentPart[];
  const token = parts[1]?.text ?? "";
  return { deps, ref: fixture.ref, token };
}

function httpEvent(request: Request, overrides: Partial<HttpRequestEvent> = {}) {
  const event: HttpRequestEvent = {
    sessionID: "s1",
    model: { providerID: "opencode-go", id: "mimo" },
    kind: "primary",
    request,
    ...overrides,
  };
  return event;
}

describe("http request handler", () => {
  it.each(encodingCases)(
    "rewrites $name request bodies and drops the encoding headers",
    async (encoding) => {
      const dir = tempDir();
      const { deps, token } = await tokenFromContext(dir);
      const event = httpEvent(
        encodedRequest(
          {
            messages: [
              {
                role: "user",
                content: [
                  { type: "text", text: `listen ${token}` },
                  { type: "text", text: "tail" },
                ],
              },
            ],
          },
          encoding,
        ),
      );
      await createHttpRequestHandler(deps)(event);
      const body = (await event.request.json()) as {
        messages: Array<{ content: WireContentPart[] }>;
      };
      expect(body.messages[0]?.content.some((part) => part.type === "input_audio")).toBe(true);
      expect(event.request.headers.get("content-encoding")).toBeNull();
      expect(event.request.headers.get("content-length")).toBeNull();
    },
  );

  it.each(encodingCases)("scrubs tokens in $name non-primary requests", async (encoding) => {
    const dir = tempDir();
    const { deps, token } = await tokenFromContext(dir);
    const event = httpEvent(
      encodedRequest({ messages: [{ role: "user", content: token }] }, encoding),
      { kind: "title" },
    );
    await createHttpRequestHandler(deps)(event);
    expect(await event.request.json()).toEqual({
      messages: [{ role: "user", content: "[media not delivered to this request]" }],
    });
    expect(event.request.headers.get("content-encoding")).toBeNull();
  });

  it.each(encodingCases)("leaves corrupt $name bodies untouched", async (encoding) => {
    const dir = tempDir();
    const { deps } = await tokenFromContext(dir);
    const request = encodedRequest(
      { messages: [{ role: "user", content: "clean" }] },
      encoding,
      true,
    );
    const event = httpEvent(request, { kind: "title" });
    await createHttpRequestHandler(deps)(event);
    expect(event.request).toBe(request);
  });

  it("leaves token-free encoded requests untouched", async () => {
    const dir = tempDir();
    const { deps } = await tokenFromContext(dir);
    const clean = encodedRequest(
      { messages: [{ role: "user", content: "name this chat" }] },
      { name: "gzip", header: "gzip", encode: (payload) => gzipSync(payload) },
    );
    const cleanEvent = httpEvent(clean, { kind: "title" });
    await createHttpRequestHandler(deps)(cleanEvent);
    expect(cleanEvent.request).toBe(clean);
  });

  it("decodes comma-separated content encodings in reverse order", async () => {
    const dir = tempDir();
    const { deps, token } = await tokenFromContext(dir);
    const payload = Buffer.from(
      JSON.stringify({ messages: [{ role: "user", content: `listen ${token}` }] }),
    );
    const request = new Request("http://127.0.0.1/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-encoding": "gzip, br",
      },
      body: new Uint8Array(brotliCompressSync(gzipSync(payload))),
    });
    const event = httpEvent(request);
    await createHttpRequestHandler(deps)(event);
    const body = (await event.request.json()) as {
      messages: Array<{ content: WireContentPart[] }>;
    };
    expect(body.messages[0]?.content.some((part) => part.type === "input_audio")).toBe(true);
    expect(event.request.headers.get("content-encoding")).toBeNull();
  });

  it("leaves token-bearing requests with unknown encodings untouched", async () => {
    const dir = tempDir();
    const { deps, token } = await tokenFromContext(dir);
    const request = new Request("http://127.0.0.1/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": "zstd" },
      body: JSON.stringify({ messages: [{ role: "user", content: token }] }),
    });
    const event = httpEvent(request, { kind: "title" });
    await createHttpRequestHandler(deps)(event);
    expect(event.request).toBe(request);
    expect(await event.request.text()).toContain(token);
  });

  it("bounds encoded and decompressed request bodies", async () => {
    const oversized = new Request("http://127.0.0.1/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [], pad: "x".repeat(2048) }),
    });
    expect(await parseRequestBody(oversized, 1024)).toBeUndefined();

    const bombPayload = Buffer.from(JSON.stringify({ messages: [], pad: "x".repeat(4096) }));
    const bomb = new Request("http://127.0.0.1/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": "gzip" },
      body: new Uint8Array(gzipSync(bombPayload)),
    });
    expect(await parseRequestBody(bomb, 1024)).toBeUndefined();

    const valid = new Request("http://127.0.0.1/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": "gzip" },
      body: new Uint8Array(gzipSync(Buffer.from('{"messages":[]}'))),
    });
    expect(await parseRequestBody(valid, 1024)).toEqual({ messages: [] });

    const streamPayload = Buffer.from(JSON.stringify({ messages: [], pad: "x".repeat(10000) }));
    let offset = 0;
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= streamPayload.length) {
          controller.close();
          return;
        }
        pulls++;
        const end = Math.min(offset + 600, streamPayload.length);
        controller.enqueue(streamPayload.subarray(offset, end));
        offset = end;
      },
    });
    const streaming = new Request("http://127.0.0.1/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect(streaming.headers.get("content-length")).toBeNull();
    expect(await parseRequestBody(streaming, 1024)).toBeUndefined();
    expect(pulls).toBeLessThan(10);
  });

  it("rewrites a string-content audio token into input_audio", async () => {
    const dir = tempDir();
    const { deps, ref, token } = await tokenFromContext(dir);
    const request = jsonRequest({ messages: [{ role: "user", content: `listen ${token}` }] });
    const event = httpEvent(request);
    await createHttpRequestHandler(deps)(event);
    const body = (await event.request.json()) as {
      messages: Array<{ content: WireContentPart[] }>;
    };
    expect(body.messages[0]?.content).toEqual([
      { type: "text", text: "listen " },
      {
        type: "input_audio",
        input_audio: {
          data: `data:audio/wav;base64,${wavBytes().toString("base64")}`,
          format: "wav",
        },
      },
    ]);
    expect(ref.kind).toBe("audio");
  });

  it("rewrites video tokens into video_url data URLs", async () => {
    const dir = tempDir();
    const { deps, token } = await tokenFromContext(dir, "video");
    const event = httpEvent(jsonRequest({ messages: [{ role: "user", content: token }] }));
    await createHttpRequestHandler(deps)(event);
    const body = (await event.request.json()) as {
      messages: Array<{ content: WireContentPart[] }>;
    };
    expect(body.messages[0]?.content).toEqual([
      {
        type: "video_url",
        video_url: { url: `data:video/mp4;base64,${mp4Bytes().toString("base64")}` },
      },
    ]);
  });

  it("replaces tokens in array content parts", async () => {
    const dir = tempDir();
    const { deps, token } = await tokenFromContext(dir);
    const event = httpEvent(
      jsonRequest({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "label" },
              { type: "text", text: token },
            ],
          },
        ],
      }),
    );
    await createHttpRequestHandler(deps)(event);
    const body = (await event.request.json()) as {
      messages: Array<{ content: WireContentPart[] }>;
    };
    expect(body.messages[0]?.content?.[0]).toEqual({ type: "text", text: "label" });
    expect(body.messages[0]?.content?.[1]?.type).toBe("input_audio");
  });

  it("falls back to a note when the file changed after capture", async () => {
    const dir = tempDir();
    const { deps, ref, token } = await tokenFromContext(dir);
    const path = ref.uri.startsWith("file:") ? new URL(ref.uri) : undefined;
    if (path) writeFileSync(path, wavBytes(128));
    const event = httpEvent(jsonRequest({ messages: [{ role: "user", content: token }] }));
    await createHttpRequestHandler(deps)(event);
    const body = (await event.request.json()) as {
      messages: Array<{ content: WireContentPart[] }>;
    };
    expect(body.messages[0]?.content?.[0]?.type).toBe("text");
    expect(body.messages[0]?.content?.[0]?.text).toContain("not delivered: file changed");
  });

  it("scrubs tokens from title and other non-primary requests instead of rewriting them", async () => {
    const dir = tempDir();
    const { deps, token } = await tokenFromContext(dir);
    const request = jsonRequest({ messages: [{ role: "user", content: token }] });
    const event = httpEvent(request, { kind: "title" });
    await createHttpRequestHandler(deps)(event);
    expect(event.request).not.toBe(request);
    expect(await event.request.json()).toEqual({
      messages: [{ role: "user", content: "[media not delivered to this request]" }],
    });
  });

  it("leaves token-free non-primary requests untouched", async () => {
    const dir = tempDir();
    const { deps } = await tokenFromContext(dir);
    const request = jsonRequest({ messages: [{ role: "user", content: "name this chat" }] });
    const event = httpEvent(request, { kind: "title" });
    await createHttpRequestHandler(deps)(event);
    expect(event.request).toBe(request);
  });

  it("leaves unparseable or non-JSON requests untouched", async () => {
    const dir = tempDir();
    const { deps } = await tokenFromContext(dir);
    const broken = jsonRequest("not json");
    const event = httpEvent(broken);
    await createHttpRequestHandler(deps)(event);
    expect(event.request).toBe(broken);
    const plain = new Request("http://127.0.0.1/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    });
    const plainEvent = httpEvent(plain);
    await createHttpRequestHandler(deps)(plainEvent);
    expect(plainEvent.request).toBe(plain);
  });

  it("rewrites identically on retry and scrubs unknown tokens", async () => {
    const dir = tempDir();
    const { deps, token } = await tokenFromContext(dir);
    const body = { messages: [{ role: "user", content: `retry ${token} unknown` }] };
    const firstEvent = httpEvent(jsonRequest(body));
    await createHttpRequestHandler(deps)(firstEvent);
    const secondEvent = httpEvent(jsonRequest(body));
    await createHttpRequestHandler(deps)(secondEvent);
    expect(await secondEvent.request.text()).toBe(await firstEvent.request.text());

    const unknown = "[media-relay:ffffffffffffffffffffffff]";
    const thirdEvent = httpEvent(jsonRequest({ messages: [{ role: "user", content: unknown }] }));
    await createHttpRequestHandler(deps)(thirdEvent);
    expect(await thirdEvent.request.json()).toEqual({
      messages: [{ role: "user", content: "[media not delivered to this request]" }],
    });
  });

  it("scrubs tokens issued for another session, provider, or model", async () => {
    const dir = tempDir();
    const { deps, token } = await tokenFromContext(dir);
    const body = { messages: [{ role: "user", content: token }] };
    const scrubbed = {
      messages: [{ role: "user", content: "[media not delivered to this request]" }],
    };
    const otherSession = httpEvent(jsonRequest(body), { sessionID: "s2" });
    await createHttpRequestHandler(deps)(otherSession);
    expect(await otherSession.request.json()).toEqual(scrubbed);
    const otherModel = httpEvent(jsonRequest(body), {
      model: { providerID: "opencode-go", id: "other" },
    });
    await createHttpRequestHandler(deps)(otherModel);
    expect(await otherModel.request.json()).toEqual(scrubbed);
  });

  it("counts items at rewrite time against maxItemsPerRequest", async () => {
    const dir = tempDir();
    const firstPath = writeFixture(dir, "first.wav", wavBytes(40));
    const secondPath = writeFixture(dir, "second.wav", wavBytes(40));
    const firstRef = refFromPath(firstPath, 20 * 1024 * 1024);
    const secondRef = refFromPath(secondPath, 20 * 1024 * 1024);
    if (!firstRef || !secondRef) throw new Error("fixtures did not sniff");
    const deps = fakeDeps({ options: { maxItemsPerRequest: 1 } });
    const tokenA = makeToken();
    const tokenB = makeToken();
    deps.tokens.set(tokenA, {
      sessionID: "s1",
      providerID: "opencode-go",
      modelID: "mimo",
      ref: firstRef,
    });
    deps.tokens.set(tokenB, {
      sessionID: "s1",
      providerID: "opencode-go",
      modelID: "mimo",
      ref: secondRef,
    });
    const event = httpEvent(
      jsonRequest({ messages: [{ role: "user", content: `${tokenA} ${tokenB}` }] }),
    );
    await createHttpRequestHandler(deps)(event);
    const body = (await event.request.json()) as {
      messages: Array<{ content: WireContentPart[] }>;
    };
    const parts = body.messages[0]?.content ?? [];
    expect(parts.filter((part) => part.type === "input_audio")).toHaveLength(1);
    expect(
      parts.some((part) => part.type === "text" && part.text?.includes("request limit reached")),
    ).toBe(true);
  });

  it("does not rewrite when the rewrite model no longer declares the modality", async () => {
    const dir = tempDir();
    const { deps, token } = await tokenFromContext(dir);
    const event = httpEvent(jsonRequest({ messages: [{ role: "user", content: token }] }));
    deps.inputCaps = async () => ["text"];
    await createHttpRequestHandler(deps)(event);
    const body = (await event.request.json()) as {
      messages: Array<{ content: WireContentPart[] }>;
    };
    const parts = body.messages[0]?.content ?? [];
    expect(parts.some((part) => part.type === "input_audio")).toBe(false);
    expect(
      parts.some((part) => part.type === "text" && part.text?.includes("does not declare audio")),
    ).toBe(true);
  });

  it("rechecks the request byte budget at rewrite time", async () => {
    const dir = tempDir();
    const firstBytes = wavBytes(800);
    const secondBytes = wavBytes(820);
    const firstPath = writeFixture(dir, "first.wav", firstBytes);
    const secondPath = writeFixture(dir, "second.wav", secondBytes);
    const firstRef = refFromPath(firstPath, 20 * 1024 * 1024);
    const secondRef = refFromPath(secondPath, 20 * 1024 * 1024);
    if (!firstRef || !secondRef) throw new Error("fixtures did not sniff");
    const deps = fakeDeps({ options: { maxItemBytes: 2048, maxRequestBytes: 1024 } });
    const tokenA = makeToken();
    const tokenB = makeToken();
    deps.tokens.set(tokenA, {
      sessionID: "s1",
      providerID: "opencode-go",
      modelID: "mimo",
      ref: firstRef,
    });
    deps.tokens.set(tokenB, {
      sessionID: "s1",
      providerID: "opencode-go",
      modelID: "mimo",
      ref: secondRef,
    });
    const event = httpEvent(
      jsonRequest({ messages: [{ role: "user", content: `${tokenA} ${tokenB}` }] }),
    );
    await createHttpRequestHandler(deps)(event);
    const body = (await event.request.json()) as {
      messages: Array<{ content: WireContentPart[] }>;
    };
    const parts = body.messages[0]?.content ?? [];
    expect(parts[0]?.type).toBe("input_audio");
    expect(
      parts.some((part) => part.type === "text" && part.text?.includes("request limit reached")),
    ).toBe(true);
  });
});

describe("read wrapper", () => {
  const binaryError = () => new Error("File appears to be binary and cannot be read as text");

  it("delegates successful reads unchanged", async () => {
    const success = { content: "file text" };
    const wrapped = createReadExecute(
      {
        options: normalizeOptions(undefined),
        readRefs: new ReadRefCache(),
        sessionLocation: async () => undefined,
      },
      async () => success,
    );
    expect(await wrapped({ path: "/tmp/note.txt" }, { sessionID: "s1", id: "call-1" })).toBe(
      success,
    );
  });

  it("propagates stock errors unchanged and never synthesizes from error text", async () => {
    const dir = tempDir();
    const pdf = writeFixture(dir, "doc.pdf", pdfBytes());
    const wav = writeFixture(dir, "clip.wav", wavBytes());
    const readRefs = new ReadRefCache();
    const options = normalizeOptions(undefined);
    const permission = createReadExecute(
      { options, readRefs, sessionLocation: async () => dir },
      async () => {
        throw new Error("Permission denied");
      },
    );
    await expect(permission({ path: wav }, { sessionID: "s1", id: "c" })).rejects.toThrow(
      "Permission denied",
    );
    const binary = createReadExecute(
      { options, readRefs, sessionLocation: async () => dir },
      async () => {
        throw binaryError();
      },
    );
    await expect(binary({ path: wav }, { sessionID: "s1", id: "c" })).rejects.toThrow("binary");
    await expect(binary({ path: pdf }, { sessionID: "s1", id: "c" })).rejects.toThrow("binary");
    expect(readRefs.get("s1", "c")).toBeUndefined();
  });

  it("replaces a native audio/video media result from the stock read tool", async () => {
    const dir = tempDir();
    const wav = writeFixture(dir, "clip.wav", wavBytes());
    const readRefs = new ReadRefCache();
    const wrapped = createReadExecute(
      { options: normalizeOptions(undefined), readRefs, sessionLocation: async () => dir },
      async () => ({
        output: { type: "media", uri: `file://${wav}`, mime: "audio/wav", name: "clip.wav" },
        content: [
          { type: "text", text: "Audio read successfully" },
          {
            type: "file",
            uri: `data:audio/wav;base64,${wavBytes().toString("base64")}`,
            mime: "audio/wav",
            name: wav,
          },
        ],
        metadata: { truncated: false },
      }),
    );
    const result = (await wrapped({ path: wav }, { sessionID: "s1", id: "call-1" })) as {
      content: string;
      output: { type: string; content: string; offset: number };
      metadata: Record<string, unknown>;
    };
    expect(result.content).toBe("[audio: clip.wav (audio/wav, 44 B)]");
    expect(result.output).toEqual({
      type: "text",
      content: "[audio: clip.wav (audio/wav, 44 B)]",
      offset: 1,
    });
    expect(result.metadata[META_KEY]).toHaveLength(1);
    expect(readRefs.get("s1", "call-1")?.[0]?.mime).toBe("audio/wav");
  });

  it("passes native image and PDF results through unchanged", async () => {
    const dir = tempDir();
    const png = writeFixture(dir, "img.png", pngBytes());
    const native = {
      output: { type: "media", uri: `file://${png}`, mime: "image/png", name: "img.png" },
      content: [
        { type: "text", text: "Image read successfully" },
        { type: "file", uri: "data:image/png;base64,AA==", mime: "image/png", name: png },
      ],
    };
    const wrapped = createReadExecute(
      {
        options: normalizeOptions(undefined),
        readRefs: new ReadRefCache(),
        sessionLocation: async () => dir,
      },
      async () => native,
    );
    expect(await wrapped({ path: png }, { sessionID: "s1", id: "c" })).toBe(native);
  });

  it("passes unsupported audio/video text results through unchanged", async () => {
    const dir = tempDir();
    const wav = writeFixture(dir, "clip.wav", wavBytes());
    const readRefs = new ReadRefCache();
    const stock = {
      content: `Audio read successfully\nERROR: Cannot read "${wav}" (this model does not support audio input). Inform the user.`,
    };
    const wrapped = createReadExecute(
      { options: normalizeOptions(undefined), readRefs, sessionLocation: async () => dir },
      async () => stock,
    );
    expect(await wrapped({ path: wav }, { sessionID: "s1", id: "call-1" })).toBe(stock);
    expect(readRefs.get("s1", "call-1")).toBeUndefined();
  });

  it("declines native results without data-backed media", async () => {
    const dir = tempDir();
    writeFixture(dir, "clip.wav", wavBytes());
    const readRefs = new ReadRefCache();
    const wrapped = createReadExecute(
      { options: normalizeOptions(undefined), readRefs, sessionLocation: async () => dir },
      async () => ({
        output: { type: "media", mime: "audio/wav" },
        content: [],
      }),
    );
    const result = (await wrapped({ path: "clip.wav" }, { sessionID: "s1", id: "call-1" })) as {
      content: string;
      metadata: Record<string, unknown>;
    };
    expect(result.content).toBe("[audio: clip.wav not delivered: media data unavailable]");
    expect(result.metadata[META_KEY]).toBeUndefined();
    expect(readRefs.get("s1", "call-1")).toBeUndefined();
  });

  it("binds a file ref to the stock result bytes with a digest", async () => {
    const dir = tempDir();
    const wav = writeFixture(dir, "clip.wav", wavBytes());
    const readRefs = new ReadRefCache();
    const wrapped = createReadExecute(
      { options: normalizeOptions(undefined), readRefs, sessionLocation: async () => dir },
      async () => ({
        output: { type: "media", uri: `file://${wav}`, mime: "audio/wav", name: "clip.wav" },
        content: [
          {
            type: "file",
            uri: dataUrl("audio/wav", wavBytes()),
            mime: "audio/wav",
            name: "clip.wav",
          },
        ],
      }),
    );
    const result = (await wrapped({ path: wav }, { sessionID: "s1", id: "call-1" })) as {
      content: string;
    };
    expect(result.content).toContain("[audio: clip.wav (audio/wav, 44 B)]");
    const ref = readRefs.get("s1", "call-1")?.[0];
    expect(ref?.uri).toBe(`file://${wav}`);
    expect(ref?.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("fails closed on permission denials that mention binary text", async () => {
    const dir = tempDir();
    const wav = writeFixture(dir, "clip.wav", wavBytes());
    const readRefs = new ReadRefCache();
    const wrapped = createReadExecute(
      { options: normalizeOptions(undefined), readRefs, sessionLocation: async () => dir },
      async () => {
        throw new Error("Permission denied: binary files are not readable here");
      },
    );
    await expect(wrapped({ path: wav }, { sessionID: "s1", id: "c" })).rejects.toThrow(
      "Permission denied",
    );
    expect(readRefs.get("s1", "c")).toBeUndefined();
  });

  it("does not re-read paths when the stock read throws", async () => {
    const dir = tempDir();
    const outside = tempDir();
    const wav = writeFixture(outside, "clip.wav", wavBytes());
    const readRefs = new ReadRefCache();
    const wrapped = createReadExecute(
      { options: normalizeOptions(undefined), readRefs, sessionLocation: async () => dir },
      async () => {
        throw binaryError();
      },
    );
    await expect(wrapped({ path: wav }, { sessionID: "s1", id: "c" })).rejects.toThrow("binary");
    expect(readRefs.get("s1", "c")).toBeUndefined();
  });

  it("returns a not-delivered note instead of stock bytes when native media is over limit", async () => {
    const dir = tempDir();
    const wav = writeFixture(dir, "clip.wav", wavBytes(2000));
    const readRefs = new ReadRefCache();
    const stockData = `data:audio/wav;base64,${wavBytes(2000).toString("base64")}`;
    const wrapped = createReadExecute(
      {
        options: normalizeOptions({ maxItemBytes: 1024 }),
        readRefs,
        sessionLocation: async () => dir,
      },
      async () => ({
        output: { type: "media", uri: `file://${wav}`, mime: "audio/wav", name: "clip.wav" },
        content: [{ type: "file", uri: stockData, mime: "audio/wav", name: wav }],
      }),
    );
    const result = (await wrapped({ path: wav }, { sessionID: "s1", id: "call-1" })) as {
      content: string;
      metadata: Record<string, unknown>;
    };
    expect(result.content).toBe("[audio: clip.wav not delivered: file too large]");
    expect(result.metadata[META_KEY]).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(stockData);
    expect(readRefs.get("s1", "call-1")).toBeUndefined();
  });

  it("returns a not-delivered note instead of stock bytes when the session is unavailable", async () => {
    const dataUri = `data:audio/wav;base64,${wavBytes().toString("base64")}`;
    const stock = {
      output: { type: "media", uri: dataUri, mime: "audio/wav" },
      content: [{ type: "file", uri: dataUri, mime: "audio/wav" }],
    };
    const wrapped = createReadExecute(
      {
        options: normalizeOptions(undefined),
        readRefs: new ReadRefCache(),
        sessionLocation: async () => undefined,
      },
      async () => stock,
    );
    const result = (await wrapped({ path: "clip.wav" }, undefined)) as { content: string };
    expect(result.content).toBe("[audio: clip.wav not delivered: session unavailable]");
    expect(JSON.stringify(result)).not.toContain(dataUri);
  });

  it("accepts file URL inputs and uses inline data URLs when no file path exists", async () => {
    const dir = tempDir();
    const large = wavBytes(1200);
    const largeData = dataUrl("audio/wav", large);
    const wav = writeFixture(dir, "clip.wav", large);
    const small = createReadExecute(
      {
        options: normalizeOptions({ maxItemBytes: 1024 }),
        readRefs: new ReadRefCache(),
        sessionLocation: async () => dir,
      },
      async () => ({
        output: {
          type: "media",
          uri: pathToFileURL(wav).href,
          mime: "audio/wav",
          name: "clip.wav",
        },
        content: [{ type: "file", uri: largeData, mime: "audio/wav", name: "clip.wav" }],
      }),
    );
    const oversized = (await small(
      { path: pathToFileURL(wav).href },
      { sessionID: "s1", id: "c" },
    )) as { content: string };
    expect(oversized.content).toBe("[audio: clip.wav not delivered: file too large]");

    const readRefs = new ReadRefCache();
    const inline = createReadExecute(
      {
        options: normalizeOptions(undefined),
        readRefs,
        sessionLocation: async () => dir,
      },
      async () => ({
        output: { type: "media", uri: largeData, mime: "audio/wav", name: "clip.wav" },
        content: [],
      }),
    );
    const result = (await inline(undefined, { sessionID: "s1", id: "c" })) as {
      content: string;
    };
    expect(result.content).toContain("clip.wav");
    expect(readRefs.get("s1", "c")?.[0]?.uri).toBe(largeData);
  });

  it("declines a native result with no data-backed media and falls back to inline data", async () => {
    const readRefs = new ReadRefCache();
    const noData = createReadExecute(
      { options: normalizeOptions(undefined), readRefs, sessionLocation: async () => undefined },
      async () => ({
        output: { type: "media", mime: "audio/wav" },
        content: [],
      }),
    );
    const declined = (await noData({ path: "relative.wav" }, { sessionID: "s1", id: "c" })) as {
      content: string;
      metadata: Record<string, unknown>;
    };
    expect(declined.content).toBe("[audio: relative.wav not delivered: media data unavailable]");
    expect(declined.metadata[META_KEY]).toBeUndefined();
    expect(readRefs.get("s1", "c")).toBeUndefined();

    const dataUri = dataUrl("audio/wav", wavBytes());
    const fallback = createReadExecute(
      { options: normalizeOptions(undefined), readRefs, sessionLocation: async () => undefined },
      async () => ({
        output: { type: "media", uri: dataUri, mime: "audio/wav", name: "clip.wav" },
        content: [],
      }),
    );
    const inline = (await fallback({ path: "relative.wav" }, { sessionID: "s1", id: "c" })) as {
      content: string;
    };
    expect(inline.content).toContain("relative.wav");
    expect(readRefs.get("s1", "c")?.[0]?.uri).toBe(dataUri);
  });
});

describe("refFromUri", () => {
  it("captures raw WAV data URLs", () => {
    const uri = `data:audio/wav;base64,${wavBytes().toString("base64")}`;
    expect(refFromUri(uri, "a.wav", 20 * 1024 * 1024)?.kind).toBe("audio");
  });

  it("ignores non-string URIs and AVIF/HEIC images", () => {
    expect(refFromUri(42, "a.wav", 20 * 1024 * 1024)).toBeUndefined();
    const avif = mp4Bytes();
    avif.write("avif", 8, "ascii");
    const uri = `data:image/avif;base64,${avif.toString("base64")}`;
    expect(refFromUri(uri, "img.avif", 20 * 1024 * 1024)).toBeUndefined();
  });
});
