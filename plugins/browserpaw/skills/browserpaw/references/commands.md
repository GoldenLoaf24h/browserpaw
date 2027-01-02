# BrowserPaw commands

Run `browserpaw help COMMAND` for help from the installed version.
Use `browserpaw search KEYWORD...` to find commands by name, purpose, or option. Common English and Chinese keywords work, such as `browserpaw search network throttling`, `browserpaw search export bookmarks`, and `browserpaw search 导出书签 --limit 3 --json`.
Page commands take `--tab ID` or `--task ID`. Use `--frame ID` on frame-aware commands.
For scripts, use `--json` and read the command result under `data` in the receipt. Default output is for interactive use. Use `--` before an argument starting with a dash.

Targets: 12 (observed ref), css:SELECTOR, text:TEXT, role:ROLE[:NAME], label:LABEL, or @X,Y --capture ID. Use --frame ID to select a frame. After navigation or a stale ref, observe again.

## install

- `setup [--browser auto|chrome|chromium|edge|all] [--extension-id STORE_ID] [--system] [--skill-scope SCOPE] [--skill-dir DIR] [--no-skill|--replace-skill]` — Install or refresh the host, base Skill, and managed extension files.
- `status [--extension-dir DIR] [--strict-build]` — Show local host and extension connection and build identity. --strict-build exits non-zero when the build fingerprint is unavailable or does not match.
- `doctor [--fix]` — Diagnose installation and connection. Use --fix to repair registration.
- `host status` — Show Native Host update slots, launcher state, idle eligibility, and redacted rollback diagnostics.
- `host stage [--from-dir DIR] [--version VER] [--check] [--force]` — Check for updates or stage a verified Native Host candidate side-by-side without overwriting the running host.
- `host activate [--slot SLOT_ID] [--wait-idle MS] [--timeout MS] [--force]` — Activate a staged Native Host slot when idle, verify reconnect and read-only probe, or roll back automatically.
- `host rollback [--slot SLOT_ID] [--timeout MS] [--force]` — Roll back the active Native Host to the last known good slot and verify reconnection.
- `host upgrade-launcher` — Explicitly migrate the Native Host wrapper to the side-by-side slot launcher without changing extension ID or permissions.
- `profile list` — List discovered local Chrome profiles and per-site profile bindings through the connected Native Host.
- `uninstall [--purge]` — Remove the managed installation. Purge also removes its user data.

## page

- `open URL [--foreground] [--observe]` — Open a new tab (optionally observing immediately with --observe). --foreground applies only to non-task opens.
- `nav URL|back|forward|reload [--observe]` — Navigate the selected page (optionally observing immediately with --observe).
- `tab focus ID` — Bring the selected tab to the foreground.
- `tab close ID...` — Close explicitly named tabs.
- `tabs [QUERY...] [--content] [--limit N]` — List windows and tabs or search titles and URLs. --content also searches loaded pages.
- `window list` — List browser windows with explicit window IDs.
- `window open URL [--width N] [--height N] [--background]` — Open a URL in a new browser window.
- `window focus ID` — Focus one explicitly identified browser window.
- `window close ID` — Close one explicitly identified browser window.
- `group list [--window ID] [--title TITLE]` — List tab groups and their explicit tab IDs.
- `group create TAB... [--group ID] [--window ID] [--title TITLE] [--color COLOR] [--collapsed]` — Create a tab group from explicitly named tabs, or add them to --group ID.
- `group update ID [--title TITLE] [--color COLOR] [--collapsed]` — Update one explicitly identified tab group.
- `group ungroup TAB...` — Remove explicitly named tabs from their groups without closing them.
- `group close ID` — Close agent-owned tabs in one explicitly identified tab group.
- `tab move TAB INDEX [--window ID]` — Move one explicitly identified tab to a zero-based index.

## read

- `observe [--scope CSS|--selector CSS] [--hint TEXT] [--exclude CSS]... [--viewport] [--main] [--delta] [--text-diff] [--delta-format json|unified] [--max N] [--max-chars N] [--cursor N]` — Read page structure, frame IDs and refs. Rank by visible label with --hint (16 refs by default, no delta). Narrow with --main/--viewport/--exclude.
- `find PATTERN [--regex] [--scroll]` — Find matching elements in the page.
- `webfetch TARGET... [--task ID] [--intent auto|url|research|site|download] [--site DOMAIN] [--plugin ID] [--input JSON] [--limit N] [--cursor TOKEN] [--crawl N] [--depth N] [--format markdown|text|html] [--max-chars N] [--timeout MS] [--raw] [--header KEY:VALUE]... [--allow-search] [--no-plugin] [--no-cache] [--no-throttle] [--no-memory]` — Fetch content, crawl up to 8 public same-origin pages (--crawl N, --depth 0..3), or route research through Search Core and validated site plugins.
- `websearch QUERY... [--task ID] [--limit N] [--cursor TOKEN] [--provider NAME] [--providers LIST] [--sources auto|keyless_only|api_only|all_enabled] [--intent auto|research|site|url|download] [--site DOMAIN] [--time day|week|month|year] [--lang CODE] [--fetch N] [--fetch-chars N] [--format markdown|text] [--timeout MS] [--no-cache] [--no-throttle] [--no-memory]` — Aggregate multi-source web search locally with deduplication, rank fusion, API key rotation, and optional parallel webfetch extraction.
- `context [--limit N] [--no-browser]` — Inspect active browser context, related tabs, local tasks, frequent domains, recent actions, matching recipes, and site memory in one call.
- `context memory [--domain HOST] [--verdict browser_required|http_ok] [--limit N]` — Inspect local site memory used by webfetch and websearch for automatic browser escalation.
- `screenshot [TARGET] [--full] [--resolution PRESET] [--format png|jpeg] [--quality N] [--max-width N] [--max-dimension N] [--max-pixels N] [--high-clarity] [--out FILE] [--overwrite]` — Save an image locally and return its capture ID.
- `wait [TARGET] [--text TEXT|--url URL|--response PATTERN] [--status CODE] [--gone] [--timeout MS]` — Wait for a target, page text, URL, or tab-scoped HTTP response.
- `text [TARGET] [--links|--media|--content] [--max-chars N] [--limit N]` — Read page text, extract the main content, list links, or discover/inspect page media and downloadable resources.

## act

- `click TARGET [--double|--right] [--capture ID] [--wait-network [--network-timeout MS]] [--capture-network]` — Click the target from the current observation or capture.
- `fill TARGET TEXT [--append] [--input FILE|-] [--wait-network [--network-timeout MS]] [--capture-network]` — Replace or append text. Use -- before option-like text.
- `hover TARGET [--capture ID]` — Move the pointer to a target.
- `press KEYS [TARGET]` — Send a key sequence, optionally to a strict target.
- `drag FROM TO [--capture ID]` — Drag between two observed refs or capture coordinates.
- `upload TARGET FILE... [--click]` — Choose local files for a file input or trigger button.
- `dialog accept|dismiss [--id ID] [--text TEXT]` — Handle a dialog from the selected page.
- `download [TARGET] [--url URL] [--out DIR] [--timeout MS]` — Trigger and wait for a verified download from this page. --out FILE only applies with --url URL; a <ref> download returns its receipt without a destination path.
- `ask-human MESSAGE [--text TEXT|--url URL] [--timeout MS]` — Request user help and verify the result. Without an expected text or URL, check the page before resuming.
- `batch [FILE|-] [--steps JSON]` — Run JSON argument arrays from a file, stdin (-), or inline --steps JSON in order, stopping at the first failure.
- `select TARGET [VALUE...]` — List available choices or select by value.
- `scroll [TARGET] [--up|--down|--top|--bottom] [--by PX] [--until TEXT|--selector CSS] [--max N] [--step PX] [--timeout MS] [--regex]` — Scroll the page or a scroll container, optionally until text or a selector is found.
- `dismiss [--max N]` — Dismiss visible overlays on the selected page.

## data

- `history search [QUERY] [--since T] [--until T] [--limit N]` — Find visited pages by text and time.
- `history visits URL [--since T] [--until T] [--limit N]` — Read individual visits to an exact URL.
- `history top [--since T] [--until T] [--limit N]` — Rank hosts by visits among up to 200 recently matching URLs.
- `history rm [URL...] [--since T] [--until T] [--yes]` — Remove exact URLs or a bounded time range with both dates and --yes.
- `bookmark tree [--folder ID_OR_PATH]` — List the bookmark tree or one folder subtree.
- `bookmark search QUERY [--limit N]` — Find bookmarks and folders by title or URL.
- `bookmark add URL [--title TITLE] [--folder ID_OR_PATH]` — Add a URL to the selected bookmark folder.
- `bookmark mkdir PATH [--folder ID_OR_PATH]` — Create folders under an existing root or selected folder.
- `bookmark mv ID --folder ID_OR_PATH [--index N]` — Move a bookmark or folder to an explicit destination.
- `bookmark rename ID TITLE` — Rename a bookmark or folder.
- `bookmark rm ID... [--recursive]` — Remove selected entries. Nonempty folders require --recursive.
- `bookmark dedupe [--folder ID_OR_PATH] [--apply]` — Preview exact duplicate URLs within each folder. --apply requires --folder.
- `bookmark export --out FILE [--folder ID_OR_PATH] [--format FORMAT]` — Write a JSON or Chrome-importable HTML backup.
- `downloads list [--limit N] [--state STATE]` — List recent Chrome downloads, optionally by state.
- `downloads reveal ID` — Show a completed download in the OS file manager.
- `downloads rm ID [--file]` — Erase one download record. --file also removes the downloaded file.
- `storage get [KEY] [--session] [--reveal]` — Read an entry or list keys in the selected page storage.
- `storage set KEY VALUE [--session]` — Write one string into the selected page storage.
- `storage rm KEY [--session]` — Remove one entry from the selected page storage.
- `storage clear [--session]` — Clear the selected page origin and storage area.
- `cookies list [--url URL|--domain DOMAIN] [--values [--reveal]] [--limit N]` — List unpartitioned cookies in the default store. Values require an explicit scope.
- `cookies set URL NAME VALUE [--path PATH] [--secure] [--http-only] [--same-site MODE] [--expires T]` — Set a host-only cookie in the default store.
- `cookies rm URL NAME` — Remove the unpartitioned cookie selected by Chrome for this URL and name.

## debug

- `eval [CODE] [--file FILE|-] [--timeout MS] [--max-bytes N] [--observe] [--allow-navigation]` — Evaluate explicit JavaScript in the selected page.
- `fetch URL [--method METHOD] [--header KEY:VALUE]... [--body BODY]` — Send an explicit request from the selected page.
- `cdp METHOD [JSON]` — Call a supported DevTools command in an explicit tab (--tab ID; disabled in task mode).
- `console [--level LEVEL] [--grep PATTERN] [--limit N] [--clear] [--no-exceptions]` — Read buffered console output with level and text filters; --level accepts comma-separated levels.
- `network start [--filter PATTERN] [--bodies] [--static] [--max-time MS] [--idle MS]` — Start a page recording. --filter matches captured request URLs. --bodies captures textual responses.
- `network stop [--bodies] [--reveal]` — Stop the selected page recording and return captured events.
- `network show ID [--out FILE] [--reveal]` — Inspect one request by its recorded ID. --out writes its textual body.
- `network list [--filter PATTERN] [--method METHOD] [--status CODE] [--type TYPE] [--limit N] [--reveal]` — List captured requests with URL, method, status, type, and result-limit filters.
- `network clear` — Clear the selected page network capture while leaving recording active.
- `perf metrics` — Read Chrome performance counters for the selected page.
- `perf trace start|stop|analyze [NAME] [--reload] [--auto-stop] [--duration MS] [--out FILE]` — Record, stop, or summarize a Chrome performance trace; trace files stay in the Native temp area.
- `emulate [--viewport WIDTHxHEIGHT] [--dpr NUMBER] [--mobile] [--user-agent TEXT] [--color-scheme SCHEME] [--timezone ID] [--locale LOCALE] [--cpu-rate NUMBER] [--offline] [--latency MS] [--download-kbps N] [--upload-kbps N]` — Apply device, media, locale, CPU, or network emulation to the selected page.
- `emulate reset` — Clear viewport, media, locale, CPU, and network emulation on the selected page.
- `pdf [--out FILE] [--landscape] [--no-background] [--paper PAPER] [--margin INCH] [--scale N] [--header] [--footer]` — Print the selected page to PDF and save its bytes outside Agent context.

## task

- `agent state PHASE (--task ID | --tab ID) [--agent ID] [--role primary|secondary] [--handoff login|verify|choose|confirm] [--retry-key KEY] | agent state done --agent ID` — Send a short-lived display signal (reading, acting, thinking, waiting, question, retrying, done or error) for a recently used --task or --tab. End a named instance across its recently controlled tabs with done --agent ID. No page action.
- `workflow save FILE|-` — Save a versioned read workflow definition in the connected profile. Validate dependencies before running.
- `workflow list` — List saved definitions and current workflow runs in this profile.
- `workflow run ID [KEY=VALUE...] [--new-run] [--approve-billing] [--approve-changes]` — Start a workflow using typed inputs. Reuse the current checkpoint unless an explicit new run is requested after completion or cancellation.
- `workflow status ID` — Read the current workflow checkpoint, step receipts and verified evidence.
- `workflow resume ID [--approve-changes]` — Recheck access, versions and unresolved steps without replaying successful actions.
- `workflow cancel ID` — Stop a workflow and prevent late callbacks from resuming it.
- `workflow rollback ID` — Restore the previous definition for future runs without changing the current checkpoint.
- `workflow rm ID` — Remove a stopped workflow and its saved definitions in this profile.
- `task start NAME [--goal TEXT] [--max-pages N] [--allow-domain HOST]... [--deny-domain HOST]...` — Start a durable task and return its ID.
- `task list` — List local tasks.
- `task status [ID]` — Inspect task pages, page budget, domain policy, and known and uncertain outcomes.
- `task resume --task ID [--adopt [--observe]]` — Revalidate task pages. After inspecting the page, use --adopt to accept a recorded pending document.
- `task finish [--keep ID]... [--keep-unknown]` — Close verified owned pages and preserve borrowed pages.
- `task cancel` — Stop the task without rolling back dispatched work.
- `task prune [--older-than HOURS] [--include-stale-active] [--dry-run]` — Remove aged terminal tasks and orphaned pending creations without touching live pages.
- `task borrow ID` — Associate an existing user tab with the task.
- `task release ID` — Hand an owned tab back to the user.

## recipe

- `route URL [--id ID] [KEY=VALUE...] [--run]` — Match a site plugin offline and infer inputs. --run dispatches one unambiguous trusted reader; use --id to choose. Native commands never require plugins.
- `plugin install ID [--yes]` — Install an available site plugin through the connected Native Host.
- `plugin uninstall ID [--kind skill|recipe] [--yes]` — Uninstall one site reader or workflow. Specify --kind when both use the same ID.
- `plugin media status` — Show optional media exporter availability for the local machine.
- `plugin media check ID [--intent read|download] [--task ID]` — Check a plugin media dependency and decide whether the agent should prompt.
- `plugin media install ID --tool TOOL [--yes]` — Install one optional media exporter for a site plugin.
- `plugin media uninstall ID --tool TOOL [--yes]` — Uninstall one optional media exporter for a site plugin.
- `recipe list [--url URL] [--query TEXT] [--all]` — List learned skills and saved workflows under ~/.browserpaw.
- `recipe find [QUERY...] [--url URL] [--all]` — Match learned skills and workflows by intent or URL.
- `recipe show ID [--kind skill|recipe] [--definition]` — Inspect a site reader or saved workflow and its inputs.
- `recipe run ID [KEY=VALUE...] [--kind skill|recipe]` — Run a site reader or workflow with typed inputs. --tab applies to saved workflows.
- `recipe save FILE|-` — Save a candidate learned workflow or propose a verified skill.
- `recipe patch ID --step INDEX -- ARGS...` — Replace one candidate recipe step after static validation.
- `recipe validate ID [KEY=VALUE...] [--kind skill|recipe] [--dry-run]` — Verify a read-only candidate. Learned workflows need a postcondition after navigation. Skills validate in fresh tasks.
- `recipe lint FILE|-|ID` — Check a recipe definition locally without executing it.
- `recipe record start --task ID` — Start recording verified workflow steps for a task.
- `recipe record stop --task ID` — Discard the current task recording.
- `recipe record --task ID --id NAME [--title TEXT]` — Save the task recording as a local recipe candidate.
- `recipe export ID --out FILE [--force]` — Export a locally stored recipe definition.
- `recipe install FILE` — Check and install a local recipe definition as a candidate.
- `recipe rollback ID` — Restore the previous active workflow revision.
- `recipe rm ID [--kind skill|recipe]` — Remove one saved workflow or disable one site reader.

## learn

- `context clear [--domain HOST] [--yes]` — Clear local site memory for one domain or all remembered domains (bulk clear requires --yes).
- `context learn start [--domain HOST]` — Opt into CLI task learning with site exclusions, or scope a new setup to --domain.
- `context learn stop` — Stop CLI step learning without deleting the data or changing click capture.
- `context learn status` — Show local learning consent, schedule, retention, and per-site activity counts.
- `context learn run` — Analyze retained activity locally now without running or activating recipes.
- `context learn suggest [--domain HOST] [--brief] [--limit N] [--id SUGGESTION_ID]` — Triage redacted patterns. After approval and claim, use --id to read the same non-executable evidence packet shown in Options.
- `context learn claim SUGGESTION_ID` — Claim one approved redacted evidence packet as the current Agent. Claims require a connected Host.
- `context learn release BATCH_ID` — Release an unfinished evidence packet for a later attempt by its authorized Agent.
- `context learn complete BATCH_ID` — Close the current Agent review without creating or activating a capability.
- `context learn promote SUGGESTION_ID --id NAME` — Disabled: raw suggestions must be analyzed and curated by an Agent before saving as a learned recipe.
- `context learn clear --yes` — Delete local learning activity and suggestions without changing saved recipes.

## core

- `help [COMMAND|TOPIC]` — Show usage and examples without opening Chrome.
- `search KEYWORD... [--limit N] [--brief]` — Find commands offline by name, option or English/Chinese intent. --brief includes site plugins and returns syntax only.
