# BrowserPaw Versioning Policy

BrowserPaw ships one product version across the CLI, Native Host, Chrome/Edge extension, shared package, canonical Agent Skill, and every official client plugin. A release is complete only when all of those surfaces report the same version.

## Canonical version

- Root [package.json](../package.json) `version` is the single source of truth.
- Every package manifest, runtime constant, plugin manifest, marketplace catalog, install example, and release note must match it exactly.
- Published versions are immutable. Never downgrade, reuse, or rewrite a published version.
- Schema and protocol versions stay independent from the product version: `manifest_version`, marketplace catalog `version`, plugin `manifestVersion`, and `MIN_COMPATIBLE_EXTENSION_VERSION` follow their own compatibility contracts.

## Choosing the next version

Use semantic versioning `MAJOR.MINOR.PATCH`. Version numbers describe compatibility impact, not the size or effort of a release.

| Change                                                                                                                                              | Release type  | Rule                                                                                                          |
| :-------------------------------------------------------------------------------------------------------------------------------------------------- | :------------ | :------------------------------------------------------------------------------------------------------------ |
| Bug fix, security patch, performance improvement, documentation, tests, internal refactor, or compatible dependency update                          | Patch `X.Y.Z` | Default for maintenance releases.                                                                             |
| Backward-compatible feature, new command or option, plugin capability, or UX improvement                                                            | Minor `X.Y.0` | Default for most releases, including large feature batches.                                                   |
| Breaking change that requires users or agents to migrate (CLI contract, Native protocol, config, extension storage or identity, or plugin contract) | Major `X.0.0` | Exception only. Requires migration notes, explicit release approval, and a compatibility or deprecation plan. |

- Do not bump the major version for a rewrite, a performance overhaul, or a milestone. Ship those as minor releases unless a published contract breaks.
- Do not skip major numbers. Do not bump the major version more than once per 12 months unless a security or protocol break requires it.
- Keep `MAJOR` single-digit (`0` through `9`). Do not plan or publish `10.0.0` or any double-digit major. If the project reaches `9.x`, ship breaking changes through compatibility layers and deprecation windows inside `9.x` instead of creating a new major line.
- Prerelease versions use `X.Y.Z-rc.N`. A prerelease never becomes the stable `latest` release without the full verification gate.
- Version numbers must increase monotonically. Publishing `1.0.0` after `5.x` is a downgrade and is rejected.

## Ecosystem parity

The following must equal the canonical version in the same release:

- `package.json`
- `app/chrome-extension/package.json` (Chrome/Edge extension manifest version)
- `app/native-server/package.json` (CLI and Native Host)
- `packages/shared/package.json` and `packages/shared/src/version.ts` (`CURRENT_VERSION` and `LATEST_EXTENSION_VERSION`)
- `plugins/browserpaw/plugin.json`
- `plugins/browserpaw-claude/.claude-plugin/plugin.json`
- `plugins/browserpaw-dsh/package.json` (`version` and `dependencies.browserpaw` range)
- `plugins/browserpaw-hermes/plugin.yaml`
- `skills/browserpaw/assets/marketplace/catalog.json` (`appVersion`; each official site plugin entry carries its own independent semantic version `X.Y.Z` with single-digit major so site adapters can upgrade while the core BrowserPaw version stays frozen)
- Plugin READMEs, install examples, release notes, git tag, GitHub release, npm package, Chrome Web Store package, and Edge Add-ons package

External ecosystem catalogs must be updated to the same release version before announcement. This includes the Hermes plugin catalog entry (`version` and `sha` pin to the release commit), the DeepSeek Harness registry or marketplace entry, and any other registry that lists BrowserPaw plugins. A catalog entry that pins an older BrowserPaw commit or version is a release blocker.

## Release gate

Run these checks before publishing:

```powershell
node scripts/validate-docs.mjs
node scripts/sync-skills.mjs --check
pnpm release:check
pnpm verify
```

`validate-docs.mjs` enforces version parity across package and plugin manifests, the marketplace catalog, and the single-digit major rule. `sync-skills.mjs` enforces byte-identical skill mirrors and plugin manifest versions. `release:check` enforces release note metadata and version agreement. CI runs the same gates.

See [RELEASING](./releases/RELEASING.md) for the full release procedure and [PLUGIN_COMPATIBILITY](./development/PLUGIN_COMPATIBILITY.md) for host plugin constraints.
