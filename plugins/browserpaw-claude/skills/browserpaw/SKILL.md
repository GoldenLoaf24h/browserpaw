---
name: browserpaw
description: Control the user's Chrome or Chromium through the BrowserPaw CLI and run learned site workflows stored in ~/.browserpaw. Use automatically for live web tasks, logged-in sites, site searches, navigation, DOM inspection, forms, extraction, screenshots, uploads, and downloads.
---

# BrowserPaw

Run `browserpaw status` to confirm the host and extension are connected. Use `browserpaw search KEYWORD` to find a command offline and `browserpaw help COMMAND` to check its syntax. For setup, upgrades, or npx, use [troubleshooting](references/TROUBLESHOOTING.md).

For browser history, bookmarks, or site storage, use `browserpaw help data` and [browser data](references/browser-data.md). For network, performance, or CDP work, use `browserpaw help debug` and [debugging](references/debugging.md).

## Learned Workflows

Before browsing manually, use `browserpaw recipe find <query> --url <url>` for live discovery from `~/.browserpaw`. Inspect inputs with `browserpaw recipe show ID` and run matching workflows with `browserpaw recipe run ID key=value...`. Use `recipe list --all` to find candidates.

Save or repair repeatable workflows as candidates, then validate read-only steps before activation. See the [recipe contract](references/recipe-contract.md) for authoring and recovery. Keep credentials, tab IDs, and observed refs out of recipes.

## Interactive Browser Tasks

```text
browserpaw task start research --json
browserpaw open https://example.com --task TASK_ID
browserpaw observe --task TASK_ID --json
browserpaw click REF --task TASK_ID
browserpaw observe --task TASK_ID
browserpaw task finish --task TASK_ID
```

Use the returned task ID throughout. A task owns pages it opens and preserves borrowed pages. To work on a specific existing page, choose its ID from `browserpaw tabs`, then use `--tab ID` or `task borrow ID --task TASK_ID`. Use `task release` to hand back a page.

Use current observed refs or strict CSS, text, role, and label targets. When a frame ID is known, pass `--frame ID` to a frame-aware action. Observe again after navigation, DOM replacement, or an ambiguous target. For multiline input, use `fill TARGET --input FILE` or pass the literal string after `--`.

For virtualized infinite lists such as X timelines or bookmarks, advance with incremental `scroll --down` steps instead of `--bottom` or large `--by` jumps, and collect and deduplicate visible items after each step so off-screen unmounted rows are not skipped.

Read screenshots with the local image viewer using the returned file path. For coordinates, use `click @X,Y --capture ID` from the current screenshot and the same tab. Use a fresh capture after geometry or page changes.

Use `download REF` for a page-triggered download receipt. Use `download --url URL --out DIR` when the file URL is known and a verified local file path is needed.

Check page state before completing the task. Verify the business effect after a write. Use `ask-human` for browser challenges, authentication prompts, or user confirmation. Use `task status` and a fresh observation after exit 4, which indicates an unknown outcome. Cancellation stops later work and keeps effects already dispatched.

If a task records a pending document after navigation, inspect `task status` and `observe --tab ID`. After verifying the page, run `task resume --task TASK_ID --adopt`, then observe again under the task or finish it. Resume does not replay the previous action.

For a one-off deterministic sequence, `batch FILE` accepts JSON arrays of command arguments and stops on the first failure. Use `--json` to read receipts and follow file references for large results.
See [commands](references/commands.md) and [recipes](references/recipe-contract.md).
