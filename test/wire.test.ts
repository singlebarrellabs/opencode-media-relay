import { describe, expect, it } from "vitest";
import type { MediaRef } from "../src/media";
import { audioPart, rewriteBody, scrubTokens, splitTokens, videoPart } from "../src/wire";

const audioRef: MediaRef = {
  v: 1,
  kind: "audio",
  uri: "file:///tmp/a.wav",
  mime: "audio/wav",
  name: "a.wav",
  bytes: 4,
};
const videoRef: MediaRef = { ...audioRef, kind: "video", mime: "video/mp4", name: "v.mp4" };

describe("splitTokens", () => {
  it("splits text around token substrings", () => {
    const token = "[media-relay:0123456789abcdef01234567]";
    expect(splitTokens(`before ${token} after`)).toEqual([
      { kind: "text", text: "before " },
      { kind: "token", token },
      { kind: "text", text: " after" },
    ]);
  });

  it("returns plain text when no token exists", () => {
    expect(splitTokens("just text")).toEqual([{ kind: "text", text: "just text" }]);
  });
});

describe("provider parts", () => {
  it("builds input_audio parts", () => {
    expect(audioPart(audioRef, "QUJD")).toEqual({
      type: "input_audio",
      input_audio: { data: "data:audio/wav;base64,QUJD", format: "wav" },
    });
  });

  it("builds video_url parts with data URLs", () => {
    expect(videoPart(videoRef, "QUJD")).toEqual({
      type: "video_url",
      video_url: { url: "data:video/mp4;base64,QUJD" },
    });
  });
});

describe("scrubTokens", () => {
  const token = "[media-relay:0123456789abcdef01234567]";

  it("replaces legacy media-input tokens", () => {
    const legacy = "[media-input:0123456789abcdef01234567]";
    const body = { messages: [{ role: "user", content: `old ${legacy}` }] };
    expect(scrubTokens(body)).toBe(true);
    expect(body.messages[0]?.content).toBe("old [media not delivered to this request]");
  });

  it("replaces token-shaped text in strings, array strings, and text parts", () => {
    const body = {
      messages: [
        { role: "user", content: `a ${token} b` },
        {
          role: "assistant",
          content: [`raw ${token}`, { type: "text", text: token }, { type: "image_url" }],
        },
      ],
    };
    expect(scrubTokens(body)).toBe(true);
    expect(body.messages[0]?.content).toBe("a [media not delivered to this request] b");
    expect(body.messages[1]?.content).toEqual([
      "raw [media not delivered to this request]",
      { type: "text", text: "[media not delivered to this request]" },
      { type: "image_url" },
    ]);
    expect(scrubTokens(body)).toBe(false);
  });
});

describe("rewriteBody", () => {
  const token = "[media-relay:0123456789abcdef01234567]";
  const part = { type: "input_audio", input_audio: { data: "QUJD", format: "wav" } };

  it("converts string content containing a token into text and media parts", async () => {
    const body = { messages: [{ role: "user", content: `listen ${token} now` }] };
    const changed = await rewriteBody(body, async (value) => (value === token ? part : undefined));
    expect(changed).toBe(true);
    expect(body.messages[0]?.content).toEqual([
      { type: "text", text: "listen " },
      part,
      { type: "text", text: " now" },
    ]);
  });

  it("replaces token text parts in array content", async () => {
    const body = {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "label" },
            { type: "text", text: token },
          ],
        },
      ],
    };
    const changed = await rewriteBody(body, async () => part);
    expect(changed).toBe(true);
    expect(body.messages[0]?.content).toEqual([{ type: "text", text: "label" }, part]);
  });

  it("keeps unknown tokens as text and reports no change", async () => {
    const body = { messages: [{ role: "user", content: `x ${token}` }] };
    const changed = await rewriteBody(body, async () => undefined);
    expect(changed).toBe(false);
    expect(body.messages[0]?.content).toBe(`x ${token}`);
  });

  it("leaves non-user messages untouched", async () => {
    const body = {
      messages: [
        { role: "assistant", content: token },
        { role: "system", content: token },
      ],
    };
    const changed = await rewriteBody(body, async () => part);
    expect(changed).toBe(false);
    expect(body.messages[0]?.content).toBe(token);
  });

  it("replaces multiple tokens in one string in order", async () => {
    const second = "[media-relay:fedcba9876543210fedcba98]";
    const body = { messages: [{ role: "user", content: `${token} and ${second}` }] };
    const changed = await rewriteBody(body, async (value) =>
      value === token
        ? part
        : { type: "video_url", video_url: { url: "data:video/mp4;base64,QQ==" } },
    );
    expect(changed).toBe(true);
    expect(body.messages[0]?.content).toEqual([
      part,
      { type: "text", text: " and " },
      { type: "video_url", video_url: { url: "data:video/mp4;base64,QQ==" } },
    ]);
  });

  it("handles a body with no messages array", async () => {
    expect(await rewriteBody({}, async () => part)).toBe(false);
  });
});
