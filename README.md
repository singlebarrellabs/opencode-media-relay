# opencode-media-relay

OpenCode v2 plugin: deliver audio and video attachments to media-capable models.

PDFs, native images (PNG/JPEG/GIF/WebP/AVIF/HEIC), and text stay on OpenCode's
normal paths. The plugin changes no routing, agent, or permission settings.

## Requirements

- OpenCode v2; the package pins `@opencode/plugin` 2.6.7 and requires Node 22 or
  newer.
- A provider whose OpenAI-compatible chat endpoint accepts audio as
  `input_audio` data URLs and video as `video_url` data URLs. The default
  allowlist is `opencode-go`.
- A model whose `capabilities.input` contains `audio` and/or `video`.

## Install

Add the plugin to `opencode.json` or `opencode.jsonc`:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-media-relay",
      "options": {
        "providerIDs": ["opencode-go"]
      }
    }
  ]
}
```

Options are optional. Defaults and ranges are in
[docs/design.md](docs/design.md#plugin-options).

## Usage

Start OpenCode with the plugin configured. A successful load logs:

```text
[media-relay] loaded (providers: opencode-go)
```

Select an allowlisted provider and a model that declares `audio` and/or `video`
input capability, then attach an audio or video file to a prompt or open one
with the `read` tool. The plugin delivers media within the configured limits as
OpenAI-compatible `input_audio` or `video_url` request parts. Media over a limit
or for an unsupported model or provider produces a note for that request
instead, and the request still completes.

## Behavior and limits

- Prompt attachments: audio/video `data:` attachments within the limits are
  captured for delivery; prompt text and mention offsets are unchanged. PDFs,
  images, text, unknown files, and non-`data:` entries stay on OpenCode's normal
  path.
- `read` tool: the wrapper runs OpenCode's original executor first, so path
  checks and permissions stay OpenCode's. Native audio/video results within the
  limits are delivered; over-limit results become a not-delivered note. Errors
  and other results pass through unchanged.
- Capability gate: media is delivered only when the provider is allowlisted and
  the model declares the matching input modality.
- Request rewrite: only primary requests are media-rewritten. Title, compaction,
  and transient generate requests are never media-rewritten; token-shaped text
  in them is replaced with a not-delivered note. Requests with an unknown
  encoding or unparseable body pass through untouched.
- Limits: `maxItemBytes`, `maxRequestBytes`, and `maxItemsPerRequest` are
  enforced at capture, context, and rewrite time; newest items win when the
  budget is exceeded.

Full behavior, privacy, and data handling details are in
[docs/behavior.md](docs/behavior.md). Design notes are in
[docs/design.md](docs/design.md).

## Privacy

The plugin reads source files read-only, makes no network requests, writes no
temporary files, and logs no media content. Media bytes are sent only in the
request OpenCode already sends to the selected inference provider.

Inline `data:` prompt attachments stay in OpenCode session metadata as the
media reference up to the item and request limits; deleting the session or
clearing its metadata removes them. File references store a path, size,
modification time, and content digest. See [docs/behavior.md](docs/behavior.md)
for the full privacy notes.

## Development

```sh
npm install
npm run check
```

`npm run check` runs Biome, `markdownlint-cli2`, `tsc --noEmit`, Vitest, and the
end-to-end suite against the installed OpenCode binary with a loopback mock
provider. The end-to-end suite generates synthetic fixtures and needs no
credentials. Continuous integration (CI) runs `npm ci`, `npm run typecheck`,
`npm run lint`, and `npm test` on Node 24.

## Releases

Publishing runs in GitHub Actions through npm trusted publishing (OpenID
Connect, OIDC) with provenance attestations from
`.github/workflows/ci.yml`; do not publish from a local shell. Shipping pushes
to `main` publish the next release (a patch unless `package.json` holds a
higher version); same-repo, non-draft, non-dependabot pull requests publish a
beta. Full rules and version derivation are in [RELEASING.md](RELEASING.md).

## License

Released under the MIT license; see [LICENSE](LICENSE).
