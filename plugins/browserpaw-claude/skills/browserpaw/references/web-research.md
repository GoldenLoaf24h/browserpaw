# Web Research Route

Use this browser-free three-tier route for public discovery and document reading before opening browser tabs.

## Tier 1: Search (`websearch`)

```text
browserpaw websearch "query" --limit 5 --json
browserpaw websearch "query" --site docs.python.org --time month --lang en-US --json
```

- `--provider auto` selects an available backend automatically and fails over across configured providers.
- Explicitly selecting a key-backed provider without its configured API key returns `MISSING_API_KEY` rather than silently returning empty or synthetic results.
- Prefer `--site`, `--time day|week|month|year`, and `--lang CODE` to narrow public queries before fetching full pages.

## Tier 2: Fast Content Extraction (`websearch --fetch` / `webfetch`)

```text
browserpaw websearch "query" --fetch 3 --fetch-chars 4000 --json
browserpaw webfetch https://example.com/article --format markdown --max-chars 12000 --json
```

- `websearch --fetch N` runs search and concurrently extracts top results over HTTP, returning `citations` and `fallbackUrls`.
- `webfetch` extracts main content over HTTP (`--format markdown|text|html`, `--max-chars N`, `--raw`, `--header KEY:VALUE`, `--timeout MS`, `--no-throttle`, `--no-memory`) with SSRF protection, per-host throttling, anti-bot detection, and local site memory.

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
