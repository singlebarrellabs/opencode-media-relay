# AGENTS.md

OpenCode v2 plugin that delivers attached audio and video to models whose input
capabilities declare those modalities, on allowlisted providers. Global
OpenCode rules apply in addition to this file.

## Layout

- `src/index.ts`: plugin hooks for attachments, the `read` wrapper, and request
  rewrite.
- `src/media.ts`, `src/store.ts`, `src/wire.ts`: media handling, state, wire
  types.
- `test/*.test.ts`: Vitest unit suite.
- `test/e2e/run.mjs`: end-to-end suite against an installed OpenCode binary
  with a loopback mock provider.
- `docs/design.md`: design notes.

## Commands

Node 22 or newer (CI uses 24). CI runs `npm ci`, `npm run typecheck`,
`npm run lint`, and `npm test`. Full local check:

```bash
npm install
npm run check
```

`npm run check` runs Biome, markdownlint-cli2, `tsc --noEmit`, Vitest, and
`node test/e2e/run.mjs`. The e2e suite generates synthetic fixtures and needs
no credentials. There is no build step; the package exports `src/index.ts`.

## Traps

- Media is rewritten only when the provider is allowlisted and the request
  model declares the matching input capability; other requests get a note.
- Title, compaction, and transient generate requests are never media-rewritten.
- Source files and persisted message text are never modified; keep the plugin
  free of network requests and temporary files.
- Limits are enforced at capture, when context is built, and at rewrite.
- CI publishes from `.github/workflows/ci.yml` with npm trusted publishing;
  that filename must stay.
