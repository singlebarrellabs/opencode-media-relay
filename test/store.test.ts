import { describe, expect, it } from "vitest";
import type { MediaRef } from "../src/media";
import {
  collectToolRefsFromContext,
  META_KEY,
  normalizeRef,
  notesFromMetadata,
  ReadRefCache,
  refsFromMetadata,
  TokenStore,
} from "../src/store";

const ref: MediaRef = {
  v: 1,
  kind: "audio",
  uri: "file:///tmp/a.wav",
  mime: "audio/wav",
  name: "a.wav",
  bytes: 44,
  mtimeMs: 10,
  sha256: "0".repeat(64),
};

describe("metadata refs", () => {
  it("rejects invalid refs and bounds uri, mime, bytes, digest, and name", () => {
    expect(normalizeRef(ref)).toEqual(ref);
    expect(normalizeRef({ ...ref, v: 2 })).toBeUndefined();
    expect(normalizeRef({ ...ref, kind: "image" })).toBeUndefined();
    expect(normalizeRef({ ...ref, bytes: -1 })).toBeUndefined();
    expect(normalizeRef({ ...ref, bytes: 40_000_000 })).toBeUndefined();
    expect(normalizeRef({ ...ref, mime: "video/mp4" })).toBeUndefined();
    expect(normalizeRef({ ...ref, mime: "application/pdf" })).toBeUndefined();
    expect(normalizeRef({ ...ref, uri: "https://example.com/a.wav" })).toBeUndefined();
    expect(normalizeRef({ ...ref, uri: "relative.wav" })).toBeUndefined();
    expect(normalizeRef({ ...ref, mtimeMs: Number.NaN })).toBeUndefined();
    expect(normalizeRef({ ...ref, sha256: "not-a-digest" })).toBeUndefined();
    expect(normalizeRef({ ...ref, sha256: undefined })).toBeUndefined();
    expect(
      normalizeRef({ ...ref, uri: "data:audio/wav;base64,AAAA", sha256: undefined })?.uri,
    ).toBe("data:audio/wav;base64,AAAA");
    expect(normalizeRef({ ...ref, sha256: "0".repeat(64) })?.sha256).toBe("0".repeat(64));
    expect(normalizeRef("nope")).toBeUndefined();
    expect(normalizeRef({ ...ref, name: `bad\nname${"x".repeat(200)}` })?.name?.length).toBe(80);
  });

  it("reads arrays from metadata and ignores junk", () => {
    expect(refsFromMetadata({ [META_KEY]: [ref, { bad: true }] })).toEqual([ref]);
    expect(refsFromMetadata({ [META_KEY]: ref })).toEqual([]);
    expect(refsFromMetadata(undefined)).toEqual([]);
    expect(refsFromMetadata({ [META_KEY]: [ref] })).toEqual([ref]);
    expect(refsFromMetadata({ mediaInput: [ref] })).toEqual([ref]);
    expect(
      notesFromMetadata({
        mediaInputNotes: [{ kind: "audio", name: "a.wav", bytes: 4, reason: "file too large" }],
      }),
    ).toEqual([{ kind: "audio", name: "a.wav", bytes: 4, reason: "file too large" }]);
  });
});

describe("TokenStore", () => {
  it("returns entries for the matching session, provider, and model only", () => {
    const store = new TokenStore();
    store.set("t1", { sessionID: "s1", providerID: "p1", modelID: "m1", ref });
    expect(store.get("t1", "s1", "p1", "m1")?.ref).toEqual(ref);
    expect(store.get("t1", "s2", "p1", "m1")).toBeUndefined();
    expect(store.get("t1", "s1", "p2", "m1")).toBeUndefined();
    expect(store.get("t1", "s1", "p1", "m2")).toBeUndefined();
  });

  it("expires entries after the TTL", () => {
    let now = 1000;
    const store = new TokenStore(100, 10, () => now);
    store.set("t1", { sessionID: "s1", providerID: "p1", modelID: "m1", ref });
    now = 1099;
    expect(store.get("t1", "s1", "p1", "m1")).toBeDefined();
    now = 1100;
    expect(store.get("t1", "s1", "p1", "m1")).toBeUndefined();
  });

  it("evicts the oldest entry at the cap", () => {
    const store = new TokenStore(1000, 2);
    store.set("t1", { sessionID: "s1", providerID: "p1", modelID: "m1", ref });
    store.set("t2", { sessionID: "s1", providerID: "p1", modelID: "m1", ref });
    store.set("t3", { sessionID: "s1", providerID: "p1", modelID: "m1", ref });
    expect(store.size).toBe(2);
    expect(store.get("t1", "s1", "p1", "m1")).toBeUndefined();
    expect(store.get("t2", "s1", "p1", "m1")).toBeDefined();
  });
});

describe("ReadRefCache", () => {
  it("remembers and hydrates read refs per session and call", () => {
    const cache = new ReadRefCache();
    cache.remember("s1", "call-1", [ref]);
    expect(cache.get("s1", "call-1")).toEqual([ref]);
    cache.hydrate(
      "s1",
      new Map([
        ["call-1", [{ ...ref, bytes: 99 }]],
        ["call-2", [ref]],
      ]),
    );
    expect(cache.get("s1", "call-1")?.[0]?.bytes).toBe(44);
    expect(cache.get("s1", "call-2")).toEqual([ref]);
    expect(cache.get("s2", "call-1")).toBeUndefined();
  });

  it("drops old sessions and old entries at the caps", () => {
    const cache = new ReadRefCache(2, 2);
    cache.remember("s1", "a", [ref]);
    cache.hydrate(
      "s1",
      new Map([
        ["b", [ref]],
        ["c", [ref]],
      ]),
    );
    expect(cache.get("s1", "a")).toBeUndefined();
    expect(cache.get("s1", "b")).toBeDefined();
    expect(cache.get("s1", "c")).toBeDefined();
    cache.remember("s2", "a", [ref]);
    cache.remember("s3", "a", [ref]);
    expect(cache.get("s1", "b")).toBeUndefined();
    expect(cache.get("s2", "a")).toBeDefined();
  });
});

describe("collectToolRefsFromContext", () => {
  it("collects completed read-tool metadata from assistant messages", () => {
    const context = [
      { type: "user", text: "hi" },
      {
        type: "assistant",
        content: [
          { type: "text", text: "reading" },
          {
            type: "tool",
            id: "call-1",
            name: "read",
            state: { status: "completed", metadata: { [META_KEY]: [ref] }, content: [] },
          },
          {
            type: "tool",
            id: "call-2",
            name: "read",
            state: { status: "error", metadata: { [META_KEY]: [ref] } },
          },
          {
            type: "tool",
            id: "call-3",
            name: "read",
            state: { status: "completed", metadata: {} },
          },
        ],
      },
    ];
    const found = collectToolRefsFromContext(context);
    expect(found.size).toBe(1);
    expect(found.get("call-1")).toEqual([ref]);
  });

  it("accepts a data wrapper and ignores malformed shapes", () => {
    const found = collectToolRefsFromContext({
      data: [
        {
          type: "assistant",
          content: [
            {
              type: "tool",
              id: "c",
              state: { status: "completed", metadata: { [META_KEY]: [ref] } },
            },
          ],
        },
      ],
    });
    expect(found.get("c")).toEqual([ref]);
    expect(collectToolRefsFromContext(undefined).size).toBe(0);
    expect(collectToolRefsFromContext({ data: "bad" }).size).toBe(0);
  });
});
