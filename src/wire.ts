import { formatFromMime, type MediaRef } from "./media";

export const TOKEN_PATTERN = /\[media-relay:[0-9a-f]{24}\]/g;
export const NOT_DELIVERED_TOKEN_TEXT = "[media not delivered to this request]";

export interface WireContentPart {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export interface WireMessage {
  role?: string;
  content?: unknown;
  [key: string]: unknown;
}

export interface WireBody {
  messages?: unknown;
  [key: string]: unknown;
}

export type PartResolver = (token: string) => Promise<WireContentPart | undefined>;

export function audioPart(ref: MediaRef, base64: string): WireContentPart {
  return {
    type: "input_audio",
    input_audio: {
      data: `data:${ref.mime};base64,${base64}`,
      format: formatFromMime(ref.mime),
    },
  };
}

export function videoPart(ref: MediaRef, base64: string): WireContentPart {
  return {
    type: "video_url",
    video_url: {
      url: `data:${ref.mime};base64,${base64}`,
    },
  };
}

type TextSegment = { kind: "text"; text: string } | { kind: "token"; token: string };

export function splitTokens(text: string): TextSegment[] {
  const out: TextSegment[] = [];
  let last = 0;
  for (const match of text.matchAll(/\[media-relay:[0-9a-f]{24}\]/g)) {
    const index = match.index ?? 0;
    if (index > last) out.push({ kind: "text", text: text.slice(last, index) });
    out.push({ kind: "token", token: match[0] });
    last = index + match[0].length;
  }
  if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
  return out;
}

async function resolveTextPart(
  text: string,
  resolve: PartResolver,
): Promise<{ changed: boolean; parts: WireContentPart[] }> {
  const segments = splitTokens(text);
  if (!segments.some((segment) => segment.kind === "token")) {
    return { changed: false, parts: [{ type: "text", text }] };
  }
  const parts: WireContentPart[] = [];
  let changed = false;
  let pendingText = "";
  const flushText = () => {
    if (pendingText !== "") {
      parts.push({ type: "text", text: pendingText });
      pendingText = "";
    }
  };
  for (const segment of segments) {
    if (segment.kind === "text") {
      pendingText += segment.text;
      continue;
    }
    const replacement = await resolve(segment.token);
    if (replacement) {
      flushText();
      parts.push(replacement);
      changed = true;
    } else {
      pendingText += segment.token;
    }
  }
  flushText();
  return { changed, parts };
}

export function scrubTokens(body: WireBody, replacement = NOT_DELIVERED_TOKEN_TEXT): boolean {
  if (!Array.isArray(body.messages)) return false;
  let changed = false;
  const scrub = (text: string): string =>
    text.replace(/\[media-(?:relay|input):[0-9a-f]{24}\]/g, replacement);
  for (const rawMessage of body.messages) {
    if (!rawMessage || typeof rawMessage !== "object") continue;
    const message = rawMessage as WireMessage;
    if (typeof message.content === "string") {
      const next = scrub(message.content);
      if (next !== message.content) {
        message.content = next;
        changed = true;
      }
      continue;
    }
    if (!Array.isArray(message.content)) continue;
    for (let index = 0; index < message.content.length; index++) {
      const rawPart = message.content[index];
      if (typeof rawPart === "string") {
        const next = scrub(rawPart);
        if (next !== rawPart) {
          message.content[index] = next;
          changed = true;
        }
        continue;
      }
      if (!rawPart || typeof rawPart !== "object") continue;
      const part = rawPart as WireContentPart;
      if (part.type !== "text" || typeof part.text !== "string") continue;
      const next = scrub(part.text);
      if (next !== part.text) {
        part.text = next;
        changed = true;
      }
    }
  }
  return changed;
}

export async function rewriteBody(body: WireBody, resolve: PartResolver): Promise<boolean> {
  if (!Array.isArray(body.messages)) return false;
  let changed = false;

  for (const rawMessage of body.messages) {
    if (!rawMessage || typeof rawMessage !== "object") continue;
    const message = rawMessage as WireMessage;
    if (message.role !== "user") continue;
    const content = message.content;

    if (typeof content === "string") {
      const result = await resolveTextPart(content, resolve);
      if (result.changed) {
        message.content = result.parts;
        changed = true;
      }
      continue;
    }

    if (!Array.isArray(content)) continue;
    const nextParts: unknown[] = [];
    let messageChanged = false;
    for (const rawPart of content) {
      if (typeof rawPart === "string") {
        const result = await resolveTextPart(rawPart, resolve);
        if (result.changed) {
          nextParts.push(...result.parts);
          messageChanged = true;
        } else {
          nextParts.push(rawPart);
        }
        continue;
      }
      if (rawPart && typeof rawPart === "object" && (rawPart as WireContentPart).type === "text") {
        const part = rawPart as WireContentPart;
        if (typeof part.text === "string") {
          const result = await resolveTextPart(part.text, resolve);
          if (result.changed) {
            nextParts.push(...result.parts);
            messageChanged = true;
            continue;
          }
        }
      }
      nextParts.push(rawPart);
    }
    if (messageChanged) {
      message.content = nextParts;
      changed = true;
    }
  }

  return changed;
}
