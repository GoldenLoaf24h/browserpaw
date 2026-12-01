# Recipes

Learned site skills and saved CLI recipes are stored under `~/.browserpaw` (`~/.browserpaw/skills` and `~/.browserpaw/recipes`) and indexed in `~/.browserpaw/learned-index.json`.

## Discover and Run

1. Match by intent or URL before browsing manually (works even before Chrome connects):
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

- Start with `browserpaw recipe record start --task TASK_ID`. Successful plain `open`, `nav`, `find`, `observe`, `text`, and `screenshot` steps can contribute to a read-only recording. URLs and search terms become required input placeholders. The recorder stores step kinds, so supply the inputs again when validating or running the recipe.
- Save the captured steps as a candidate with `browserpaw recipe record --task TASK_ID --id site-search`. Saving ends the recording. To discard the captured steps, run `browserpaw recipe record stop --task TASK_ID`.
- Run `browserpaw recipe lint FILE` or `browserpaw recipe lint ID` to check a saved CLI recipe offline. Use `./NAME` if a filename also matches a recipe ID. Use `browserpaw recipe validate ID key=value --dry-run` to check typed inputs and expansion offline. Run validation again without `--dry-run` to verify the read-only candidate in Chrome before activation.
- Export a saved CLI recipe with `browserpaw recipe export ID --out FILE`. Import a reviewed local file with `browserpaw recipe install FILE`, then validate the candidate before activation. Use `browserpaw recipe rollback ID` to restore the previous active CLI revision.
