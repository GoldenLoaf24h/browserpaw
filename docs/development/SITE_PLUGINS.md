# Developing a BrowserPaw site plugin

A site plugin is a collection of independent, read-only capabilities. A client integration (Codex, Claude, DSH or Hermes) distributes the same skills; do not create a client plugin for each site. Start with a local definition before proposing a bundled one.

## BrowserPaw execution and data-retrieval standard

Every official site plugin must run on top of BrowserPaw's native browser capabilities (`startUrl` navigation in a real browser tab, BrowserPaw tools, and validated read-only programs) and pass live verification on the real website before release.

- **Real browser entry**: Navigate to the target site in BrowserPaw's browser session and reuse the user's existing Chrome login state without extracting or copying credentials.
- **Structured page data and measured fast paths**: Plugins may read structured data already loaded on the webpage (such as rendered DOM, hydrated state, or page-loaded JSON). Calling a site's internal API directly or running a reviewed in-page JavaScript request is permitted only as an explicitly documented fast path when benchmarked against pure DOM extraction under the same account, query, filters, and target count on latency, success rate, field completeness, and duplicate rate. Do not disguise internal API calls as browser actions or silently fall back to an internal API after a webpage action fails.
- **List search defaults and continuation**: List search plugins should default to `30` deduplicated, complete items, accept explicit requested counts (supporting automatic multi-page or scroll batching up to `100` items), and return continuation metadata (`nextCursor` / `hasMore` / `returnedCount` / `requestedCount` / `stopReason`) when results are exhausted, login-gated, or interrupted.
- **Clean agent payloads**: Return pure, complete structured items without navigation chrome, duplicate cards, or unparsed noise, and report authentication, captcha, empty-result, and layout-drift states explicitly.

## 1. Extract a field

Use `dom-extract` for a data-only reader. This example is a **step**, not a whole import. Insert it into `steps` of a skill definition using the [tested definition fixture](../../app/native-server/src/skill-read-program.test.ts) as a template.

```json
{
  "tool": "chrome_javascript",
  "args": {
    "program": "dom-extract",
    "config": {
      "deep": true,
      "fields": [
        {
          "name": "title",
          "selector": "main h1",
          "fallbackSelectors": ["[itemprop=headline]"],
          "value": "text"
        },
        {
          "name": "links",
          "selector": "article a[href]",
          "value": "attribute",
          "attribute": "href",
          "multiple": true
        }
      ]
    }
  },
  "resultPath": "/result"
}
```

- `deep` is opt-in. It visits the document first, then nested open shadow roots and accessible same-origin frame documents in breadth-first order. Selectors are local to a root. Cross-origin or unavailable frame documents are not read; `sources.skippedFrames` reports how many were skipped. For browser observations inspect frame coverage and use the frame ID on frame-aware commands.
- A field can supply up to four ordered `fallbackSelectors`. They run only if the primary CSS selector found no nodes. Prefer stable semantic attributes over generated class names. A malformed selector is an error, not a fallback. Never use an approximate match to authorize a click.
- Use 1–32 fields. A single value is a string or `null`; `multiple` produces an array. More than 250 matches or 10,000 characters per value is an explicit error. Repeated selectors share a result within one evaluation, not across navigations.

## 2. Describe and verify the reader

Use a unique kebab-case `id`, `name`, `description`, `source` (`type: agent` for personal skills and public example URLs), `domains`, `keywords`, HTTPS `startUrl` with typed placeholders, input and output JSON schemas, `steps`, independent `verification` and at least two `tests`. Validate source identity, not just the presence of a heading. Never persist credentials, session URLs, private data or tab IDs. See [the workflow contract](../../skills/browserpaw/references/recipe-contract.md).

Use **Options → Marketplace → Upload plugin**. Select a JSON file, paste JSON, or provide a public GitHub JSON URL. Preview the ID, target domains and SHA-256 before confirming local installation. Review with `browserpaw recipe show ID` and validate with `browserpaw recipe validate ID` on permitted pages before relying on it. A personal definition cannot authorize arbitrary JavaScript. Prefer the reviewed program alias. Bundled programs require source review and an exact code digest.

For example, `browserpaw recipe run x-search-thread query="from:OpenAI release since:2026-01-01 until:2026-02-01" limit=5` requests dated, source-linked results. Use `x-post-detail` for a specific post and `x-visible-thread` for same-author chains. Report partial coverage, authentication and loading errors separately. Do not infer that a missing result does not exist.

For Xiaohongshu, select a Chrome Profile in BrowserPaw Settings before running any bundled reader. Visible search (`browserpaw recipe run xiaohongshu-visible-search query="coffee" limit=25 match=related --json`) and author summary (`xiaohongshu-author-summary`) default to `limit=30` (range 1-100) and report `requestedCount`, `returnedCount`, `filteredCount`, and `stopReason`. Note detail (`xiaohongshu-note-detail`) accepts `maxComments=0..100` (default 30), media discovery (`xiaohongshu-media-discovery`) accepts `maxItems=1..100` (default 30), and Dots AI (`xiaohongshu-dots-search`) accepts `maxSources=1..100` (default 30) and `maxWaitMs=1000..45000` (default 25000). Report `citationCoverage` (`linked`, `mixed`, `cards_only`, or `none`) and never treat unlinked source cards or illustrations as verified note citations. Report `partial_due_to_loading` and login or profile refusals separately. Note detail marks capped text with `contentTruncated` (16,000 UTF-16 code units, without splitting a surrogate pair). `imageCount` counts distinct images detected on the note; `images` lists up to 20 of those URLs.

Single-package npm URLs bind the left package, including a scoped name such as `@types/node`. Ask for the missing right package before running a comparison. An unresolved package is distinct from a missing operand. For example, `browserpaw route https://www.npmjs.com/package/react right=vue --run` compares two explicit packages.

For public readers, preserve the target's identity through navigation. A LinkedIn job detail must match the requested job ID. Nearby listings are not evidence about that job. Google Maps hours, ratings and review counts may be unavailable independently. A time zone marked `coordinate_estimate` comes from an offline lookup of place coordinates, not a verified business attribute. MDN translations can share a canonical section, while arXiv citations retain the paper revision. Report restricted video tracks separately from readable video metadata.

## 3. Discover media and declare dependencies

Use `chrome_inspect_media` with `discover: true` when a reader should expose downloadable
resources instead of only text. Discovery runs in every frame, walks open and closed shadow
roots, and merges four sources: DOM media elements (`video`, `audio`, `track`, `img`,
`picture`, `canvas`, media links), `performance` resource entries, the active network capture
buffer, and any retained requests. Each result carries `kind`, `recommendedAction`,
`downloadableDirectly`, DRM/MSE flags, a suggested filename and a CLI hint.

```text
browserpaw text --media --url "https://example.com/watch" --limit 40
```

- Prefer `direct_download` for plain files. Segmented HLS/DASH streams return
  `stream_tool_yt_dlp` or `stream_tool_ffmpeg` and must never be fetched as a single request.
- `capture_canvas` means the pixels exist only in a canvas. The caller must extract the canvas
  first; do not promise a file URL that the page does not expose.
- `drm_protected` is informational. Never attempt to strip DRM or downgrade a protected stream;
  report the limitation and stop.
- `enable_network_capture` is returned when only live traffic can reveal the manifest. Ask the
  user before starting capture on an authenticated page.
- Segment files (`.ts`, `.m4s`) are intentionally collapsed when a manifest or direct video is
  present, so the agent does not drown in hundreds of near-identical URLs.

Optional exporters are separate from the reader. Declare them with `pluginMediaTools()` in
`packages/shared/src/management.ts` (re-exported by `app/chrome-extension/entrypoints/options/plugin-sites.ts`)
so the Options UI renders opt-in checkboxes per tool alongside a Learn More comparison panel and
real local probe status (`marketplace_media_status`). Nothing is pre-selected by default. The native
handler `marketplace_install_media` supports `yt-dlp`, `ffmpeg` and `gallery-dl`; it probes locally,
then tries supported installers (`uv`, pip or Windows `winget`). Only measured transfers show a
percentage; other operations show installer stages. Success requires a local verification probe.
A user can remove an exporter from the same UI, or use
`browserpaw plugin media uninstall PLUGIN_ID --tool TOOL --yes`. The CLI also provides
`browserpaw plugin media check PLUGIN_ID --intent read|download`. Read checks record one prompt per
plugin, while download checks report missing exporters on every retry. A system-managed executable
that cannot be removed safely returns a copyable terminal command instead of guessing its package
manager.
A recipe may not supply installer commands, package names or shell arguments. Keep the
basic reader dependency-free and let users opt in explicitly.

## 4. Join the marketplace

BrowserPaw groups capabilities by primary website in **Options → Marketplace** rather than putting
custom or third-party entries in separate top-level categories. Inside each website block, every
capability carries one of five explicit source labels:

- **Official (`official`)**: bundled in `skills/browserpaw/assets/marketplace/catalog.json` and covered by full contract tests.
- **Learned (`learned`)**: site workflows analyzed and curated by an Agent from opt-in self-learning data (`source.type === 'agent'` or `origin === 'learned'` with `curation: { by: 'agent', summary }`). Direct non-Agent promotion (`context learn promote`) is rejected with `agent_curation_required`. Candidates must pass independent verification (`verifiedAt`) before activation via `learning.activate`; uncurated or unverified learned definitions cannot be activated through `recipe validate`, `marketplace_toggle`, or `backup_import`; previously verified versions remain eligible for `learning.rollback`; and `learning.delete` removes learned capabilities without deleting official plugins or raw learning activity by default.
- **Custom (`custom`)**: user-authored local recipes or skills saved outside the official and community catalogs without third-party import provenance.
- **Reviewed third-party (`reviewed-third-party`)**: community plugins listed in `skills/browserpaw/assets/marketplace/community-catalog.json` with `author`, `sourceUrl`, and SHA-256 digest.
- **Imported third-party (`imported-third-party`)**: installed directly by users from a local `.json` file, pasted JSON, or a GitHub URL (`https://github.com/<owner>/<repo>/blob/<ref>/*.json` or `https://raw.githubusercontent.com/<owner>/<repo>/<ref>/*.json`). Before installation, BrowserPaw fetches a preview (`marketplace_preview_import`) showing domains, author metadata, and the computed SHA-256 checksum, and enforces `expectedSha256` on install.

### Research candidates, backups, and local management boundaries

- **Search Core integration**: installed and enabled plugins with declared domains can be opted into BrowserPaw's combined research candidate list (`autoAddResearchPlugins` defaults to `false`). The plugin bridge validates installation state, enabled status, declared domains, and output schema; plugins cannot inject installer commands, arbitrary headers, stored secrets, or unvalidated recipe execution.
- **Backups and learning privacy**: backup export/import excludes API keys, session credentials, QR handoff images, and secret-bearing custom skills or recipes. Uninstalling a plugin removes its skill/recipe artifacts, clears import provenance and research-candidate membership, and reports removed learning traces for domains no longer served by another installed plugin.
- **Local management page**: Native Host serves `/manage` and `/v1/*` strictly on loopback (`127.0.0.1`) with Host, Origin, CSP, and timing-safe Bridge Token verification, without exposing stored secrets back to the browser or Agent.

### Publishing a third-party plugin

1. Local imports are private. For community publication, fork the repository and add a validated read-only skill definition at `skills/browserpaw/assets/community/ID.json`. Use a unique ID, declarative DOM extraction and public test cases; do not ship executable downloads, secrets or arbitrary scripts.
2. Add a row to `skills/browserpaw/assets/marketplace/community-catalog.json` using the official catalog schema (`id`, `name`, `nameZh`, `description`, `descriptionZh`, `category`, `iconKey`, `domains`, `version`, `recipePath`, `sha256`) plus `author` and `sourceUrl` (HTTPS GitHub repository). Set `recipePath` to the exact path from step 1 and compute SHA-256 over the UTF-8 LF file bytes. Run `node scripts/sync-skills.mjs` and `pnpm verify`, then [submit a PR](https://github.com/GoldenLoaf24h/browserpaw/compare) with examples and verification results. The upload dialog does not publish or create a PR on your behalf.
3. Put the primary website first in `domains`. No custom artwork is required: the Native Host automatically fetches and verifies the site's real icon (`site_icon_fetch`: homepage `<link rel="icon">` / `apple-touch-icon` → `/favicon.ico`) for declared domains, strips unsafe SVG, and caches it locally behind the shared rounded-square mask. Optional local square PNGs go in `app/chrome-extension/public/images/sites/`.

Opening the marketplace uses local data immediately, then refreshes both version-1 catalogs from the repository's `main` branch at most once per six hours after success. Manual refresh bypasses that TTL. The last valid copy of each feed survives network or schema failures. `appVersion` is not an update gate; when the cached official catalog has the same or older `appVersion`, BrowserPaw merges entries per plugin ID so newer independent plugin versions from the catalog take effect without hiding newer bundled official entries. Refreshing listings never installs or replaces code. Installation checks the selected digest and the host's local program allowlist. New executable programs still require a compatible reviewed host.

Use `browserpaw search INTENT --brief` to test discoverability. Define typed `startUrl` placeholders and useful keywords; `route URL` previews the match without executing it. Native commands remain independent. Test near misses, ambiguous matches and disabled plugins too.

### Submitting an official bundled plugin

1. Add `skills/browserpaw/assets/recipes/ID.json` and a matching entry to `skills/browserpaw/assets/marketplace/catalog.json`. Keep `appVersion` aligned with [versioning policy](../VERSIONING.md) and give each plugin entry an independent semantic version (`X.Y.Z`, single-digit major). Include both languages, category, `iconKey`, exact domains and the SHA-256 of the UTF-8 LF file. Review the program before registering the SHA-256 of the decoded `steps[0].args.code` in `app/native-server/src/skill-read-program.ts`. Do not confuse these digests.
2. Add the route to `app/native-server/src/bundled-recipe-routes.ts` and fixture coverage for normal, empty, changed, unrelated and gated pages. Update the catalog, program and build inventories in the corresponding tests.
3. Put the primary website first in `domains`. The options UI groups by this host (ignoring `www.`); add brand aliases to `app/chrome-extension/entrypoints/options/plugin-sites.ts` when needed.
4. Keep basic readers dependency-free. YouTube and Bilibili readers can use page captions directly. Follow the optional export flow in section 3. A new dependency requires a reviewed native handler and an explicit action in Options.
5. Run `pnpm build:shared`, `node scripts/sync-skills.mjs`, `pnpm verify` and `node scripts/sync-skills.mjs --check`. Submit the canonical recipe, synchronized copies, catalog, hashes and test evidence. Record live site checks separately from fixture runs.

Design references: [scoped X search](https://github.com/kgmkm/muse-grok-x-search), [post and article reading](https://github.com/escape9th/x-post-reader) and [adaptive parsing](https://github.com/D4Vinci/Scrapling/blob/main/docs/parsing/adaptive.md). BrowserPaw uses the current browser and explicit fallback selectors, not external X relays, model credentials or silent fuzzy actions.
