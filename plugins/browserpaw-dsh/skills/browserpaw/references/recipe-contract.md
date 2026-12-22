# Recipes

Learned site skills and saved CLI recipes are stored under `~/.browserpaw` (`~/.browserpaw/skills` and `~/.browserpaw/recipes`) and indexed in `~/.browserpaw/learned-index.json`.

## Discover and Run

For a site read, `browserpaw route URL` previews a match offline. `browserpaw route URL --run` binds declared path/query inputs and calls the existing `recipe run` handler, so the receipt names that command. Quote URLs containing `&`. Supply missing inputs as `KEY=VALUE`; URL-bound values cannot be overridden. Use `--id ID` to disambiguate readers (e.g. X post vs. thread). Verified skills open their own page. Do not rely on them for unsaved UI state.

`open`, `nav`, and full `observe` may suggest `matchedRecipes` without executing them. Native actions never require a plugin. If no reader fits, use `open URL --observe`, `text`, or the current tab. Local workflows requiring review remain available through `recipe show` and explicit `recipe run`.

1. Match by intent or URL offline:
   - `browserpaw search "github readme" --brief --limit 3`
   - `browserpaw recipe find twitter search`
   - `browserpaw recipe find --url https://x.com/search?q=ai`
   - `browserpaw recipe list` (lists `active` workflows and trusted `bundled` read-only skills; pass `--all` to include unvalidated custom or repaired `candidate` workflows)
2. Inspect required inputs and example syntax:
   - `browserpaw recipe show x-search-thread`
   - Add `--definition` to inspect the full definition.
3. Validate a bundled skill or a proposed/repaired candidate once (`SkillDefinition` validation runs its built-in `verification` and `tests` without taking CLI `key=value` inputs, while CLI step recipes validate their read-only steps with required `key=value` inputs):
   - `browserpaw recipe validate x-search-thread`
   - `browserpaw recipe validate site-search query="typescript"`
4. Execute directly with typed `KEY=VALUE` inputs (numbers, booleans, and JSON values are coerced from the schema):
   - `browserpaw recipe run x-search-thread query="typescript" limit=5`
   - Scope X research to one question, e.g. `browserpaw recipe run x-search-thread query="from:OpenAI release since:2026-01-01 until:2026-02-01" limit=5`. Cite the returned account, date and direct URL. A visible sample is not exhaustive. Do not invent results or silently forward queries to another service.
   - Use `x-post-detail` with `author` and `postId` for mounted long-form text and media descriptions. Use `x-visible-thread` for verified same-author continuation instead. Stop at login or verification gates.

## Save a Learned CLI Workflow

Save a reviewed JSON file with `browserpaw recipe save FILE` (or `-` via stdin). Saving creates `~/.browserpaw/recipes/ID.candidate.json`; existing active files and routing remain unchanged. Patch one step with `browserpaw recipe patch ID --step INDEX -- ARGS...`, then validate the candidate. Remove the active workflow or candidate with `browserpaw recipe rm ID`. Each step uses the arguments from `browserpaw help`.

```json
{
  "id": "site-search",
  "name": "Example Site Search",
  "description": "Search Example Docs and extract the main result list",
  "domains": ["example.com"],
  "keywords": ["example", "search", "docs"],
  "inputs": {
    "query": { "type": "string", "required": true, "description": "Search keywords" }
  },
  "steps": [
    ["open", "https://example.com/search?q={{query}}"],
    ["wait", "css:main", "--timeout", "10000"],
    ["text", "css:main"]
  ]
}
```

- Placeholders inside `http(s)://` URLs are URL-encoded automatically; non-URL arguments keep their literal text.
- Standalone recipes containing `open` automatically start and clean up a temporary task when called without `--task` or `--tab`. Pass `--task ID` or `--tab ID` to run inside an existing page context. A failure stops at the first failed step and returns its index, command, unexpanded template, completed count, and bounded URL/title/control summary when available.
- Verified read-only skill definitions (`startUrl`, `inputSchema`, `outputSchema`, `verification`, `tests`) can also be proposed via `browserpaw recipe save FILE` and activated with `browserpaw recipe validate ID`.
- Trusted bundled read-only skills synced into `~/.browserpaw` (covering GitHub, X/Twitter, YouTube, Bilibili, Reddit, V2EX, MDN, and npm) are discoverable by default in `recipe find` and `recipe list` (`status: bundled`), auto-validate on first `recipe run`, and auto-upgrade when a newer bundled revision ships (falling back to the previous active version if validation fails, while preserving user-created workflows, disabled skills, and pinned rollbacks). User-proposed or repaired candidates remain `status: candidate` and stay out of default routing until validated with `browserpaw recipe validate ID`.
- `recipe validate` automatically runs only candidates made from read-only commands such as `open`, `observe`, `text`, `find`, `wait`, and non-file screenshot reads. Write-capable candidates remain manual and never replace an active workflow through automatic validation.
- Successful activation or removal refreshes `~/.browserpaw/learned-index.json`. Use `recipe find` for the current index. Agent clients can display a snapshot of workflow hints on startup. Candidates stay out of automatic routing.
- Keep passwords, tokens, cookies, tab IDs, observed refs, and other transient values out of saved recipes.

## Record, Check, and Share

- Start with `browserpaw recipe record start --task TASK_ID`. The recorder accepts eligible successful `open`, `nav`, `find`, `observe`, `text`, `screenshot`, `click`, `fill`, `select`, `press`, `wait`, and `scroll` commands in that task. It retains supported options such as `--scope`, `--wait-network`, `--response`, `--status`, and scroll direction. File paths, capture coordinates, explicit tab IDs, and transient observation cursors are ineligible.
- For `click`, `fill`, and `select`, use a semantic target such as `role:button:Preview` or `label:Display name`. A numeric ref is recorded only when the extension verifies a stable locator on the main frame. Ineligible successful steps are reported in `recipeRecordingWarning` on the command receipt and `skippedSteps` on the recording receipt.
- URLs, search terms, fill values, and selected values become typed string inputs keyed by the saved step number, such as `url_1`, `pattern_2`, and `input_3`. Use `recipe show ID --definition` to inspect the exact inputs before supplying values for a dry run or replay.
- Save the steps with `browserpaw recipe record --task TASK_ID --id NAME`. Saving ends the recording. Run `browserpaw recipe record stop --task TASK_ID` to discard it.

### Optional Local Learning

- **Options:** CLI steps and human clicks are separate and off by default. Changes apply immediately. Exclusions cover the domain and its subdomains; adding an exclusion prunes matching activity and suggestions. Existing exact-host opt-ins remain scoped until explicitly switched. Set the schedule (nightly at 02:00 local, a custom daily time, or off) and retention (1 day, 7 days, 30 days, 365 days, or no limit) here.
- **CLI commands the agent can run directly:** `browserpaw context learn start --domain HOST` (opts into CLI learning only), `browserpaw context learn stop` (stops that source without deleting retained data), `browserpaw context learn status` (counts), `browserpaw context learn run` (analyze now without driving a tab), `browserpaw context learn suggest` (analysis results), and `browserpaw context learn clear --yes` (delete retained activity and suggestions, not saved recipes or site memory). Direct `browserpaw context learn promote` without Agent curation is disabled (`agent_curation_required`): inspect suggestions, optimize and generalize the workflow as an Agent, save via `browserpaw recipe save` with `origin: "learned"` and `curation: { "by": "agent", "summary": "..." }` (plus optional `suggestionIds` and `analyzedAt`), then validate with `browserpaw recipe validate ID`.
- Scheduled work needs Chrome running with the host connected; the next connection catches up the latest missed run. **Run now** in Options and `browserpaw context learn run` analyze immediately. Only Agent-curated and independently verified capabilities can be activated; mutating recipes cannot be automatically validated or activated. A safety cap still applies to retention.
- Eligible CLI learning uses successful direct commands on task-owned pages, starting with `open`. It does not use old logs, batch or Recipe replay steps, numeric refs, or coordinates. URL, locator, search, and input values must be supplied again when using a suggested recipe. User clicks contribute to frequency statistics, not replayable actions.
- Run `browserpaw recipe lint FILE` or `browserpaw recipe lint ID` to check a saved CLI recipe offline. Use `./NAME` if a filename also matches a recipe ID. Use `browserpaw recipe validate ID key=value --dry-run` to check typed inputs and command expansion offline. Run validation again without `--dry-run` for a read-only candidate. For candidates with interactive steps, review the actions and use `recipe run` explicitly. An interactive candidate stays outside automatic routing after a successful replay.
- Export a saved CLI recipe with `browserpaw recipe export ID --out FILE`. Use `--force` to replace an existing file. Import a reviewed local file with `browserpaw recipe install FILE`, then validate a read-only candidate before activation. Use `browserpaw recipe rollback ID` to restore the previous active CLI revision.

For a form with a field labeled `Display name` and a `Preview` button, record the form path and repeat it with a different value. Replace `TASK_ID` with the ID returned by `task start` and use the form's actual URL.

```sh
browserpaw task start "Preview form"
browserpaw recipe record start --task TASK_ID
browserpaw open https://example.com/form --task TASK_ID
browserpaw observe --task TASK_ID
browserpaw fill "label:Display name" "First draft" --task TASK_ID
browserpaw click "role:button:Preview" --task TASK_ID
browserpaw text --task TASK_ID
browserpaw recipe record --task TASK_ID --id preview-form
browserpaw task finish --task TASK_ID
browserpaw recipe lint preview-form
browserpaw recipe validate preview-form --dry-run url_1=https://example.com/form "input_3=Revised draft"
browserpaw recipe run preview-form url_1=https://example.com/form "input_3=Revised draft"
```
