# Developing a BrowserPaw site plugin

A site plugin is a collection of independent, read-only capabilities. A client integration (Codex, Claude, DSH or Hermes) distributes the same skills; do not create a client plugin for each site. Start with a local definition before proposing a bundled one.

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

Import the complete JSON in **Options → Marketplace → Custom import**. Inspect the candidate with `browserpaw recipe show ID` and validate with `browserpaw recipe validate ID` on permitted pages before relying on it. A personal definition cannot authorize arbitrary JavaScript. Prefer the reviewed program alias. Bundled programs require source review and an exact code digest.

For example, `browserpaw recipe run x-search-thread query="from:OpenAI release since:2026-01-01 until:2026-02-01" limit=5` requests dated, source-linked results. Use `x-post-detail` for a specific post and `x-visible-thread` for same-author chains. Report partial coverage, authentication and loading errors separately. Do not infer that a missing result does not exist.

## 3. Join the marketplace

1. Add `skills/browserpaw/assets/recipes/ID.json` and a matching entry to `skills/browserpaw/assets/marketplace/catalog.json`. Keep the product version aligned with [versioning policy](../VERSIONING.md). Include both languages, category, `iconKey`, exact domains and the SHA-256 of the UTF-8 LF file. Review the program before registering the SHA-256 of the decoded `steps[0].args.code` in `app/native-server/src/skill-read-program.ts`. Do not confuse these digests.
2. Add the route to `app/native-server/src/bundled-recipe-routes.ts` and fixture coverage for normal, empty, changed, unrelated and gated pages. Update the catalog, program and build inventories in the corresponding tests.
3. Put the primary website first in `domains`. The options UI groups by this host (ignoring `www.`); add brand aliases to `app/chrome-extension/entrypoints/options/plugin-sites.ts` when needed. No custom artwork is required. Chrome supplies cached favicons; the category glyph is the offline fallback. Optional local square PNGs go in `app/chrome-extension/public/images/sites/` and use the shared rounded mask.
4. Keep basic readers dependency-free. YouTube and Bilibili readers can use page captions directly. Optional file export is separate: the explicit button checks Python 3.11+ and installs yt-dlp for the user via pip if needed. To export available subtitles for content you may download, run `python -m yt_dlp --skip-download --write-subs "URL"` (`python3` on Unix). No recipe may supply an installer command, package name or shell arguments. A new dependency requires a reviewed native handler and an explicit action in Options.
5. Run `pnpm build:shared`, `node scripts/sync-skills.mjs`, `pnpm verify` and `node scripts/sync-skills.mjs --check`. Submit the canonical recipe, synchronized copies, catalog, hashes and test evidence. Record live site checks separately from fixture runs.

Design references: [scoped X search](https://github.com/kgmkm/muse-grok-x-search), [post and article reading](https://github.com/escape9th/x-post-reader) and [adaptive parsing](https://github.com/D4Vinci/Scrapling/blob/main/docs/parsing/adaptive.md). BrowserPaw uses the current browser and explicit fallback selectors, not external X relays, model credentials or silent fuzzy actions.
