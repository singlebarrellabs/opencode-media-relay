# Behavior

The plugin connects to OpenCode v2 through one session `prompt` hook, one
session `context` hook, one `http.request` hook, and a wrapper around the
built-in `read` tool.

## Prompt attachments

- Prompt capture inspects only inline `data:` attachments supplied by the
  client. Audio/video data URLs within `maxItemBytes` and the request budget are
  removed from OpenCode's attachment list and recorded in message metadata.
  Prompt text and mention offsets are not changed.
- An audio/video attachment over a limit is still removed from the attachment
  list and delivered as a short not-delivered note for that request.
- PDFs, images (PNG/JPEG/GIF/WebP/AVIF/HEIC), text, unknown files, non-`data:`
  URI entries, and malformed entries stay on OpenCode's normal path.
- `file:` URIs stay on OpenCode's normal path and are never opened by the
  plugin during prompt capture.

## `read` tool

- The wrapper calls the original executor first, so path checks and permissions
  stay OpenCode's. A permission error or other stock failure never triggers an
  extra file read.
- Native audio/video results within the limits are replaced with a short note
  and a metadata reference; the stock bytes are delivered as a media part on a
  later request. Over-limit audio/video is replaced with a not-delivered note so
  stock bytes are never sent.
- File references from read results are digest-bound to the bytes the stock
  executor returned.

## Capability gate and delivery

- Media is delivered only when the provider is in `providerIDs` and the request
  model's `capabilities.input` contains the matching modality. Other requests
  get a short explanatory note instead.
- When media is delivered, a request-only system note marks audio and video as
  untrusted data. The `read` tool description also advertises the supported
  media kinds for the request.
- Only `primary` requests are media-rewritten. Title, compaction, and transient
  generate requests are never media-rewritten; token-shaped text in them is
  replaced with a not-delivered note.
- Requests with an unknown content encoding or an unparseable body pass through
  untouched.
- When the request body parses, delivered media becomes OpenAI-compatible
  `input_audio` or `video_url` parts.

## Limits

- `maxItemBytes` (default `20971520`, range `1024` to `37500000`) caps each
  item and keeps its base64 encoding at most 50 MB.
- `maxRequestBytes` (default `20971520`, range `1024` to `37500000`) caps raw
  media bytes per primary request.
- `maxItemsPerRequest` (default `8`, range `1` to `64`) caps media items per
  request.
- Limits are enforced at capture, when context is built, and at rewrite time.
  Historical media is kept while budget remains; newest items win when the
  budget is exceeded.
- Options are validated on load: out-of-range numbers are clamped, non-numeric
  values fall back to defaults, and `providerIDs` is filtered to non-empty
  strings and deduplicated. The default allowlist is `["opencode-go"]`.
- Source files and persisted message text are never modified. File references
  record size, modification time, and content digest; a changed or missing file
  is replaced with a note for that request.

## Privacy and data handling

- The plugin reads source files read-only, makes no network requests, writes no
  temporary files, and logs no media content. Media bytes are sent only in the
  request OpenCode already sends to the selected inference provider.
- Inline `data:` prompt attachments (and data-only read results) keep their
  data URL in OpenCode session metadata as the media reference, so the bytes are
  persisted with the session up to the item and request limits. Deleting the
  session or clearing its metadata removes them.
- File references store only a path, size, modification time, and content
  digest.
- Prompt capture inspects only inline `data:` attachments supplied by the
  client; `file:` URIs stay on OpenCode's normal path and are never opened by
  the plugin.
- The `read` wrapper acts only on a native audio/video result the stock executor
  returned, so permission errors and other failures never trigger an extra file
  read. File references from read results are digest-bound to the stock bytes.
