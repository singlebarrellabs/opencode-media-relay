# opencode-media-relay

OpenCode v2 plugin that delivers attached audio and video to models whose input
capabilities declare those modalities.

PDFs, native images (PNG/JPEG/GIF/WebP/AVIF/HEIC), and text stay on
OpenCode's normal paths. The plugin changes no routing, agent, or permission
settings.

## Requirements

- OpenCode `2.5.1` or compatible V2 plugin API.
- A provider whose OpenAI-compatible chat endpoint accepts audio as
  `input_audio` data URLs and video as `video_url` data URLs. The default
  allowlist is `opencode-go`.
- A model with `capabilities.input` containing `audio` and/or `video`.

## Install

Add a local checkout or installed package to `opencode.jsonc`:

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

Options are optional and validated on load:

- `maxItemBytes`: default `20971520` (20 MiB), range `1024` to `37500000`.
- `maxRequestBytes`: default `20971520` (20 MiB), range `1024` to `37500000`.
- `maxItemsPerRequest`: default `8`, range `1` to `64`.
- `providerIDs`: default `["opencode-go"]`, provider IDs allowed to receive
  rewritten media parts.

## Behavior

- Prompt attachments: audio/video data URLs within the limits are removed from
  OpenCode's attachment list and recorded in message metadata. Prompt text and
  mention offsets are not changed. Audio/video over a limit is also removed and
  delivered as a short not-delivered note for that request. PDFs, images
  (including AVIF/HEIC), text, unknown files, and non-`data:` URI entries stay
  on OpenCode's normal path.
- `read` tool: the wrapper calls the original executor first, so path checks and
  permissions stay OpenCode's. Native audio/video results within the limits are
  replaced with a short note and metadata ref; over-limit audio/video is
  replaced with a not-delivered note so stock bytes are never sent. Errors and
  other results pass through unchanged.
- Capability gate: media is delivered only when the provider is allowed and the
  request model's `capabilities.input` contains the matching modality. Other
  requests get a short explanatory note instead.
- Request rewrite: when the request body parses, primary requests get
  OpenAI-compatible `input_audio` or `video_url` parts. When media is delivered,
  one request-only system note marks audio and video as untrusted data. Title,
  compaction, and transient generate requests are never media-rewritten; any
  token-shaped text in them is replaced with a not-delivered note. Requests with
  an unknown encoding or unparseable body pass through untouched.
- Limits: per-item and total bytes, plus items per request, are enforced at
  capture, context, and rewrite time. Historical media is kept while budget
  remains; newest items win when the budget is exceeded.
- Source files and persisted message text are never modified. File refs record
  size and modification time; a changed or missing file is replaced with a note
  for that request.

## Privacy

The plugin reads source files read-only, makes no network requests, writes no
temporary files, and logs no media content. Media bytes are sent only in the
request OpenCode already sends to the selected inference provider.

Inline `data:` prompt attachments (and data-only read results) keep their data
URL in OpenCode session metadata as the media ref, so the bytes are persisted
with the session up to the item and request limits; deleting the session or
clearing its metadata removes them. File refs store only a path, size,
modification time, and content digest.

Prompt capture inspects only inline `data:` attachments supplied by the client;
`file:` URIs stay on OpenCode's normal path and are never opened by the plugin.
The `read` wrapper acts only on a native audio/video result the stock executor
returned, so permission errors and other failures never trigger an extra file
read; file refs from read results are digest-bound to the stock bytes.

## Releases (maintainers)

All publishing runs from GitHub Actions through npm trusted publishing (OpenID
Connect, OIDC); do not publish from a local shell.
`.github/workflows/ci.yml` is the single workflow file and the filename
configured on npm. This repository is private, so npm rejects provenance
attestations (`--provenance`); publish runs without provenance.

- `test` runs on `main`, pull requests (PRs), `v*-beta*` tags, and merge
  groups: `npm ci`, typecheck, lint, and Vitest.
- Pushes to `main` that have unreleased shipping changes (`src/`, `docs/`,
  `README.md`, or shipping `package.json` fields since the newest stable
  `vX.Y.Z` tag) publish the next patch after the higher of the last stable tag
  and npm's `latest` version, tag `vX.Y.Z`, and create a GitHub release. An
  intentional higher version in `package.json` is published as-is. Changes
  limited to `package-lock.json`, `.github/`, `test/`, `AGENTS.md`, the
  `version` field, or inert devDependencies publish nothing. Force pushes skip
  publishing until the next ordinary push.
- Every same-repo, non-draft, non-dependabot pull request publishes
  `<version>-beta.<run_number>` to the `beta` dist-tag and comments the version
  on the PR. `beta` follows the latest PR build, not `main`.
- A `vX.Y.Z-beta.N` tag publishes that exact version to `beta` as a
  prerelease; manual dispatch on `main` publishes the next `-beta.X`.

## Development

```sh
npm install
npm run check
```

`npm run check` runs typecheck, Biome and markdownlint, unit tests (Vitest), and
end-to-end tests against the installed OpenCode binary with a loopback mock
provider. The e2e suite generates synthetic fixtures and requires no
credentials.

Design notes are in [docs/design.md](docs/design.md).
