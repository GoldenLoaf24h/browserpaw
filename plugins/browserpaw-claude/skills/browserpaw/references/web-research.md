# Web Research Route

Use BrowserPaw's native Search Core and intent-routed `webfetch` before opening interactive browser tabs. Search Core runs inside the local Native Host without any external search engine installation.

## Tier 1: Native Search Core (`websearch`)

```text
browserpaw websearch "query" --limit 5 --json
browserpaw websearch "query" --site docs.python.org --time month --lang en-US --json
```

- `--provider auto` aggregates BrowserPaw's built-in keyless sources (`bing`, `duckduckgo`) together with any enabled API providers (`brave`, `exa`, `tavily`, `serper`), deduplicating canonical URLs and near-duplicates, fusing ranks, and capping domain repetition unless `--site` is specified.
- API providers support multiple key profiles stored in the operating system credential vault (with environment-variable fallback), health-weighted rotation, and automatic cooldown on `429` or authentication failures. Stored secret values are never returned in CLI, UI, or diagnostic output.
- Explicitly selecting a key-backed provider without an active key returns `MISSING_API_KEY` rather than empty or synthetic results.
- Prefer `--site`, `--time day|week|month|year`, and `--lang CODE` to narrow public queries before fetching full pages.

## Tier 2: Intent-Routed Extraction & Site Plugin Bridge (`websearch --fetch` / `webfetch`)

```text
browserpaw websearch "query" --fetch 3 --fetch-chars 4000 --json
browserpaw webfetch https://example.com/article --format markdown --max-chars 12000 --json
browserpaw route https://example.com/post --json
```

- `webfetch` classifies intent and selects one explicit path: `native_http` for public pages, `search_core` for research queries, `site_plugin` when an installed, enabled, research-eligible plugin matches the target site, or `browser_escalation` when JavaScript, authentication, or anti-bot gates require Chrome.
- The plugin bridge invokes only verified, installed, enabled site plugins for their declared domains and preserves typed `coverage` (`visible_only`, `public_http`, `authenticated_page`, `partial_due_to_loading`) and source links. Newly installed plugins are not auto-added to research candidates unless the user opts in.
- `websearch --fetch N` runs search and concurrently extracts top results over HTTP, returning `citations` and `fallbackUrls`.
- `webfetch` enforces SSRF and private-network checks, per-host throttling, anti-bot detection, and local site memory (`--format markdown|text|html`, `--max-chars N`, `--raw`, `--header KEY:VALUE`, `--timeout MS`, `--no-throttle`, `--no-memory`).
- For site-specific tasks (such as X or Xiaohongshu), run `browserpaw route URL --json` or `browserpaw search INTENT --brief --limit 3` for a concise capability preflight hint before opening generic tabs.
- On Xiaohongshu, bundled capabilities cover visible search (`xiaohongshu-visible-search`), Dots AI summarized search (`xiaohongshu-dots-search`, returning citation-linked answers with tracking and session parameters stripped), note detail (`xiaohongshu-note-detail`), author summary (`xiaohongshu-author-summary`), and media discovery (`xiaohongshu-media-discovery`). All require a user-selected Chrome Profile and surface login/QR states privately without exposing QR images to the Agent.

## Tier 3: Browser Escalation (`task`)

Escalate to `browserpaw task start ...` and `browserpaw open ...` only when:

- `websearch --fetch` returns non-empty `fallbackUrls`,
- `webfetch` reports anti-bot blocking or client-side rendering escalation, or
- the workflow needs logged-in cookies, forms, clicks, uploads, or downloads.

## Context Awareness & Local Site Memory

```text
browserpaw context --json
browserpaw context --no-browser --limit 10 --json
browserpaw context memory --verdict browser_required --json
browserpaw context clear --domain example.com
browserpaw context clear --yes
```

- `context` returns the active tab intent summary, related tabs (same group, opener, same domain, same window), active/stale tasks, frequent domains, recent actions, matching recipes, and site memory summary in one call.
- `webfetch` and `websearch --fetch` persist bare hostnames (never URLs, paths, queries, or credentials) in `~/.browserpaw/site-memory.json` (7-day TTL) when a domain triggers anti-bot or JS-shell escalation, short-circuiting future HTTP attempts into immediate browser escalation.
- Pass `--no-memory` on `webfetch` or `websearch` to force a fresh HTTP attempt; a clean HTTP extraction automatically updates the host verdict back to `http_ok`.

## Local Management Console

- Native Host serves a loopback-only local management UI at `http://127.0.0.1:<port>/manage` (requiring strict `Host`/`Origin` checks and the local Bridge Token) for configuring Search Core sources, API key labels/health, and opt-in plugin research candidates.
