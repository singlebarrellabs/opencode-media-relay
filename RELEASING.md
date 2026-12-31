# Releasing

Publishing runs in GitHub Actions through npm trusted publishing (OpenID
Connect, OIDC), with npm provenance attestations. Do not publish from a local
shell.

`.github/workflows/ci.yml` is the single workflow file and the filename
configured as the npm trusted publisher; keep that name.

## Jobs and triggers

- `test`: runs on pushes to `main`, `v*-beta*` tags, pull requests, merge
  groups, and manual dispatch with Node 24: `npm ci`, `npm run typecheck`,
  `npm run lint`, and `npm test`.
- `publish`: runs on pushes to `main`, `v*-beta*` tags, and manual dispatch on
  `main`.
  - Push to `main`: publishes when there are unreleased shipping changes since
    the newest stable `vX.Y.Z` tag. Non-shipping paths are `package-lock.json`,
    `.github/*`, `test/*`, and `AGENTS.md`; `package.json` changes are
    non-shipping when they only touch `version` or inert devDependencies
    (`@biomejs/biome`, `@types/node`, `markdownlint-cli2`, `vitest`), or when
    `overrides` changes while there are no runtime dependencies. Everything
    else ships, including `src/`, `docs/`, `README.md`, and shipping
    `package.json` fields.
    The published version is the higher of the newest stable `vX.Y.Z` tag and
    the registry `latest`, plus a patch. An intentional higher version in
    `package.json` is published as-is. A version conflict on `latest` bumps a
    patch and retries (up to two bumps); the workflow makes up to five publish
    attempts for transient failures. After publishing, CI pushes a `vX.Y.Z` tag
    and creates a GitHub release. Force pushes skip publishing until the next
    ordinary push.
  - `v*-beta*` tag: requires a `vX.Y.Z-beta.N` tag; publishes that version to
    `beta` and creates a prerelease GitHub release.
  - Manual dispatch on `main`: publishes the next `-beta.X` staging version
    without a git change.
- `prerelease`: runs on same-repo, non-draft, non-dependabot pull requests
  after `test`, publishes `<package.json version>-beta.<run_number>` to `beta`,
  and comments the version on the pull request. A re-run that hits a version
  conflict is treated as already published.

## Version rules

The stable baseline is the highest of the newest reachable plain `vX.Y.Z` tag
and npm's `latest` version. Only plain `vX.Y.Z` tags count as release
baselines; pre-release and non-numeric tags are ignored. Stale runs whose commit
is no longer `main` skip publishing.

## Maintainer steps

1. Merge the pull request to `main` for a stable release, or push a
   `vX.Y.Z-beta.N` tag for an exact beta.
2. For an intentional minor or major version, set that version in
   `package.json` before merging; a lone version bump does not trigger a release
   without a shipping change.
3. Never run `npm publish` locally.
