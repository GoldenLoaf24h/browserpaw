# Web Research Route

Use BrowserPaw's native Search Core and intent-routed `webfetch` before opening interactive browser tabs. Search Core runs inside the local Native Host without any external search engine installation.

To keep research inside an existing CLI task, pass `--task TASK_ID` or inherit `BROWSERPAW_TASK`. The Host must support `cli.task_research.v1`. A task must be active and owned by the caller in the connected profile. Tasks restricted to specific browsing domains reject research. Respect a policy rejection. Do not retry it outside the task.

## Tier 1: Native Search Core (`websearch`)

```text
browserpaw websearch "query" --limit 5 --json
browserpaw websearch "query" --site docs.python.org --time month --lang en-US --json
browserpaw websearch "generics" --site typescriptlang.org --sources keyless_only --fetch 2 --no-cache --json
```

- `--provider auto` starts enabled keyless Bing and DuckDuckGo sources and configured `brave`, `exa`, `tavily`, `serper` APIs. Yahoo! JAPAN (`yahoo_jp`) and Seznam (`seznam`) participate immediately for a site restriction, or as reserves when primary coverage is insufficient. Every participating engine receives the public query. Keep private terms out of searches. Use `--providers bing,seznam`, `--sources keyless_only`, or `--sources api_only` to constrain dispatch. `--sources all_enabled` waits for every eligible source within budget.
- Search Core merges canonical and near-duplicate URLs, fuses ranks, prefers precise version and path matches, and limits repetitive domains and localized siblings. Inspect `attemptedSources` for timeouts, challenges, and retries. `partial` can include usable results. `staleAgeMs` identifies an older success returned during a transient outage. `--no-cache` on `websearch` or a research `webfetch` bypasses response caching, including stale fallback. It preserves throttling, source cooldowns and site memory.
- `--provider auto` reports `provider: "multi"` when multiple providers contribute, preserves `providersUsed`, and records enabled API providers without an active key in `skippedSources` as `MISSING_API_KEY` instead of silently omitting them.
- API providers support multiple key profiles in the operating system credential vault with environment fallback. A query tries up to four distinct keys per provider. Authentication failures and key rate limits cool the affected key. A transient connection reset can retry once within budget. Provider-wide backoff applies across keys. Stored secret values stay out of CLI, UI, and diagnostic output.
- Explicitly selecting a key-backed provider without an active key returns `MISSING_API_KEY` rather than empty or synthetic results.
- `--site` accepts a bare domain and is enforced as a hard domain constraint before fusion for every provider, including subdomains; Exa and Tavily also receive structured domain filters. `--time day|week|month|year` is enforced locally by normalized UTC publication dates when an upstream lacks native time filtering, excluding undated entries. Queries are bounded to 512 characters.
- Prefer `--site`, `--time day|week|month|year`, and `--lang CODE` to narrow public queries before fetching full pages.

## Tier 2: Intent-Routed Extraction & Site Plugin Bridge (`websearch --fetch` / `webfetch`)

```text
browserpaw websearch "query" --fetch 3 --fetch-chars 4000 --json
browserpaw webfetch https://example.com/article --format markdown --max-chars 12000 --json
browserpaw webfetch https://docs.python.org/3/tutorial/ --crawl 3 --depth 1 --max-chars 2000 --json
browserpaw webfetch "search terms" --site x.com --limit 3 --json
browserpaw route https://example.com/post --json
```

- `webfetch` classifies intent and selects one explicit path: `native_http` for public pages, `search_core` for research queries, `site_plugin` when an installed, enabled, research-eligible plugin matches the target site, or `browser_escalation` when JavaScript, authentication, or anti-bot gates require Chrome.
- The plugin bridge invokes only verified, installed, enabled site plugins for their declared domains and preserves typed `coverage` (`visible_only`, `public_http`, `authenticated_page`, `partial_due_to_loading`) and source links. Newly installed plugins are not auto-added to research candidates unless the user opts in.
- Installed but non-opted-in research plugins produce `skippedReason: "research_not_enabled"` without a misleading reinstall command. Matched public URLs and site-scoped queries are routed with the same path-specificity rules used by `browserpaw route`, including X search, profile, status detail, and visible-thread routes.
- `websearch --fetch N` extracts ranked public pages, trying up to `N + min(N, 3)` candidates within the returned result set to fill failed extractions. Set `--limit` above `N` to leave room for replacements. Check `fetchedCount`, `citations`, individual `extractionStatus` and `fallbackUrls` before citing body text.
- `webfetch URL --crawl N` visits up to 8 public pages breadth first on the same origin. `--depth` is 0–3 (default 1). The seed is depth 0. The default budget is 30 seconds and 6,000 characters per page, with a 64,000-character total text ceiling. Failures consume page slots. Follow `pages`, `parent`, `depth`, `citations`, `failures`, `skipped` and `stopReason`. Pagination and neighboring chapters have priority. Crawling observes robots rules, crawl delay and nofollow. It stops at access challenges and skips off-origin, private, sensitive, or action-like links. Custom headers, raw HTML, plugins and disabled throttling are unavailable in crawl mode.
- `webfetch` enforces SSRF and private-network checks, rejects credential-bearing URLs without echoing userinfo, resolves relative Markdown links to absolute HTTP(S) URLs, detects sparse client-rendered shells, records failed `--fetch` fallbacks, and uses local site memory (`--format markdown|text|html`, `--max-chars N`, `--raw`, `--header KEY:VALUE`, `--timeout MS`, `--no-throttle`, `--no-memory`).
- Use Markdown for public reference tables and code samples. Check for truncation before quoting a complete example. If a task open returns `navigation_timeout` or `navigation_unverified` with a pending creation receipt, inspect the task before continuing. Do not open a duplicate tab.
- For site-specific tasks (such as X or Xiaohongshu), run `browserpaw route URL --json` or `browserpaw search INTENT --brief --limit 3` for a concise capability preflight hint before opening generic tabs.
- X bundled readers handle the current Base UI and Relay DOM, date-only and relative timestamps, nested quote isolation, empty-search states, and progressively loaded same-author thread replies with a verified `parentId` chain.
- On Xiaohongshu, bundled capabilities cover visible search (`xiaohongshu-visible-search`, default `limit=30`, range 1-100, `match=related|exact|site`), Dots AI summarized search (`xiaohongshu-dots-search`, default `maxSources=30`, range 1-100, `maxWaitMs=1000..45000`, returning cleaned answers with `citations`, `sourceCards`, `illustrations`, and `citationCoverage: linked|mixed|cards_only|none`), note detail (`xiaohongshu-note-detail`, `maxComments=0..100`, default 30), author summary (`xiaohongshu-author-summary`, default `limit=30`, range 1-100), and media discovery (`xiaohongshu-media-discovery`, `maxItems=1..100`, default 30). All require a user-selected Chrome Profile bound to the connected browser scope, strip tracking and session parameters, never invent links from unlinked source cards or illustrations, and surface login/QR states privately without exposing QR images to the Agent.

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

## Local Management Surfaces

- Search Core sources, API key profiles, and opt-in plugin research candidates are configured inline in Options -> Overview -> Search settings; no separate local Web management page is required.
- The Native Host still exposes loopback-only `POST /v1/search`, `POST /v1/webfetch`, and `POST /v1/management` endpoints with strict `Host`/`Origin`, Bridge Token, and body-limit checks for authenticated local clients. Any request to `/manage` remains limited to loopback navigation with the same security boundary.
