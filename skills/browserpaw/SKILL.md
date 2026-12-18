---
name: browserpaw
description: Control the user's Chrome or Chromium through the BrowserPaw CLI and run learned site workflows stored in ~/.browserpaw. Use automatically for live web tasks, logged-in sites, site searches, navigation, DOM inspection, forms, extraction, screenshots, uploads, and downloads.
---

# BrowserPaw

Run `browserpaw status` to verify connection, `browserpaw search KEYWORD` to find commands offline, and `browserpaw help COMMAND` for syntax. See [setup](references/SETUP-GUIDE.md) or [troubleshooting](references/TROUBLESHOOTING.md).

Use `browserpaw help data` + [browser data](references/browser-data.md) for history/bookmarks/storage, and `browserpaw help debug` + [debugging](references/debugging.md) for network/perf/CDP.

## Learned Workflows

Before browsing manually, run `browserpaw recipe find <query> --url <url>` (bundled read-only recipes sync to `~/.browserpaw`). Inspect inputs with `recipe show ID`, run with `recipe run ID key=value...`, and list candidates via `recipe list --all`.

Save or repair repeatable flows as candidates and validate read-only steps before activation. For opt-in local learning, use `context learn status|start|run|suggest|promote` (configure schedule, retention, click capture, and site exclusions in Options; promote only to inactive candidates). See [recipe contract](references/recipe-contract.md). Never store credentials, tab IDs, or refs in recipes.

## HTTP-First Web Research

For public search or reading without cookies/UI, run `websearch QUERY --fetch 3 --json` or `webfetch URL --json` first; escalate to a browser `task` only for `fallbackUrls`, anti-bot/JS shells, or logged-in actions. Run `context --json` (`--no-browser` for local-only) to inspect tabs, tasks, domains, recipes, and site memory. `network list` redacts secrets/bodies by default; use `--reveal` only intentionally. See [web research](references/web-research.md).

## Interactive Browser Tasks

```text
browserpaw task start research --json
browserpaw open https://example.com --task TASK_ID --observe --json
browserpaw click REF --task TASK_ID
browserpaw observe --text-diff --task TASK_ID
browserpaw task finish --task TASK_ID
```

Keep the returned task ID throughout. A task owns opened pages and preserves borrowed pages. For an existing page, pick its ID from `browserpaw tabs`, then pass `--tab ID` or `task borrow ID --task TASK_ID` (`task release` hands it back).

Cut noise with `observe --main --viewport --exclude CSS`; use `observe --delta` or `--text-diff` (`--delta-format unified`) for incremental diffs (`--cursor` requires full observation and cannot combine with `--delta`/`--text-diff`).

Read `treePreview` as partial; use `text REF` for clipped prose. For a blocking ad, check `blockingOverlays`, click the verified `closeRef` or use `dismiss --max 1`, then check the returned changes before retrying. Never infer consent or discard edits.

Use current refs or strict CSS/text/role/label targets; pass `--frame ID` when known. Re-observe after navigation, DOM replacement, or ambiguity. For multiline input, use `fill TARGET --input FILE` or `-- LITERAL`.

Use `wait --text TEXT` or `wait --url PATTERN` for expected states. Reserve `eval` for explicit scripts; check URL fields or `eval --observe`, then verify the business effect.

For virtualized infinite lists (e.g. X timelines), step incrementally with `scroll --down` instead of `--bottom` or large `--by` jumps, deduplicating visible items each step.

Inspect screenshots via the returned file path. For coordinates, use `click @X,Y --capture ID` on the same tab with a fresh capture after layout changes.

Use `download REF` for page-triggered receipts or `download --url URL --out DIR` for a known file. Run `text --media` to list resources and `recommendedAction`; install `yt-dlp`/`ffmpeg` from Options, never bypass DRM.

Verify business effects after writes and check page state before `task finish`. Use `ask-human` for challenges, login, or confirmation. After exit 4 (unknown outcome), run `task status` and re-observe. Cancellation stops later work without rolling back dispatched effects.

When navigation leaves a pending document, inspect `task status` and `observe --tab ID`, then adopt with `task resume --task TASK_ID --adopt --observe`. For expected same-origin script navigation, `eval --allow-navigation` renews identity when policy permits.

Use `open URL --observe` or `nav URL --observe` to combine navigation with the initial observation in one command, and `batch --steps '[["fill","1","query"],["click","2"]]'` (or `batch FILE`) for deterministic stop-on-error sequences. For scripts, pass `--json`, read `data` (`data.resultValue` for structured `eval`, `data.resultPath` for large output), and page stable full snapshots with `observe --cursor N` via `data.nextCursor`. Prune stale tasks via `task prune --older-than 1 --include-stale-active --dry-run`.
See [commands](references/commands.md) and [recipes](references/recipe-contract.md).
